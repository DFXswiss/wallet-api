import { decodeSparkAddress } from '../addresses/spark-address';
import { WalletErrors } from '../common/wallet-error';
import { PaymentRow, ReceiveRow, SendRow, SignRequestRow, SparkStore } from './spark.store';

export const SPARK_LIMITS = {
  /** Open receive requests, and open sends (requested, prepared or signed), per account. */
  maxOpenRequests: 10,
  /** Longest long poll for sign requests. */
  maxWaitSeconds: 25,
  /** How often a long poll reads the database again. */
  pollIntervalMs: 250,
  /** Sign requests handed out per poll. */
  signRequestBatch: 20,
  /** Largest serialized answer or package signature. */
  maxAnswerBytes: 64 * 1024,
  /** A session not seen for this long is not live; the sync service closes its SDK instance. */
  sessionLiveSeconds: 60,
  defaultPaymentsLimit: 20,
} as const;

export type SparkSessionView = { live: boolean; startedAt: string; lastSeenAt: string };

export type SparkStateView = {
  session: SparkSessionView | null;
  wallet: { status: string; errorCode: string | null; balanceSats: number | null; syncedAt: string | null };
};

function iso(date: Date | null): string | null {
  return date ? new Date(date).toISOString() : null;
}

function signRequestView(row: SignRequestRow) {
  return {
    id: row.id,
    job: row.job,
    jobRef: row.jobRef,
    signer: row.signer,
    method: row.method,
    request: row.request,
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
  };
}

function paymentView(row: PaymentRow) {
  return { ...row, paidAt: iso(row.paidAt) };
}

function receiveView(row: ReceiveRow) {
  return { ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) };
}

function sendView(row: SendRow) {
  return {
    ...row,
    createdAt: iso(row.createdAt),
    preparedAt: iso(row.preparedAt),
    signedAt: iso(row.signedAt),
    publishedAt: iso(row.publishedAt),
    expiresAt: iso(row.expiresAt),
    updatedAt: iso(row.updatedAt),
  };
}

/** True when the value serializes to JSON within the size limit. */
function fitsAnswer(value: unknown): boolean {
  const text = JSON.stringify(value);
  return typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= SPARK_LIMITS.maxAnswerBytes;
}

/**
 * The Spark endpoints (docs/spark-spike.md, step S1). The Breez SDK runs in the sync service; the device signs. This
 * service only reads and writes the Spark tables: the device's session, the sign requests and their answers, the
 * wallet state and payments the sync service keeps, and the receive and send requests the user starts. Built by the
 * factory of SparkModule; the clock and the pause of the long poll are parameters for the tests.
 */
export class SparkService {
  constructor(
    private readonly store: SparkStore,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /**
   * Starts or renews the device session. The identity must be the one of the account's stored Spark address, so a
   * session can only be opened for the wallet the account registered.
   */
  async startSession(accountId: string, identityPublicKey: string): Promise<SparkStateView> {
    const stored = decodeSparkAddress(await this.store.storedSparkAddress(accountId));
    if (!stored) {
      throw WalletErrors.sparkAddressMissing();
    }
    if (stored.identityPublicKey !== identityPublicKey.toLowerCase()) {
      throw WalletErrors.sparkIdentityMismatch();
    }
    await this.store.upsertSession(accountId, stored.identityPublicKey);
    return this.state(accountId);
  }

  async endSession(accountId: string): Promise<void> {
    await this.store.endSession(accountId);
  }

  async state(accountId: string): Promise<SparkStateView> {
    const [session, wallet] = await Promise.all([this.store.session(accountId), this.store.walletState(accountId)]);
    const live =
      !!session &&
      session.endedAt === null &&
      this.now() - new Date(session.lastSeenAt).getTime() <= SPARK_LIMITS.sessionLiveSeconds * 1000;
    return {
      session: session
        ? { live, startedAt: iso(session.startedAt) as string, lastSeenAt: iso(session.lastSeenAt) as string }
        : null,
      wallet: wallet
        ? {
            status: wallet.status,
            errorCode: wallet.errorCode,
            balanceSats: wallet.balanceSats,
            syncedAt: iso(wallet.syncedAt),
          }
        : { status: 'idle', errorCode: null, balanceSats: null, syncedAt: null },
    };
  }

  /**
   * The pending sign requests of the account; with `waitSeconds`, waits on the database until one is there, the time
   * is up or the client has gone. Every call also marks the session as seen: polling is the device's heartbeat.
   */
  async signRequests(accountId: string, waitSeconds = 0, signal?: { aborted: boolean }) {
    if (!(await this.store.touchSession(accountId))) {
      throw WalletErrors.sparkSessionRequired();
    }
    const deadline = this.now() + Math.min(waitSeconds, SPARK_LIMITS.maxWaitSeconds) * 1000;
    for (;;) {
      const rows = await this.store.pendingSignRequests(accountId, SPARK_LIMITS.signRequestBatch);
      if (rows.length > 0 || this.now() >= deadline || signal?.aborted) {
        return { requests: rows.map(signRequestView) };
      }
      await this.sleep(SPARK_LIMITS.pollIntervalMs);
    }
  }

  async answerSignRequest(accountId: string, id: string, answer: unknown): Promise<void> {
    if (!fitsAnswer(answer)) {
      throw WalletErrors.sparkAnswerTooLarge();
    }
    if (!(await this.store.closeSignRequest(accountId, id, { answer }))) {
      await this.failedClose(accountId, id);
    }
  }

  async refuseSignRequest(accountId: string, id: string, code: string): Promise<void> {
    if (!(await this.store.closeSignRequest(accountId, id, { refusalCode: code }))) {
      await this.failedClose(accountId, id);
    }
  }

  /** Throws the error of a close that changed nothing: unknown, already closed, or expired. */
  private async failedClose(accountId: string, id: string): Promise<never> {
    const status = await this.store.signRequestStatus(accountId, id);
    if (!status) {
      throw WalletErrors.sparkRequestNotFound();
    }
    if (status.status === 'pending' && status.expired) {
      throw WalletErrors.sparkRequestExpired();
    }
    throw WalletErrors.sparkRequestClosed();
  }

  async payments(accountId: string, offset = 0, limit: number = SPARK_LIMITS.defaultPaymentsLimit) {
    const rows = await this.store.payments(accountId, offset, limit);
    return { payments: rows.map(paymentView) };
  }

  async createReceive(
    accountId: string,
    request: { method: 'bolt11' | 'sparkAddress'; amountSats?: number; description?: string },
  ) {
    const row = await this.store.createReceive(
      accountId,
      {
        method: request.method,
        amountSats: request.amountSats ?? null,
        description: request.description ?? null,
      },
      SPARK_LIMITS.maxOpenRequests,
    );
    if (!row) {
      throw WalletErrors.sparkTooManyOpenRequests();
    }
    return receiveView(row);
  }

  async receive(accountId: string, id: string) {
    const row = await this.store.receive(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    return receiveView(row);
  }

  async createSend(accountId: string, request: { destination: string; amountSats?: number }) {
    const row = await this.store.createSend(
      accountId,
      { destination: request.destination.trim(), amountSats: request.amountSats ?? null },
      SPARK_LIMITS.maxOpenRequests,
    );
    if (!row) {
      throw WalletErrors.sparkTooManyOpenRequests();
    }
    return sendView(row);
  }

  async send(accountId: string, id: string) {
    const row = await this.store.send(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    return sendView(row);
  }

  /**
   * Stores the device's signature of the prepared package. The device checked the package against what the user
   * confirmed before it signed (docs/spark-spike.md, 6.1); the sync service publishes it.
   */
  async signSend(accountId: string, id: string, signature: unknown) {
    if (!fitsAnswer(signature)) {
      throw WalletErrors.sparkAnswerTooLarge();
    }
    if (!(await this.store.signSend(accountId, id, signature))) {
      const row = await this.store.send(accountId, id);
      if (!row) {
        throw WalletErrors.sparkRequestNotFound();
      }
      if (row.status === 'prepared') {
        throw WalletErrors.sparkRequestExpired();
      }
      throw WalletErrors.sparkRequestClosed();
    }
    return this.send(accountId, id);
  }
}
