import { FIAT_CURRENCIES, FiatCurrency, formatCents } from '../../fiat/fiat-model';
import type { TransactionalDb } from '../prices/price-writer';
import type { FiatBalancesAnswer, FiatMovement } from './dfx-fiat-parsers';

/**
 * An active link whose fiat balances are due: the sealed credential as stored in `dfx_link` (src/dfx-history/
 * credential-seal.ts), which every write compares against, and the id of the key it is sealed to.
 */
export type DueFiatAccount = { walletAccountId: string; credential: Buffer; keyId: string };

const FOREIGN_KEY_VIOLATION = '23503';

/** The foreign keys from the `fiat_*` tables to `dfx_link` (migration FiatBalance1799100000000). */
const LINK_FOREIGN_KEYS: ReadonlySet<string> = new Set([
  'FK_fiat_sync_state_dfx_link',
  'FK_fiat_balance_dfx_link',
  'FK_fiat_balance_movement_dfx_link',
]);

/** True for the error of a row whose link row was deleted (with its wallet account) while it was written. */
export function isLinkGone(error: unknown): boolean {
  const failure = error as { code?: unknown; constraint?: unknown } | null;
  return (
    failure?.code === FOREIGN_KEY_VIOLATION &&
    typeof failure.constraint === 'string' &&
    LINK_FOREIGN_KEYS.has(failure.constraint)
  );
}

/**
 * The reads and writes of the fiat balance job: it reads `dfx_link` (written by wallet-api and the DFX link job), and
 * writes `fiat_sync_state`, `fiat_balance`, and `fiat_balance_movement`, which wallet-api only reads. Like the DFX link
 * job (src/sync/dfx/dfx-store.ts), every write names the sealed credential it read, so a link that ended or was linked
 * again meanwhile (a new credential, possibly of another DFX account) never receives the rows read with the old one.
 */
export class DfxFiatStore {
  constructor(private readonly db: TransactionalDb) {}

  /**
   * The active links that the job did not try within `intervalMs`, those never tried first, then the ones tried longest
   * ago; at most `limit`.
   */
  async dueAccounts(intervalMs: number, limit: number): Promise<DueFiatAccount[]> {
    const rows = await this.db.query<{ wallet_account_id: string; credential: Buffer; key_id: string }>(
      `SELECT l."wallet_account_id", l."credential", l."key_id" FROM "dfx_link" l
       LEFT JOIN "fiat_sync_state" s ON s."wallet_account_id" = l."wallet_account_id"
       WHERE l."state" = 'active'
         AND (s."attempted_at" IS NULL OR s."attempted_at" <= now() - make_interval(secs => $1::double precision))
       ORDER BY s."attempted_at" ASC NULLS FIRST, l."wallet_account_id"
       LIMIT $2`,
      [intervalMs / 1000, limit],
    );
    return rows.map((row) => ({
      walletAccountId: row.wallet_account_id,
      credential: row.credential,
      keyId: row.key_id,
    }));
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
   * is updated), and the sync time. It first locks the link while it is still `active` with the credential that was
   * read, as the DFX link job does; answers false and stores nothing when the link ended, was linked again, or was
   * deleted meanwhile. An end of the link waits for the lock and then deletes these rows with the credential.
   */
  save(
    account: DueFiatAccount,
    answer: FiatBalancesAnswer,
    movements: readonly FiatMovement[],
    at: Date,
  ): Promise<boolean> {
    const walletAccountId = account.walletAccountId;
    return this.db.transaction(async (tx) => {
      const link = await tx.query(
        `SELECT 1 FROM "dfx_link" WHERE "wallet_account_id" = $1 AND "state" = 'active' AND "credential" = $2
         FOR UPDATE`,
        [walletAccountId, account.credential],
      );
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
   * Records a failed sync of an account: the attempt and its short code; the last synced rows stay. Like `save`, it
   * first locks the link while it is still `active` with the credential that was read, so an end of the link either
   * waits and then deletes this row, or has ended it already and nothing is recorded. Records nothing when the link is
   * no longer `active` with that credential, also when its row is deleted while this is written.
   */
  async recordFailure(account: DueFiatAccount, code: string, at: Date): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const link = await tx.query(
          `SELECT 1 FROM "dfx_link" WHERE "wallet_account_id" = $1 AND "state" = 'active' AND "credential" = $2
           FOR UPDATE`,
          [account.walletAccountId, account.credential],
        );
        if (link.length === 0) {
          return;
        }
        await tx.query(
          `INSERT INTO "fiat_sync_state" ("wallet_account_id", "synced_at", "attempted_at", "error")
           VALUES ($1, NULL, $2, $3)
           ON CONFLICT ("wallet_account_id") DO UPDATE SET "attempted_at" = EXCLUDED."attempted_at",
             "error" = EXCLUDED."error"`,
          [account.walletAccountId, at, code],
        );
      });
    } catch (error) {
      if (!isLinkGone(error)) {
        throw error;
      }
    }
  }
}
