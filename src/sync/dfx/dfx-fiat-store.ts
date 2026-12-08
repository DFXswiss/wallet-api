import { FIAT_CURRENCIES, FiatCurrency, formatCents } from '../../fiat/fiat-model';
import type { TransactionalDb } from '../prices/price-writer';
import type { FiatBalancesAnswer, FiatMovement } from './dfx-fiat-parsers';

/** A linked account whose fiat balances are due, with the credential to read them. */
export type DueFiatAccount = { walletAccountId: string; credential: string };

const FOREIGN_KEY_VIOLATION = '23503';

/** The foreign keys from the `fiat_*` tables to `dfx_link` (migration FiatBalance1798760000000). */
const LINK_FOREIGN_KEYS: ReadonlySet<string> = new Set([
  'FK_fiat_sync_state_dfx_link',
  'FK_fiat_balance_dfx_link',
  'FK_fiat_balance_movement_dfx_link',
]);

/**
 * True for the error of a row whose link was deleted while it was written: the foreign key to `dfx_link` refused it.
 * The sync role may not lock a `dfx_link` row (that needs a write privilege), so the foreign key is the check.
 */
export function isLinkGone(error: unknown): boolean {
  const failure = error as { code?: unknown; constraint?: unknown } | null;
  return (
    failure?.code === FOREIGN_KEY_VIOLATION &&
    typeof failure.constraint === 'string' &&
    LINK_FOREIGN_KEYS.has(failure.constraint)
  );
}

/**
 * The reads and writes of the fiat balance job: it reads `dfx_link` (wallet-api's), and writes `fiat_sync_state`,
 * `fiat_balance`, and `fiat_balance_movement`, which wallet-api only reads.
 */
export class DfxFiatStore {
  constructor(private readonly db: TransactionalDb) {}

  /**
   * The linked accounts (not `revoked`) that the job did not try within `intervalMs`, those never tried first, then the
   * ones tried longest ago; at most `limit`.
   */
  async dueAccounts(intervalMs: number, limit: number): Promise<DueFiatAccount[]> {
    const rows = await this.db.query<{ wallet_account_id: string; credential: string }>(
      `SELECT l."wallet_account_id", l."credential" FROM "dfx_link" l
       LEFT JOIN "fiat_sync_state" s ON s."wallet_account_id" = l."wallet_account_id"
       WHERE l."state" <> 'revoked'
         AND (s."attempted_at" IS NULL OR s."attempted_at" <= now() - make_interval(secs => $1::double precision))
       ORDER BY s."attempted_at" ASC NULLS FIRST, l."wallet_account_id"
       LIMIT $2`,
      [intervalMs / 1000, limit],
    );
    return rows.map((row) => ({ walletAccountId: row.wallet_account_id, credential: row.credential }));
  }

  /** The creation time of the newest stored movement of a currency: where the next history read starts. */
  async newestMovement(walletAccountId: string, currency: FiatCurrency): Promise<Date | null> {
    const [row] = await this.db.query<{ created: Date | null }>(
      `SELECT max("created") AS "created" FROM "fiat_balance_movement"
       WHERE "wallet_account_id" = $1 AND "currency" = $2`,
      [walletAccountId, currency],
    );
    return row.created === null ? null : new Date(row.created);
  }

  /**
   * Stores one sync of an account in one database transaction: both balances, the movements (each once; one read again
   * is updated), and the sync time. Answers false and stores nothing when the link was deleted or revoked before the
   * sync, or deleted while it is stored (the foreign keys of the `fiat_*` tables refuse the rows; no row lock on
   * `dfx_link`, which the sync role may only read).
   */
  async save(
    walletAccountId: string,
    answer: FiatBalancesAnswer,
    movements: readonly FiatMovement[],
    at: Date,
  ): Promise<boolean> {
    try {
      return await this.saveLinked(walletAccountId, answer, movements, at);
    } catch (error) {
      if (isLinkGone(error)) {
        return false;
      }
      throw error;
    }
  }

  private saveLinked(
    walletAccountId: string,
    answer: FiatBalancesAnswer,
    movements: readonly FiatMovement[],
    at: Date,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const link = await tx.query(`SELECT 1 FROM "dfx_link" WHERE "wallet_account_id" = $1 AND "state" <> 'revoked'`, [
        walletAccountId,
      ]);
      if (link.length === 0) {
        return false;
      }
      await tx.query(
        `INSERT INTO "fiat_balance"
           ("wallet_account_id", "currency", "available", "reserved", "pending", "source_updated_at", "synced_at")
         SELECT $1, b."currency", b."available"::numeric, b."reserved"::numeric, b."pending"::numeric, $6, $7
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS b("currency", "available", "reserved", "pending")
         ON CONFLICT ("wallet_account_id", "currency") DO UPDATE SET
           "available" = EXCLUDED."available", "reserved" = EXCLUDED."reserved", "pending" = EXCLUDED."pending",
           "source_updated_at" = EXCLUDED."source_updated_at", "synced_at" = EXCLUDED."synced_at"`,
        [
          walletAccountId,
          [...FIAT_CURRENCIES],
          FIAT_CURRENCIES.map((currency) => formatCents(answer.balances[currency].available)),
          FIAT_CURRENCIES.map((currency) => formatCents(answer.balances[currency].reserved)),
          FIAT_CURRENCIES.map((currency) => formatCents(answer.balances[currency].pending)),
          answer.updated,
          at,
        ],
      );
      if (movements.length > 0) {
        await tx.query(
          `INSERT INTO "fiat_balance_movement" ("wallet_account_id", "id", "type", "currency", "amount",
             "available_delta", "reserved_delta", "order_id", "transaction_uid", "created", "synced_at")
           SELECT $1, m."id", m."type", m."currency", m."amount"::numeric, m."available_delta"::numeric,
             m."reserved_delta"::numeric, m."order_id", m."transaction_uid", m."created", $11
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
             $10::timestamptz[])
             AS m("id", "type", "currency", "amount", "available_delta", "reserved_delta", "order_id",
               "transaction_uid", "created")
           ON CONFLICT ("wallet_account_id", "id") DO UPDATE SET "type" = EXCLUDED."type",
             "currency" = EXCLUDED."currency", "amount" = EXCLUDED."amount",
             "available_delta" = EXCLUDED."available_delta", "reserved_delta" = EXCLUDED."reserved_delta",
             "order_id" = EXCLUDED."order_id", "transaction_uid" = EXCLUDED."transaction_uid",
             "created" = EXCLUDED."created", "synced_at" = EXCLUDED."synced_at"`,
          [
            walletAccountId,
            movements.map((movement) => movement.id),
            movements.map((movement) => movement.type),
            movements.map((movement) => movement.currency),
            movements.map((movement) => formatCents(movement.amount)),
            movements.map((movement) => formatCents(movement.availableDelta)),
            movements.map((movement) => formatCents(movement.reservedDelta)),
            movements.map((movement) => movement.orderId),
            movements.map((movement) => movement.transactionUid),
            movements.map((movement) => movement.created),
            at,
          ],
        );
      }
      await tx.query(
        `INSERT INTO "fiat_sync_state" ("wallet_account_id", "synced_at", "attempted_at", "error")
         VALUES ($1, $2, $2, NULL)
         ON CONFLICT ("wallet_account_id") DO UPDATE SET
           "synced_at" = EXCLUDED."synced_at", "attempted_at" = EXCLUDED."attempted_at", "error" = NULL`,
        [walletAccountId, at],
      );
      return true;
    });
  }

  /**
   * Records a failed sync of an account: the attempt and its short code; the last synced rows stay. Records nothing
   * when the link is gone, also when it is deleted while this is written.
   */
  async recordFailure(walletAccountId: string, code: string, at: Date): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO "fiat_sync_state" ("wallet_account_id", "synced_at", "attempted_at", "error")
         SELECT $1, NULL, $2, $3 WHERE EXISTS (SELECT 1 FROM "dfx_link" WHERE "wallet_account_id" = $1)
         ON CONFLICT ("wallet_account_id") DO UPDATE SET "attempted_at" = EXCLUDED."attempted_at",
           "error" = EXCLUDED."error"`,
        [walletAccountId, at, code],
      );
    } catch (error) {
      if (!isLinkGone(error)) {
        throw error;
      }
    }
  }
}
