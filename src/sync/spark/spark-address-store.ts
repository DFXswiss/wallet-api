import type { Queryable } from '../database';

/**
 * `spark_lightning_address` as the sync service writes it (migration 1799240000000-SparkLightningAddress,
 * docs/lightning-address.md, section 7): one row per identity and address domain, `requested` -> `registered`, or
 * `failed` with a short code and a next attempt. Only `wallet_sync` writes it; it may read, insert and update it.
 */

export type LightningAddressStatus = 'requested' | 'registered' | 'failed';

export type StoredLightningAddress = {
  id: string;
  accountId: string;
  name: string;
  status: LightningAddressStatus;
  errorCode: string | null;
  /** True when `next_attempt_at` is empty or past. */
  due: boolean;
};

/** When a failed register is tried again (docs/lightning-address.md, section 6). */
export type LightningAddressRetry =
  /** At the time the attempt set when it was claimed (`claim`): the backoff of opening a wallet. */
  | 'backoff'
  /** After 24 hours (`rate-limited`). */
  | 'day'
  /** Never (`name-taken`). */
  | 'never';

/** The backoff of an attempt: a minute, twice as long after each further one, at most 30 minutes (SPARK_REOPEN_*). */
export const LIGHTNING_ADDRESS_RETRY_SECONDS = 60;
export const LIGHTNING_ADDRESS_RETRY_MAX_SECONDS = 30 * 60;

export class SparkAddressStore {
  constructor(private readonly db: Queryable) {}

  /** The row of `identityPublicKey` on `domain`, whichever account it belongs to. */
  async row(domain: string, identityPublicKey: string): Promise<StoredLightningAddress | undefined> {
    const [row] = await this.db.query<{
      id: string;
      wallet_account_id: string;
      name: string;
      status: LightningAddressStatus;
      error_code: string | null;
      due: boolean;
    }>(
      `SELECT "id", "wallet_account_id", "name", "status", "error_code",
         ("next_attempt_at" IS NULL OR "next_attempt_at" <= now()) AS "due"
       FROM "spark_lightning_address" WHERE "domain" = $1 AND "identity_public_key" = $2`,
      [domain, identityPublicKey],
    );
    return row
      ? {
          id: row.id,
          accountId: row.wallet_account_id,
          name: row.name,
          status: row.status,
          errorCode: row.error_code,
          due: row.due,
        }
      : undefined;
  }

  /** Inserts the row of the identity as `requested`, unless it exists (a run of another sync service took it). */
  async insert(accountId: string, identityPublicKey: string, domain: string, name: string): Promise<void> {
    await this.db.query(
      `INSERT INTO "spark_lightning_address" ("wallet_account_id", "identity_public_key", "domain", "name")
       VALUES ($1, $2, $3, $4) ON CONFLICT ("domain", "identity_public_key") DO NOTHING`,
      [accountId, identityPublicKey, domain, name],
    );
  }

  /** Moves the row to the account the identity is bound to now, whatever its status. */
  async moveTo(id: string, accountId: string): Promise<void> {
    await this.db.query(
      `UPDATE "spark_lightning_address" SET "wallet_account_id" = $2, "updated_at" = now() WHERE "id" = $1`,
      [id, accountId],
    );
  }

  /**
   * Claims a due attempt: the row becomes `requested` (also a `failed` one that is due, never one that failed with
   * `name-taken`), its code is cleared, and its next attempt is set before the register is sent, so a row left
   * `requested` by a stop is tried again after that time. False when the row is not due (another run claimed it).
   */
  async claim(id: string): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE "spark_lightning_address" SET "status" = 'requested', "error_code" = NULL, "attempts" = "attempts" + 1,
         "next_attempt_at" = now() + make_interval(secs => LEAST($2::double precision * power(2, LEAST("attempts", 30)), $3)),
         "updated_at" = now()
       WHERE "id" = $1
         AND ("status" = 'requested' OR ("status" = 'failed' AND "error_code" <> 'name-taken'))
         AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= now())
       RETURNING "id"`,
      [id, LIGHTNING_ADDRESS_RETRY_SECONDS, LIGHTNING_ADDRESS_RETRY_MAX_SECONDS],
    );
    return rows.length > 0;
  }

  async registered(id: string): Promise<void> {
    await this.db.query(
      `UPDATE "spark_lightning_address" SET "status" = 'registered', "error_code" = NULL, "next_attempt_at" = NULL,
         "registered_at" = now(), "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [id],
    );
  }

  async failed(id: string, errorCode: string, retry: LightningAddressRetry): Promise<void> {
    await this.db.query(
      `UPDATE "spark_lightning_address" SET "status" = 'failed', "error_code" = $2,
         "next_attempt_at" = CASE $3::text WHEN 'never' THEN NULL WHEN 'day' THEN now() + interval '24 hours'
           ELSE "next_attempt_at" END,
         "updated_at" = now()
       WHERE "id" = $1 AND "status" = 'requested'`,
      [id, errorCode, retry],
    );
  }
}
