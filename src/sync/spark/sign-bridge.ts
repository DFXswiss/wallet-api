import { AsyncLocalStorage } from 'node:async_hooks';
import type { Queryable } from '../database';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';
import type { SdkSignerObject } from './sdk-port';

/**
 * The signers the SDK gets in the sync service (docs/spark-spike.md, sections 1 and 4). Every call becomes a row of
 * `spark_sign_request`; the device reads it through wallet-api, checks it, signs and writes the answer, which the call
 * then returns. The mnemonic and every private key stay on the device.
 */

export type SparkJob = 'session' | 'claim' | 'receive' | 'send';
export type SignJob = { job: SparkJob; jobRef: string | null };

const jobContext = new AsyncLocalStorage<SignJob>();

/**
 * Runs `work` as `job`: every sign request it causes carries the job, so the device can bind its decision to what the
 * user started (spike, 6.2). Outside a job, a request belongs to the job `session` (connect, operator login).
 */
export function runInJob<T>(job: SignJob, work: () => Promise<T>): Promise<T> {
  return jobContext.run(job, work);
}

export function currentJob(): SignJob {
  return jobContext.getStore() ?? { job: 'session', jobRef: null };
}

/** The device refused the request; `code` is its refusal code, never free text. */
export class SignRefusedError extends Error {
  constructor(readonly code: string) {
    super(`signer request refused: ${code}`);
  }
}

/** The device did not answer in time (or the request expired). */
export class SignTimeoutError extends Error {
  constructor() {
    super('signer request timed out');
  }
}

export const SPARK_SIGNER_METHODS = [
  'getPublicKeyForLeaf',
  'getStaticDepositPublicKey',
  'signAuthenticationChallenge',
  'signMessage',
  'signLeafRefundSpend',
  'signFrost',
  'prepareTransfer',
  'prepareClaim',
  'prepareLightningReceive',
  'prepareStaticDeposit',
  'startStaticDepositRefund',
  'signStaticDepositRefund',
  'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery',
  'signSparkInvoice',
  'prepareTokenTransaction',
  'prepareStaticDepositClaim',
] as const;

export const BREEZ_SIGNER_METHODS = [
  'derivePublicKey',
  'signEcdsa',
  'signEcdsaRecoverable',
  'encryptEcies',
  'decryptEcies',
  'signHashSchnorr',
  'hmacSha256',
] as const;

/** The operator login must be answered within the operators' one-minute challenge timeout (spike, section 4). */
const LOGIN_METHOD = 'signAuthenticationChallenge';

type SignRow = { status: string; answer: unknown; refusal_code: string | null };

export class SignRequestStore {
  constructor(private readonly db: Queryable) {}

  async insert(
    accountId: string,
    job: SignJob,
    signer: 'spark' | 'breez',
    method: string,
    request: unknown,
    expiresAt: Date,
  ): Promise<string> {
    const [row] = await this.db.query<{ id: string }>(
      `INSERT INTO "spark_sign_request" ("wallet_account_id", "job", "job_ref", "signer", "method", "request", "expires_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING "id"`,
      [accountId, job.job, job.jobRef, signer, method, JSON.stringify(request), expiresAt],
    );
    return row.id;
  }

  async read(id: string): Promise<SignRow | undefined> {
    const [row] = await this.db.query<SignRow>(
      `SELECT "status", "answer", "refusal_code" FROM "spark_sign_request" WHERE "id" = $1`,
      [id],
    );
    return row;
  }

  /** Marks the pending requests whose time is up as expired; returns how many. */
  async expireOverdue(): Promise<number> {
    const rows = await this.db.query(
      `UPDATE "spark_sign_request" SET "status" = 'expired' WHERE "status" = 'pending' AND "expires_at" <= now()
       RETURNING "id"`,
    );
    return rows.length;
  }

  /** Removes closed requests after a day; they carry no state the SDK still needs. */
  async purge(): Promise<void> {
    await this.db.query(
      `DELETE FROM "spark_sign_request" WHERE "status" <> 'pending' AND "created_at" < now() - interval '1 day'`,
    );
  }
}

export type SignBridgeOptions = { signTimeoutMs: number; loginSignTimeoutMs: number; pollMs?: number };

export class SignBridge {
  private readonly pollMs: number;

  constructor(
    private readonly store: SignRequestStore,
    private readonly options: SignBridgeOptions,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.pollMs = options.pollMs ?? 150;
  }

  /** Puts one signer call into the database and waits for the device's answer. */
  async call(accountId: string, signer: 'spark' | 'breez', method: string, args: unknown[]): Promise<unknown> {
    const timeout = method === LOGIN_METHOD ? this.options.loginSignTimeoutMs : this.options.signTimeoutMs;
    const deadline = this.now() + timeout;
    const id = await this.store.insert(
      accountId,
      currentJob(),
      signer,
      method,
      { args: encodeSparkValue(args) },
      new Date(deadline),
    );
    for (;;) {
      const row = await this.store.read(id);
      if (row?.status === 'answered') {
        return decodeSparkValue(row.answer);
      }
      if (row?.status === 'refused') {
        throw new SignRefusedError(row.refusal_code ?? 'refused');
      }
      if (!row || row.status === 'expired' || this.now() >= deadline) {
        throw new SignTimeoutError();
      }
      await this.sleep(this.pollMs);
    }
  }
}

function hexToBytes(hex: string): number[] {
  return [...Buffer.from(hex, 'hex')];
}

/**
 * The two signer objects for one wallet. The identity public key is answered from the device's session (public data,
 * no round trip); leaf public keys are cached once the device has answered them; everything else goes to the device.
 */
export function proxySigners(
  bridge: SignBridge,
  accountId: string,
  identityPublicKey: string,
): { breez: SdkSignerObject; spark: SdkSignerObject } {
  const leafKeys = new Map<string, unknown>();
  const spark: SdkSignerObject = {
    isRemote: () => true,
    getIdentityPublicKey: async () => ({ bytes: hexToBytes(identityPublicKey) }),
  };
  for (const method of SPARK_SIGNER_METHODS) {
    spark[method] = (...args: unknown[]) => bridge.call(accountId, 'spark', method, args);
  }
  spark.getPublicKeyForLeaf = async (leaf: { id: string }) => {
    const cached = leafKeys.get(leaf.id);
    if (cached !== undefined) {
      return cached;
    }
    const key = await bridge.call(accountId, 'spark', 'getPublicKeyForLeaf', [leaf]);
    leafKeys.set(leaf.id, key);
    return key;
  };
  const breez: SdkSignerObject = {};
  for (const method of BREEZ_SIGNER_METHODS) {
    breez[method] = (...args: unknown[]) => bridge.call(accountId, 'breez', method, args);
  }
  return { breez, spark };
}
