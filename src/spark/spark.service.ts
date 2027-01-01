import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { decodeSparkAddress } from '../addresses/spark-address';
import type { ConfirmationBegin, TransactionConfirmations } from '../bitcoin/transaction-confirmations';
import type { ClientKeys } from '../common/client-key.service';
import { WalletErrors, walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { openCryptoPayTarget } from '../lnurl/lnurl-target';
import type { SparkConfirmationTarget } from '../passkey/transaction-confirmation';
import { UsableConfirmation, useTransactionConfirmation } from '../passkey/transaction-confirmation-use';
import { priceFreshness } from '../prices/price-freshness';
import { QUOTE_FRESH_MS } from '../prices/price-periods';
import { PaymentSwap, SwapTargets, assertSwapOffered, parsePaymentSwap, sameSwap } from '../swap/payment-swap';
import { bolt11ExpiresAt } from './bolt11';
import { BalanceFiat, balanceFiat } from './spark-balance-fiat';
import { SparkInput, readSparkDestination, readSparkInput, sparkDestinationKind } from './spark-destination';
import { FiatAmount, fiatToSats, readFiatAmount, sameFiatAmount } from './spark-fiat';
import { SparkIdentityProof, SparkIdentityProofs, SparkIdentityPurpose } from './spark-identity-proof';
import { receiveStatus } from './spark-receive';
import { SparkRefreshView, refreshView } from './spark-refresh';
import { SparkSendRegistration, SparkSendWatch, SparkSleep, sparkSleep } from './spark-send-watch';
import { SPARK_SESSION_LIVE_SECONDS } from './spark-session';
import {
  PaymentRow,
  ReceiveRow,
  SendFiat,
  NewSendLnurl,
  SendLnurl,
  SendRow,
  SessionRow,
  SignRequestRow,
  SparkStore,
  isOpenIdentityConflict,
} from './spark.store';

/**
 * What `POST /v1/wallet/spark/send` takes: the destination and at most one of the two amounts, or instead of the
 * destination the id of a resolved LNURL lookup (`lookupId`), whose invoice is paid.
 */
export type SparkSendRequest = {
  destination?: string;
  lookupId?: string;
  amountSats?: number;
  /** `{ amount, currency }`; checked here, so a malformed one answers 400 `SparkAmountInvalid`. */
  amountFiat?: unknown;
  clientRequestId?: string;
  /** The swap through DFX the send pays (feature `dfxSwap`); checked here, a malformed one answers 400 `SwapInvalid`. */
  swap?: unknown;
};

/** The asset every send pays with, an id of the asset registry. */
const SPARK_ASSET_ID = 'Spark:BTC';

export const SPARK_LIMITS = {
  /** Open receive requests, and open sends (requested, prepared, signed or publishing), per account. */
  maxOpenRequests: 10,
  /** Longest long poll for sign requests. */
  maxWaitSeconds: 25,
  /** Longest wait of `GET send/:id` for a change of the send. */
  maxSendWaitSeconds: 20,
  /**
   * Waiting `GET send/:id` of one account at once in this process, one for each open send; a request beyond them
   * answers at once.
   */
  maxSendWaitsPerAccount: 10,
  /** How often the long poll for sign requests reads the database again. */
  pollIntervalMs: 250,
  /** Sign requests handed out per poll. */
  signRequestBatch: 20,
  /**
   * Largest serialized answer or package signature: 512 KiB. An answer grows with the number of leaves it covers: the
   * answer to `prepareClaim` for a swap of 14 leaves was 74,664 bytes, and under the former 64 KiB limit every retry
   * was refused, so the send never ended. The request body that carries the largest answer (`{"answer":…}` or
   * `{"signature":…}`, at most 14 bytes more) stays far below the 1 MB JSON body limit of `src/app-setup.ts`.
   */
  maxAnswerBytes: 512 * 1024,
  /** A session not seen for this long is not live; the sync service closes its SDK instance. */
  sessionLiveSeconds: SPARK_SESSION_LIVE_SECONDS,
  defaultPaymentsLimit: 20,
  /** Sends that are not final answered by the send list: the open cap and room for sends with an unknown outcome. */
  maxListedUnfinishedSends: 50,
  /** Final sends answered by the send list: those that ended last. */
  maxListedFinalSends: 20,
  /** A final send stays in the send list for this long after it became final. */
  listedFinalSeconds: 24 * 60 * 60,
} as const;

export type SparkSessionView = { live: boolean; startedAt: string; lastSeenAt: string };

/** A send as the routes answer it (`sendView`). */
export type SparkSendView = ReturnType<typeof sendView>;

/**
 * What a waiting `GET send/:id` needs of its route (`SparkService.awaitSend`): `session` is the id of the request's
 * session, whose end is an event that ends the wait, and `expiresAt` the expiry of its token, where the wait ends at the
 * latest; `signal` aborts when the client has gone; `checkSwitches` refuses every request while the route's guards
 * would (family, both networks off); `recheck` checks the session again before the wait and after every read that
 * follows it; `checkSend` refuses a send the route may not answer now (the network of the send switched off). They run
 * in the order of a request without a wait: switches, session, the send (404), its network. `waiting` is called when a
 * wait begins, with the longest it can last (up to the deadline or the expiry), and `waited` when it has ended, with the
 * milliseconds the request waited for a change, which are no part of the measure (docs/response-time-rule.md, section
 * 2); both are called again when an event changed nothing for the request and it waits on.
 */
export type SparkSendWait = {
  session: string;
  expiresAt: number;
  signal: AbortSignal;
  checkSwitches: () => void;
  recheck: () => Promise<void>;
  checkSend: (send: SparkSendView) => void;
  waiting: (maxMs: number) => void;
  waited: (ms: number) => void;
};

export type SparkStateView = {
  session: SparkSessionView | null;
  wallet: {
    status: string;
    errorCode: string | null;
    balanceSats: number | null;
    /** The value of the balance in chf, eur and usd at the current prices; null while there is no balance. */
    balanceFiat: BalanceFiat | null;
    /** Transfers on their way in that are not claimed yet: no part of `balanceSats`; null when none is known. */
    incoming: { count: number; amountSats: number } | null;
    syncedAt: string | null;
  };
  /** The account's newest refresh, kept until the next one starts; null when it never started one. */
  refresh: SparkRefreshView | null;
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

/**
 * A payment as `GET /v1/wallet/spark/payments` answers it (README.md, "Spark payments"): a stable shape of this
 * service, with closed sets for `direction`, `kind` and `status`, so a client lists received and sent payments without
 * knowing the SDK.
 */
export type SparkPaymentView = {
  id: string;
  direction: 'in' | 'out';
  kind: 'lightning' | 'spark';
  status: 'pending' | 'completed' | 'failed';
  amountSats: number;
  feeSats: number;
  time: string;
  invoice: string | null;
  address: string | null;
  description: string | null;
};

/** A stored send destination is a BOLT11 invoice (lower case, `ln…`) or a Spark address. */
const isInvoice = (destination: string): boolean => destination.startsWith('ln');

export function paymentView(row: PaymentRow): SparkPaymentView {
  const destination = row.sendDestination;
  return {
    id: row.id,
    direction: row.direction === 'send' ? 'out' : 'in',
    kind: row.method,
    status: row.status,
    amountSats: row.amountSats,
    feeSats: row.feeSats,
    time: iso(row.paidAt) as string,
    // The invoice the SDK reports, else the invoice the account's send named.
    invoice: row.invoice ?? (destination !== null && isInvoice(destination) ? destination : null),
    // The Spark address the account's send named; a received payment names none.
    address: destination !== null && !isInvoice(destination) ? destination : null,
    description: row.description,
  };
}

/** An amount entered in fiat as the routes answer it: the amount, and the price it was converted with (`rate`). */
function fiatView(fiat: SendFiat | null) {
  return {
    amountFiat: fiat ? { amount: fiat.amount, currency: fiat.currency } : null,
    rate: fiat ? { currency: fiat.currency, price: fiat.price, time: iso(fiat.priceTime) } : null,
  };
}

/**
 * A receive request as the routes answer it: the row, what the invoice says about itself (expiry, paid), and for an
 * invoice asked for in fiat that amount and the price its sats were computed with, so the client shows both.
 */
function receiveView(row: ReceiveRow) {
  const { fiat, ...receive } = row;
  return {
    ...receive,
    ...receiveStatus(row),
    ...fiatView(fiat),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

/** When the invoice of a stored destination expires; null for a Spark address, and for text the decoder does not read. */
function invoiceExpiresAt(destination: string): Date | null {
  const input = readSparkInput(destination);
  return input?.kind === 'bolt11' ? bolt11ExpiresAt(input.invoice) : null;
}

/**
 * When a send can no longer be paid: the expiry of its invoice, and for a send of a lookup the earlier of that and the
 * offer's (an OpenCryptoPay quote may run out before its invoice).
 */
function sendExpiresAt(send: { destination: string; lnurl: SendLnurl | null }): Date | null {
  const invoice = invoiceExpiresAt(send.destination);
  const offer = send.lnurl?.offer.expiresAt ? new Date(send.lnurl.offer.expiresAt) : null;
  // The destination of a send of a lookup is always the offer's invoice.
  return offer && invoice && offer < invoice ? offer : invoice;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * A send as the routes answer it: the row, what its destination is (`kind`, and for an invoice when it expires), and
 * for an amount entered in fiat that amount and the price it was converted with (`rate`), so the client can show fiat
 * next to the sats and the fee. `signContext` is handed through as the sync service stored it: the device reads it
 * strictly and trusts none of it. `swapEnabled` is the switch `dfxSwap`: only while it is on the answer carries `dfxSwap`,
 * the swap through DFX whose deposit the send pays; `swap` is the leaf swap of the send, a different thing.
 */
function sendView(row: SendRow, swapEnabled: boolean) {
  const { fiat, swapSats, confirmedAt, lnurl, dfxSwap, ...rest } = row;
  // The passkey confirmation of the send is wallet-api's own record: it is never answered.
  const send: Omit<SendRow, 'fiat' | 'swapSats' | 'confirmedAt' | 'lnurl' | 'dfxSwap' | 'passkeyConfirmation'> & {
    passkeyConfirmation?: unknown;
  } = { ...rest };
  delete send.passkeyConfirmation;
  return {
    ...send,
    // A send whose leaves have to be swapped with the service provider first: what the swap gives away, and when the
    // user confirmed the send with it. Until then it is prepared without a package.
    swap: swapSats === null ? null : { sats: swapSats, confirmedAt: iso(confirmedAt) },
    kind: sparkDestinationKind(row.destination),
    invoiceExpiresAt: iso(sendExpiresAt(row)),
    // A send of a scanned LNURL-pay or OpenCryptoPay link: the lookup and its offer as it was when the send was made
    // (docs/spark-scan-to-pay.md). The device reads from it only the lookup id and the offer's invoice, to bind the
    // send to the lookup it checked; what it checks before it signs (kind, invoice, metadata, payment hash, expiry,
    // quote id) it reads from the lookup itself. For its own request of the same invoice at the DFX API (section 3,
    // owner decision D1 of 2026-12-17) it takes host and link id from the scanned text and its own host list, and from
    // the offer only the quote id; merchant, fiat, link, host, link id and callback of the offer are never read.
    lnurl: lnurl ? { lookupId: lnurl.lookupId, offer: lnurl.offer } : null,
    ...(swapEnabled ? { dfxSwap } : {}),
    ...fiatView(fiat),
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
 * What the Spark endpoints need of `TransactionConfirmations` (feature `transactionPasskeyConfirmation`, README.md,
 * "Transaction confirmation"): the begin of a confirmation of a target, and its check, which answers the confirmation
 * to use up (403 `TransactionConfirmationRequired` without one, 400 `TransactionConfirmationInvalid` for one that is
 * not a fresh confirmation of this account and session for exactly the target).
 */
export type SparkSendConfirmations = Pick<TransactionConfirmations, 'begin' | 'check'>;

/** The values of a prepared send a confirmation is bound to (`SparkConfirmationTarget`). */
function confirmationTargetOf(row: SendRow): SparkConfirmationTarget {
  return {
    kind: 'spark-send',
    sendId: row.id,
    clientRequestId: row.clientRequestId,
    destination: row.destination,
    amountSat: row.amountSat as number,
    feeSat: row.feeSat as number,
    swapSats: row.swapSats,
  };
}

/** True when the send's passkey confirmation was bound to exactly its current amount and fee. */
function confirmedAsPrepared(row: SendRow): boolean {
  const confirmation = row.passkeyConfirmation;
  return confirmation !== null && confirmation.amountSat === row.amountSat && confirmation.feeSat === row.feeSat;
}

/**
 * The Spark endpoints (docs/spark-spike.md, step S1). The Breez SDK runs in the sync service; the device signs. This
 * service only reads and writes the Spark tables: the device's session, the sign requests and their answers, the
 * wallet state and payments the sync service keeps, and the receive and send requests the user starts. Built by the
 * factory of SparkModule; the clock and the pause of the long poll are parameters for the tests. `features` is
 * required, so a service cannot be built that skips the passkey confirmation of a send while
 * `transactionPasskeyConfirmation` is on; without `confirmations` such a confirmation is refused (403
 * `TransactionConfirmationRequired`), it never passes. `sendWatch` holds the waiting `GET send/:id`; SparkModule gives
 * the service the watch its listener feeds (`SparkSendEvents`). Without it no event arrives, so a wait ends only at its
 * deadline.
 */
export class SparkService {
  private readonly proofs: SparkIdentityProofs;
  /** The waits of `awaitSend` that are watched now, per account (`maxSendWaitsPerAccount`). */
  private readonly sendWaits = new Map<string, number>();

  constructor(
    private readonly store: SparkStore,
    private readonly features: WalletFeatures,
    private readonly now: () => number = Date.now,
    private readonly sleep: SparkSleep = sparkSleep,
    private readonly confirmations?: SparkSendConfirmations,
    private readonly sendWatch: SparkSendWatch = new SparkSendWatch(store, async () => new Set(), now, sleep),
    // What a send of a swap can name as its target now (SwapService); without it every swap is refused.
    private readonly swapTargets?: SwapTargets,
  ) {
    this.proofs = new SparkIdentityProofs(store);
  }

  /**
   * A challenge the device signs with its Spark identity key to prove that it holds it, before the identity is stored
   * as the account's Spark address or bound to a device session (docs/spark-spike.md, section 9).
   */
  issueIdentityChallenge(accountId: string, identityPublicKey: string, purpose: SparkIdentityPurpose) {
    return this.proofs.issue(accountId, purpose, identityPublicKey);
  }

  /**
   * Starts the device session. The identity must be the one of the account's stored Spark address, and the device must
   * prove it holds its key (a challenge with purpose `session`), so a session can only be opened by the wallet that
   * owns the identity. An identity has one open session at a time, across all accounts: a session of another account
   * that is no longer live is ended, a live one refuses the start with 409 `SparkIdentityInUse`.
   */
  async startSession(
    accountId: string,
    identityPublicKey: string,
    proof: Partial<SparkIdentityProof>,
  ): Promise<SparkStateView> {
    const stored = decodeSparkAddress(await this.store.storedSparkAddress(accountId));
    if (!stored) {
      throw WalletErrors.sparkAddressMissing();
    }
    if (stored.identityPublicKey !== identityPublicKey.toLowerCase()) {
      throw WalletErrors.sparkIdentityMismatch();
    }
    await this.proofs.verify(accountId, 'session', stored.identityPublicKey, proof);
    await this.store.endStaleSessions(accountId, stored.identityPublicKey, SPARK_LIMITS.sessionLiveSeconds);
    try {
      await this.store.upsertSession(accountId, stored.identityPublicKey);
    } catch (error) {
      if (isOpenIdentityConflict(error)) {
        throw WalletErrors.sparkIdentityInUse();
      }
      throw error;
    }
    return this.state(accountId);
  }

  async endSession(accountId: string): Promise<void> {
    await this.store.endSession(accountId);
  }

  /** A session the device has not ended and was seen on within `sessionLiveSeconds`. */
  private isLive(session: SessionRow | undefined): boolean {
    return (
      !!session &&
      session.endedAt === null &&
      this.now() - new Date(session.lastSeenAt).getTime() <= SPARK_LIMITS.sessionLiveSeconds * 1000
    );
  }

  /**
   * Starts a full comparison of the wallet with the Spark network, or joins the one that runs: the sync service carries
   * it out, also when nothing seems to have changed, and the state answers what became of it (`refresh`). It needs the
   * live session of a device, because what arrived is claimed with that device's signature (409 `SparkSessionRequired`
   * without one). 429 `SparkRefreshRateLimited` with `retryAfter` at the limit of started refreshes.
   */
  async startRefresh(accountId: string): Promise<{ refresh: SparkRefreshView; joined: boolean }> {
    if (!this.isLive(await this.store.session(accountId))) {
      throw WalletErrors.sparkSessionRequired();
    }
    const started = await this.store.startRefresh(accountId);
    if ('retryAfter' in started) {
      throw WalletErrors.sparkRefreshRateLimited(started.retryAfter);
    }
    return { refresh: refreshView(started.row), joined: started.joined };
  }

  async state(accountId: string): Promise<SparkStateView> {
    const [session, wallet, quotes, refresh] = await Promise.all([
      this.store.session(accountId),
      this.store.walletState(accountId),
      this.store.priceQuotes(),
      this.store.latestRefresh(accountId),
    ]);
    return {
      session: session
        ? {
            live: this.isLive(session),
            startedAt: iso(session.startedAt) as string,
            lastSeenAt: iso(session.lastSeenAt) as string,
          }
        : null,
      wallet: wallet
        ? {
            status: wallet.status,
            errorCode: wallet.errorCode,
            balanceSats: wallet.balanceSats,
            balanceFiat: wallet.balanceSats === null ? null : balanceFiat(wallet.balanceSats, quotes, this.now()),
            incoming: wallet.incoming,
            syncedAt: iso(wallet.syncedAt),
          }
        : { status: 'idle', errorCode: null, balanceSats: null, balanceFiat: null, incoming: null, syncedAt: null },
      refresh: refresh ? refreshView(refresh) : null,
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

  async payments(
    accountId: string,
    offset = 0,
    limit: number = SPARK_LIMITS.defaultPaymentsLimit,
  ): Promise<{ payments: SparkPaymentView[] }> {
    const rows = await this.store.payments(accountId, offset, limit);
    return { payments: rows.map(paymentView) };
  }

  /**
   * Stores a receive request. An invoice may be asked for in sats or in fiat (`amountFiat`, never both): an amount in
   * fiat is converted to sats here, once, with the current price of `price_quote` (rounded up, as for a send), and the
   * request keeps the amount and the price; the invoice the sync service makes asks for those sats. A Spark address
   * takes no amount in fiat (400 `SparkAmountInvalid`): it is no request for one amount.
   */
  async createReceive(
    accountId: string,
    request: { method: 'bolt11' | 'sparkAddress'; amountSats?: number; amountFiat?: unknown; description?: string },
  ) {
    if (request.amountSats !== undefined && request.amountFiat !== undefined) {
      throw WalletErrors.sparkAmountConflict();
    }
    const amountFiat = request.amountFiat === undefined ? null : readFiatAmount(request.amountFiat);
    if (amountFiat === undefined || (amountFiat && request.method !== 'bolt11')) {
      throw WalletErrors.sparkAmountInvalid();
    }
    const fiat = amountFiat ? await this.convert(amountFiat) : null;
    const row = await this.store.createReceive(
      accountId,
      {
        method: request.method,
        amountSats: fiat ? fiat.amountSats : (request.amountSats ?? null),
        description: request.description ?? null,
        fiat: fiat ? fiat.stored : null,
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

  /**
   * Stores a send to a Spark address or a BOLT11 invoice (see `readSparkDestination`); everything else, also a blank
   * destination, is refused before a request exists. A Spark address carries no amount, so it needs one, in sats or in
   * fiat (never both). An amount in fiat is converted to sats here, once, with the current price of `price_quote`,
   * rounded up; the send keeps the amount and the price.
   *
   * `clientRequestId` makes the request safe to send again: the id of a send the account already has answers that
   * send, whatever became of it, and stores nothing; with another destination, amount or `swap` it answers 409
   * `SparkRequestIdConflict`. A request that is sent again is not checked against the clock, the price or the offered
   * swap targets a second time.
   *
   * `swap` names the swap through DFX whose deposit the send pays (README.md, "Swap"): while the feature `dfxSwap` is
   * off, a request with it is refused with 403 `WalletFeatureDisabled` before any other check. A malformed one, one into
   * an asset that is not offered as a target now, or with more decimals than the target has is 400 `SwapInvalid`.
   */
  async createSend(accountId: string, request: SparkSendRequest) {
    if (request.swap !== undefined && !this.features.isEnabled('dfxSwap')) {
      throw WalletErrors.walletFeatureDisabled();
    }
    if (request.amountSats !== undefined && request.amountFiat !== undefined) {
      throw WalletErrors.sparkAmountConflict();
    }
    const amountFiat = request.amountFiat === undefined ? null : readFiatAmount(request.amountFiat);
    if (amountFiat === undefined) {
      throw WalletErrors.sparkAmountInvalid();
    }
    const dfxSwap = request.swap === undefined ? null : parsePaymentSwap(request.swap, SPARK_ASSET_ID);
    const lnurl = request.lookupId === undefined ? null : await this.lookupSend(accountId, request);
    const destination = lnurl ? lnurl.destination : readSparkDestination(request.destination ?? '');
    if (!destination) {
      throw WalletErrors.sparkDestinationUnsupported();
    }
    if (destination.kind === 'sparkAddress' && request.amountSats === undefined && !amountFiat) {
      throw WalletErrors.sparkAmountRequired();
    }
    // The invoice of a lookup carries its amount; the send stores none of its own.
    const asked = {
      destination: destination.destination,
      amountSats: lnurl ? null : (request.amountSats ?? null),
      amountFiat,
      dfxSwap,
    };
    const clientRequestId = request.clientRequestId?.toLowerCase() ?? null;
    const known = clientRequestId ? await this.store.sendByClientRequest(accountId, clientRequestId) : undefined;
    if (known) {
      return this.sameSend(known, asked);
    }
    if (dfxSwap) {
      await assertSwapOffered(dfxSwap, this.swapTargets);
    }
    const expiresAt = sendExpiresAt({ destination: destination.destination, lnurl: lnurl?.send ?? null });
    if (expiresAt && expiresAt.getTime() <= this.now()) {
      throw WalletErrors.sparkInvoiceExpired();
    }
    const fiat = amountFiat ? await this.convert(amountFiat) : null;
    // One unsettled send per invoice: the outcome of a send to an invoice is also settled by the invoice, which two
    // sends would share.
    const stored = await this.store.createSend(
      accountId,
      {
        destination: asked.destination,
        amountSats: fiat ? fiat.amountSats : asked.amountSats,
        clientRequestId,
        fiat: fiat ? fiat.stored : null,
        lnurl: lnurl?.send ?? null,
        ...(dfxSwap ? { dfxSwap } : {}),
      },
      SPARK_LIMITS.maxOpenRequests,
    );
    if (!stored) {
      const open =
        destination.kind === 'bolt11' ? await this.store.unsettledSendTo(accountId, asked.destination) : undefined;
      if (open) {
        throw WalletErrors.sparkInvoiceSendOpen(open);
      }
      throw WalletErrors.sparkTooManyOpenRequests();
    }
    // A request with the same id that was stored between the lookup above and the insert.
    return stored.created ? this.sendView(stored.row) : this.sameSend(stored.row, asked);
  }

  /** A send as the routes answer it ({@link sendView}); with `dfxSwap` only while that feature is on. */
  private sendView(row: SendRow): SparkSendView {
    return sendView(row, this.features.isEnabled('dfxSwap'));
  }

  /**
   * The invoice of a resolved lookup of the account, for `POST send` with `lookupId` (docs/spark-scan-to-pay.md). 400 `SparkLookupConflict` with a destination as well, 400 `SparkAmountConflict` with an amount in fiat or
   * an amount in sats that is not the invoice's; 404 `LnurlLookupNotFound`; 409 `LnurlLookupNotReady` while it is
   * pending or waits for an amount, 409 `LnurlLookupFailed` for a failed lookup (an amount the merchant changed, an
   * expired link, no Lightning, ...) and for an offer whose invoice is not the one it describes (amount, description
   * hash of the metadata, network). 403 `WalletFeatureDisabled` for the lookup of an OpenCryptoPay link while the feature
   * `openCryptoPay` is off; a send made while it was on goes on.
   */
  private async lookupSend(
    accountId: string,
    request: SparkSendRequest,
  ): Promise<{ destination: SparkInput & { kind: 'bolt11' }; send: NewSendLnurl }> {
    if (request.destination !== undefined) {
      throw walletError(400, 'SparkLookupConflict');
    }
    if (request.amountFiat !== undefined) {
      throw WalletErrors.sparkAmountConflict();
    }
    const lookup = await this.store.lnurlLookup(accountId, request.lookupId as string);
    if (!lookup) {
      throw walletError(404, 'LnurlLookupNotFound');
    }
    if (openCryptoPayTarget(new URL(lookup.target))) {
      this.features.assertEnabled('openCryptoPay');
    }
    if (lookup.status === 'failed') {
      throw walletError(409, 'LnurlLookupFailed');
    }
    const offer = lookup.status === 'invoice' ? lookup.offer : null;
    if (!offer?.invoice) {
      throw walletError(409, 'LnurlLookupNotReady');
    }
    const destination = readSparkDestination(offer.invoice.bolt11);
    if (
      destination?.kind !== 'bolt11' ||
      destination.invoice.amountMsat !== BigInt(offer.invoice.amountMsat) ||
      // Whole sats only: a send stores, shows and confirms sats, never a part of one.
      !Number.isSafeInteger(offer.invoice.amountSats) ||
      offer.invoice.amountSats * 1000 !== offer.invoice.amountMsat ||
      destination.invoice.descriptionHash !== sha256Hex(offer.metadata)
    ) {
      throw walletError(409, 'LnurlLookupFailed');
    }
    if (request.amountSats !== undefined && request.amountSats !== offer.invoice.amountSats) {
      throw WalletErrors.sparkAmountConflict();
    }
    return { destination, send: { lookupId: lookup.id, offer, openCryptoPayId: lookup.openCryptoPayId } };
  }

  /**
   * Answers the send a request id already has when the request asks for the same destination and the same amount (in
   * sats, or the same fiat amount and currency: its sats were fixed by the first request), for the same swap or none; 409
   * `SparkRequestIdConflict` otherwise. While the feature `dfxSwap` is off no request names a swap, and none is compared.
   */
  private sameSend(
    row: SendRow,
    asked: {
      destination: string;
      amountSats: number | null;
      amountFiat: FiatAmount | null;
      dfxSwap: PaymentSwap | null;
    },
  ) {
    const sameAmount = asked.amountFiat
      ? row.fiat !== null &&
        row.fiat.currency === asked.amountFiat.currency &&
        sameFiatAmount(row.fiat.amount, asked.amountFiat.amount)
      : row.fiat === null && row.amountSats === asked.amountSats;
    const otherSwap = this.features.isEnabled('dfxSwap') && !sameSwap(row.dfxSwap, asked.dfxSwap);
    if (row.destination !== asked.destination || !sameAmount || otherSwap) {
      throw WalletErrors.sparkRequestIdConflict();
    }
    return this.sendView(row);
  }

  /**
   * Converts a fiat amount to sats with the current price the sync service keeps. A missing price, or one older than
   * the price routes call fresh, answers 503 `PricesNotSynced`, the code of those routes: a send or a receive is never
   * converted with a stale price. Neither is it with a simulated one (docs/sync-service.md, "Price simulator"): the sats
   * are real where Spark runs on mainnet, the price is invented.
   */
  private async convert(amountFiat: FiatAmount): Promise<{ amountSats: number; stored: SendFiat }> {
    const quote = await this.store.quote(amountFiat.currency);
    if (!quote || quote.simulated || priceFreshness(quote.syncedAt, QUOTE_FRESH_MS, this.now()).stale) {
      throw WalletErrors.pricesNotSynced();
    }
    const amountSats = fiatToSats(amountFiat.amount, quote.price);
    if (amountSats === undefined) {
      throw WalletErrors.sparkAmountInvalid();
    }
    return {
      amountSats,
      stored: {
        amount: amountFiat.amount,
        currency: amountFiat.currency,
        price: quote.price,
        priceTime: quote.sourceTime,
      },
    };
  }

  /**
   * The sends of the account that are not final, and, unless `unfinishedOnly`, those that became final in the last 24
   * hours, newest first, each as `GET send/:id` answers it. The device keeps no list of its own: after a restart it
   * finds the payments it started here, by `clientRequestId`.
   */
  async sends(accountId: string, unfinishedOnly = false) {
    const rows = await this.store.listSends(accountId, unfinishedOnly, {
      unfinished: SPARK_LIMITS.maxListedUnfinishedSends,
      final: SPARK_LIMITS.maxListedFinalSends,
      finalSeconds: SPARK_LIMITS.listedFinalSeconds,
    });
    return { sends: rows.map((row) => this.sendView(row)) };
  }

  async send(accountId: string, id: string) {
    const row = await this.store.send(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    return this.sendView(row);
  }

  /**
   * The send of `GET send/:id` with `waitSeconds` and `knownStatus`: answered at once when its status is not
   * `knownStatus`, else as soon as the send changes, at the latest after `waitSeconds` (at most `maxSendWaitSeconds`)
   * unchanged, or when the client has gone.
   *
   * The send changes when its status does, and also when it changes under the same status: a prepared send that waited
   * for its leaf swap gets its package, and a send that is renewed or whose swap is offered anew goes back to
   * `requested` and is prepared again, which may happen between two reads. Status alone cannot tell those apart, so the
   * wait also ends when the version of the row (`SparkStore.sendVersion`) is no longer the one it read first. The version
   * is read before the send, so a change of the status between the two reads answers at once, and a change under the
   * same status ends the wait as it begins.
   *
   * The request registers with the watch of the process (`SparkSendWatch`) before its first read, so no change after
   * that read is lost. It reads the version and the whole send, checks the session once more (it may have ended between
   * the guard and the registration) and hands its wait to the watch, which ends it by the event of a changed or deleted
   * send or an ended session, at the deadline (or the expiry of the token, if earlier) or when the client has gone;
   * nothing reads the database for the request meanwhile. After the wait the request reads the version again, and the
   * whole send once more after a change. When nothing changed for it before the deadline (the event was older than its
   * first read), it waits on. A change or an ended session that only the read after the deadline finds had no event; the
   * watch logs it as a defect of the event path (`foundChange`). For a client that has gone it reads nothing more, before the wait (gone during the read of the
   * version or of the send: answered `undefined`) and after it. 404 `SparkRequestNotFound` for a send that is unknown or gone, also during the wait. The
   * checks run in the order of a request without a wait: after every read that follows a wait `wait.checkSwitches` and
   * `wait.recheck` (the session, so a session that ended ends the wait with 401 whether the send changes or not), then
   * the 404 of a send that is gone, then `wait.checkSend`. At most `maxSendWaitsPerAccount` requests of one account wait
   * at once; a request beyond them answers at once with the send it read. `wait.waited` gets the time from the hand-over
   * to the end the watch names (the time the event was taken, or the deadline, never past it), so the logged time is the
   * request's own work.
   */
  async awaitSend(
    accountId: string,
    id: string,
    knownStatus: string,
    waitSeconds: number,
    wait: SparkSendWait,
  ): Promise<SparkSendView | undefined> {
    const deadline = this.now() + Math.min(waitSeconds, SPARK_LIMITS.maxSendWaitSeconds) * 1000;
    const watched = this.sendWatch.register({ accountId, id, sessionId: wait.session });
    try {
      return await this.awaitWatchedSend(accountId, id, knownStatus, deadline, wait, watched);
    } finally {
      watched.close();
    }
  }

  private async awaitWatchedSend(
    accountId: string,
    id: string,
    knownStatus: string,
    deadline: number,
    wait: SparkSendWait,
    watched: SparkSendRegistration,
  ): Promise<SparkSendView | undefined> {
    const first = await this.store.sendVersion(accountId, id);
    // A client that went during the first read gets no read of the whole send: nobody hears an answer.
    if (wait.signal.aborted) {
      return undefined;
    }
    let send = await this.send(accountId, id);
    // One that went during the read of the send gets no session check, which reads the account and the session.
    if (wait.signal.aborted) {
      return undefined;
    }
    wait.checkSend(send);
    const running = this.sendWaits.get(accountId) ?? 0;
    if (
      !first ||
      first.status !== knownStatus ||
      send.status !== knownStatus ||
      running >= SPARK_LIMITS.maxSendWaitsPerAccount ||
      this.now() >= deadline
    ) {
      return send;
    }
    this.sendWaits.set(accountId, running + 1);
    try {
      // The token's expiry ends the wait too: the request's own session check then answers 401.
      const end = Math.min(deadline, wait.expiresAt);
      // The session may have ended after the guard checked it and before the registration, where no event reaches it.
      await wait.recheck();
      // The end of a session sends an event too, the expiry of its token does not. A client that goes during the check
      // gets 401 as well, which says nothing of the session.
      const recheck = async () => {
        try {
          await wait.recheck();
        } catch (error) {
          const unauthorized = error instanceof HttpException && error.getStatus() === 401;
          if (unauthorized && !wait.signal.aborted && this.now() < wait.expiresAt) {
            watched.foundChange();
          }
          throw error;
        }
      };
      let changed: boolean;
      let ended: number;
      do {
        const from = this.now();
        wait.waiting(Math.max(0, end - from));
        ended = await watched.until({ seen: first, deadline: end, signal: wait.signal });
        // The request did nothing from the hand-over to the end the watch names: that is the wait for a change. Its
        // reads and checks before and after stay in the logged time, and so does a timer that ran late.
        wait.waited(Math.max(0, ended - from));
        // A client that has gone, also during a step after the wait, gets nothing more read for it.
        if (wait.signal.aborted) {
          return send;
        }
        const current = await this.store.sendVersion(accountId, id);
        changed = current?.status !== knownStatus || current.version !== first.version;
        if (changed) {
          // Without an event before the deadline or right after it, the event was lost: the watch logs that.
          watched.foundChange();
        }
        if (wait.signal.aborted) {
          return send;
        }
        wait.checkSwitches();
        await recheck();
        if (wait.signal.aborted) {
          return send;
        }
        if (!current) {
          throw WalletErrors.sparkRequestNotFound();
        }
        // An event that changed nothing for the request is older than its first read: it waits on.
      } while (ended < end && !changed);
      if (changed) {
        // The read of the changed send is checked like every other read of the wait.
        const row = await this.store.send(accountId, id);
        if (wait.signal.aborted) {
          return send;
        }
        wait.checkSwitches();
        await recheck();
        if (!row) {
          throw WalletErrors.sparkRequestNotFound();
        }
        send = this.sendView(row);
      }
      wait.checkSend(send);
      return send;
    } finally {
      const left = (this.sendWaits.get(accountId) as number) - 1;
      if (left > 0) {
        this.sendWaits.set(accountId, left);
      } else {
        this.sendWaits.delete(accountId);
      }
    }
  }

  /**
   * Stores the device's signature of the prepared package. The device checked the package against what the user
   * confirmed before it signed (docs/spark-spike.md, 6.1); the sync service publishes it. While
   * `transactionPasskeyConfirmation` is on, only the signature of a package whose amount and fee are exactly those of
   * the send's passkey confirmation (`POST send/:id/confirm`) is stored; any other is refused with 403
   * `TransactionConfirmationRequired` and nothing is stored.
   */
  async signSend(accountId: string, id: string, signature: unknown) {
    if (!fitsAnswer(signature)) {
      throw WalletErrors.sparkAnswerTooLarge();
    }
    // A send of a lookup whose quote or invoice ran out takes no signature: nothing is published for it, and the way on
    // is a renewal of the lookup (`POST /v1/wallet/lnurl/lookups/:id/renew`) and a new send.
    const current = await this.store.send(accountId, id);
    const expiresAt = current?.lnurl ? sendExpiresAt(current) : null;
    if (expiresAt && expiresAt.getTime() <= this.now()) {
      throw WalletErrors.sparkInvoiceExpired();
    }
    const confirmed = this.confirmationRequired();
    // An OpenCryptoPay payment that a Bitcoin payment of the account pays already takes no signature (409
    // `OpenCryptoPayUnresolved`).
    if (!(await this.store.signSend(accountId, id, signature, confirmed, current?.lnurl?.offer))) {
      await this.failedSendClose(accountId, id, confirmed);
    }
    return this.send(accountId, id);
  }

  private confirmationRequired(): boolean {
    return this.features.isEnabled('transactionPasskeyConfirmation');
  }

  /**
   * The values a confirmation of the send `id` is bound to, read from the send as it is now (README.md, "Transaction
   * confirmation", "Spark sends"). 404 `SparkRequestNotFound`; 409 `SparkRequestClosed` for a send that is not prepared
   * or has no amount and fee yet; 410 `SparkRequestExpired` for a prepared send that ran out.
   */
  private async confirmable(accountId: string, id: string): Promise<SendRow> {
    const row = await this.store.send(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    if (row.status !== 'prepared' || row.amountSat === null || row.feeSat === null) {
      throw WalletErrors.sparkRequestClosed();
    }
    if (row.expiresAt !== null && row.expiresAt.getTime() <= this.now()) {
      throw WalletErrors.sparkRequestExpired();
    }
    return row;
  }

  /**
   * The begin of the passkey confirmation of a prepared send (`POST send/:id/confirm/begin`, feature
   * `transactionPasskeyConfirmation`): the challenge of `TransactionConfirmations.begin` for exactly this send as it is
   * prepared now, in the form of the account's kind, with the send's id.
   */
  async beginConfirmation(
    accountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    id: string,
    origin?: string,
  ): Promise<ConfirmationBegin & { sendId: string }> {
    const row = await this.confirmable(accountId, id);
    if (!this.confirmations) {
      throw walletError(403, 'TransactionConfirmationRequired');
    }
    const begun = await this.confirmations.begin(accountId, sessionKey, client, confirmationTargetOf(row), origin);
    return { ...begun, sendId: row.id };
  }

  /**
   * Stores that the user confirmed a prepared send (`POST send/:id/confirm`).
   *
   * While `transactionPasskeyConfirmation` is on, every prepared send is confirmed this way before the device signs
   * anything, with `confirmation`: the answer to the challenge of {@link beginConfirmation}, bound to exactly this send,
   * its amount, fee and leaf swap. It is checked (403 `TransactionConfirmationRequired` without it, 400
   * `TransactionConfirmationInvalid` for one that is not a fresh confirmation of this account and session for exactly
   * the send as it is prepared now: another send, another fee, a used challenge) and used up in the transaction that
   * marks the send confirmed. A send that waits for its leaf swap is confirmed for the swap at the same time. Sent again
   * for a send that is confirmed already with its current amount and fee, it changes nothing and answers the send.
   *
   * While the feature is off, `confirmation` is ignored: a send that needs a leaf swap first is confirmed for it (one
   * confirmation, one swap), and a send that has its package is answered as it is.
   *
   * 404 `SparkRequestNotFound`; 409 `SparkRequestClosed` for a send that is not prepared (or, feature off, has no swap
   * and no package); 410 `SparkRequestExpired` when the prepared send ran out before the confirmation arrived.
   */
  async confirmSend(accountId: string, id: string, sessionKey?: string, confirmation?: unknown) {
    if (this.confirmationRequired()) {
      return this.confirmWithPasskey(accountId, id, sessionKey, confirmation);
    }
    if (await this.store.confirmSend(accountId, id)) {
      return this.send(accountId, id);
    }
    const row = await this.store.send(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    if (row.status !== 'prepared' || (row.swapSats === null && row.package === null)) {
      throw WalletErrors.sparkRequestClosed();
    }
    if (row.swapSats !== null && row.confirmedAt === null) {
      throw WalletErrors.sparkRequestExpired();
    }
    return this.sendView(row);
  }

  private async confirmWithPasskey(accountId: string, id: string, sessionKey?: string, confirmation?: unknown) {
    const current = await this.store.send(accountId, id);
    // A repeat of a confirmation that was taken (its answer was lost): answered as the send is, nothing checked again.
    if (current && current.status === 'prepared' && confirmedAsPrepared(current)) {
      return this.sendView(current);
    }
    const row = await this.confirmable(accountId, id);
    const target = confirmationTargetOf(row);
    if (!this.confirmations) {
      throw walletError(403, 'TransactionConfirmationRequired');
    }
    const checked = await this.confirmations.check(accountId, sessionKey, target, confirmation);
    // Null means the check's own switch was off when it ran: it checked nothing, so nothing is marked confirmed (the
    // switch may change between the read above and the check). Fails closed.
    if (checked === null) {
      throw walletError(403, 'TransactionConfirmationRequired');
    }
    await this.store.confirmSendWith(accountId, id, target, (tx) =>
      useTransactionConfirmation(tx, checked as UsableConfirmation),
    );
    return this.send(accountId, id);
  }

  /**
   * Closes a prepared send the device will not sign; `code` is the device's reason, never free text. The send ends
   * `refused`, or `failed` for the code `answer-too-large` (`SparkStore.refuseSend`).
   */
  async refuseSend(accountId: string, id: string, code: string) {
    if (!(await this.store.refuseSend(accountId, id, code))) {
      await this.failedSendClose(accountId, id);
    }
    return this.send(accountId, id);
  }

  /**
   * Sends a prepared send the device has not signed back to be prepared again, and answers it: one whose package is
   * still valid, one whose package has run out, and one the sync service set `expired` for that. This is the way on
   * when a package expired before the user confirmed it. A send that is `requested` already (renewed before, or not
   * prepared yet) is answered as it is, so the request can be sent again.
   *
   * 409 `SparkRequestClosed` for a send the device signed or that has ended otherwise (signed, publishing, published,
   * unknown, failed, refused, or expired after its signature): it is never prepared a second time. 410
   * `SparkInvoiceExpired` when the invoice itself has expired: no new package could pay it. Renewing an `expired` send
   * opens it again, so it answers 409 `SparkInvoiceSendOpen` when another send holds its invoice by now, and 429
   * `SparkTooManyOpenRequests` at the open cap.
   */
  async renewSend(accountId: string, id: string) {
    const row = await this.store.send(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    if (row.status === 'requested') {
      return this.sendView(row);
    }
    if ((row.status !== 'prepared' && row.status !== 'expired') || row.signedAt !== null) {
      throw WalletErrors.sparkRequestClosed();
    }
    const expiresAt = sendExpiresAt(row);
    if (expiresAt && expiresAt.getTime() <= this.now()) {
      throw WalletErrors.sparkInvoiceExpired();
    }
    if (!(await this.store.renewSend(accountId, id, SPARK_LIMITS.maxOpenRequests))) {
      await this.failedRenew(accountId, id);
    }
    return this.send(accountId, id);
  }

  /**
   * Throws the error of a renewal that changed nothing, read from the send as it is now; returns for a send that is
   * `requested` (another request renewed it meanwhile).
   */
  private async failedRenew(accountId: string, id: string): Promise<void> {
    const row = await this.store.send(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    if (row.status === 'requested') {
      return;
    }
    if (row.status !== 'expired' || row.signedAt !== null) {
      throw WalletErrors.sparkRequestClosed();
    }
    const open = await this.store.unsettledSendTo(accountId, row.destination);
    if (open) {
      throw WalletErrors.sparkInvoiceSendOpen(open);
    }
    throw WalletErrors.sparkTooManyOpenRequests();
  }

  /**
   * Throws the error of a signature or refusal that changed nothing: unknown, expired, or no longer prepared. A
   * prepared send without a package (it waits for its leaf swap) has nothing to sign yet: closed for this step.
   */
  private async failedSendClose(accountId: string, id: string, confirmed = false): Promise<never> {
    const row = await this.store.send(accountId, id);
    if (!row) {
      throw WalletErrors.sparkRequestNotFound();
    }
    // While the passkey confirmation is required: a prepared package that is not confirmed with its amount and fee.
    if (confirmed && row.status === 'prepared' && row.package !== null && !confirmedAsPrepared(row)) {
      throw walletError(403, 'TransactionConfirmationRequired');
    }
    if (row.status === 'prepared' && row.package !== null) {
      throw WalletErrors.sparkRequestExpired();
    }
    throw WalletErrors.sparkRequestClosed();
  }
}
