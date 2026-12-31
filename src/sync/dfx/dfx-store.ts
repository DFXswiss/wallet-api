import type { Queryable } from '../database';
import type { TransactionalDb } from '../prices/price-writer';
import type { DfxRow } from './dfx-parser';

/** One link the link job works on: the sealed credential as stored, which every write compares against. */
export type DueLink = {
  walletAccountId: string;
  credential: Buffer;
  keyId: string;
  failures: number;
  /** When the user linked or unlinked last (`updated_at` of wallet-api's last write). */
  updatedAt: Date;
};

/** How a link ends without a credential. */
export type LinkEnd = 'revoked' | 'refused';

type LinkRow = { wallet_account_id: string; credential: Buffer; key_id: string; failures: number; updated_at: Date };

const toLink = (row: LinkRow): DueLink => ({
  walletAccountId: row.wallet_account_id,
  credential: row.credential,
  keyId: row.key_id,
  failures: Number(row.failures),
  updatedAt: row.updated_at,
});

/** The fiat balance rows of a link (migration FiatBalance1799100000000), deleted when the link ends. */
const FIAT_TABLES = ['fiat_balance_movement', 'fiat_balance', 'fiat_sync_state'] as const;

/**
 * Marks the account's history as due: a write that changes its DFX rows sets `due` of its `wallet_history_state` (and
 * creates the row when the account was never matched). A match whose snapshot was taken before this write cannot store
 * its result over the mark: its own write of that row fails with a serialization failure (history-store.ts). The fiat
 * balance store marks it the same way when it stores new or changed movements (dfx-fiat-store.ts).
 */
export const MARK_DUE = `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due")
  VALUES ($1, NULL, '', true) ON CONFLICT ("wallet_account_id") DO UPDATE SET "due" = true`;

/**
 * The sync service's side of `dfx_link` and `dfx_transaction`. Every write names the sealed credential it read, so a
 * relink of the user meanwhile (a new credential) is never overwritten, ended, or filled with the old account's rows.
 * A write that changes the DFX rows of an account marks its `wallet_history_state` as due, so the matching job takes it
 * up at once.
 */
export class DfxStore {
  /** `swap`: the feature `dfxSwap` is on (see {@link storesOrder}). */
  constructor(
    private readonly db: TransactionalDb,
    private readonly options: { swap?: boolean } = {},
  ) {}

  /**
   * Whether `dfx_transaction.order_uid` can be written, the column of the migration `1799512000000-DfxSwap`. While
   * `dfxSwap` is on it can, without a look: the feature needs its migration. While it is off the catalog says so (one
   * read of it): the sync service runs no migrations, so a new one can start before wallet-api has run this one, and
   * then it stores a history with the statement of the sync service before the feature. Once the column exists the
   * order is stored whatever the switch says.
   */
  private async storesOrder(tx: Queryable): Promise<boolean> {
    if (this.options.swap === true) {
      return true;
    }
    const rows = await tx.query(
      `SELECT 1 FROM pg_attribute
       WHERE "attrelid" = to_regclass('dfx_transaction') AND "attname" = 'order_uid' AND NOT "attisdropped"`,
    );
    return rows.length > 0;
  }

  private async due(state: 'active' | 'revoking', limit: number): Promise<DueLink[]> {
    const rows = await this.db.query<LinkRow>(
      `SELECT "wallet_account_id", "credential", "key_id", "failures", "updated_at" FROM "dfx_link"
       WHERE "state" = $1 AND "next_sync_at" <= now() ORDER BY "next_sync_at", "wallet_account_id" LIMIT $2`,
      [state, limit],
    );
    return rows.map(toLink);
  }

  /** Links the user unlinked, due for the revocation at the DFX API. */
  dueRevocations(limit: number): Promise<DueLink[]> {
    return this.due('revoking', limit);
  }

  /** Active links due for a sync. */
  dueLinks(limit: number): Promise<DueLink[]> {
    return this.due('active', limit);
  }

  /** Locks the link while it still holds the credential that was read; false when it changed meanwhile. */
  private async lock(tx: Queryable, link: DueLink, state: 'active' | 'revoking'): Promise<boolean> {
    const rows = await tx.query(
      `SELECT 1 FROM "dfx_link" WHERE "wallet_account_id" = $1 AND "state" = $2 AND "credential" = $3 FOR UPDATE`,
      [link.walletAccountId, state, link.credential],
    );
    return rows.length > 0;
  }

  /**
   * Deletes the credential and the account's DFX rows, among them the fiat balances synced with the credential
   * (`fiat_*`, src/sync/dfx/dfx-fiat-store.ts): `revoked` after an unlink, `refused` when the DFX API refused the
   * credential or it does not open. False when the link changed meanwhile.
   */
  end(link: DueLink, from: 'active' | 'revoking', end: LinkEnd, error: string | null): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lock(tx, link, from))) {
        return false;
      }
      await tx.query(
        `UPDATE "dfx_link" SET "state" = $2, "credential" = NULL, "key_id" = NULL, "updated_at" = now(),
           "last_sync_at" = NULL, "failures" = 0, "last_error" = $3
         WHERE "wallet_account_id" = $1`,
        [link.walletAccountId, end, error],
      );
      await tx.query(`DELETE FROM "dfx_transaction" WHERE "wallet_account_id" = $1`, [link.walletAccountId]);
      for (const table of FIAT_TABLES) {
        await tx.query(`DELETE FROM "${table}" WHERE "wallet_account_id" = $1`, [link.walletAccountId]);
      }
      await tx.query(MARK_DUE, [link.walletAccountId]);
      return true;
    });
  }

  /** Records a failed attempt and when to try again; nothing when the link changed meanwhile. */
  async defer(link: DueLink, from: 'active' | 'revoking', error: string, retryAt: Date): Promise<void> {
    await this.db.query(
      `UPDATE "dfx_link" SET "failures" = "failures" + 1, "last_error" = $4, "next_sync_at" = $5
       WHERE "wallet_account_id" = $1 AND "state" = $2 AND "credential" = $3`,
      [link.walletAccountId, from, link.credential, error, retryAt],
    );
  }

  /**
   * Replaces the account's DFX rows with the answer of the DFX API in one database transaction and sets the next sync.
   * False (nothing written) when the link changed meanwhile. The order of a transaction (`order_uid`) is stored where
   * its column exists ({@link storesOrder}).
   *
   * A row of the kind `swap` that is new, changed or gone also wakes the matching from this transaction: the triggers
   * of `dfx_transaction` (migration `1799512000000-DfxSwap`) send `NOTIFY history_match` with the write, so the entry of
   * the swap follows the commit and does not wait for the end of the link job's batch.
   */
  saveHistory(link: DueLink, rows: readonly DfxRow[], nextSyncAt: Date): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await this.lock(tx, link, 'active'))) {
        return false;
      }
      const [orderColumn, orderValue, orderUpdate] = (await this.storesOrder(tx))
        ? [', "order_uid"', ', r."orderUid"', ', "order_uid" = EXCLUDED."order_uid"']
        : ['', '', ''];
      await tx.query(`DELETE FROM "dfx_transaction" WHERE "wallet_account_id" = $1 AND NOT ("uid" = ANY($2::text[]))`, [
        link.walletAccountId,
        rows.map((row) => row.uid),
      ]);
      await tx.query(
        `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "reason", "input_amount",
           "input_asset", "input_network", "input_payment_method", "input_tx_id", "output_amount", "output_asset",
           "output_network", "output_payment_method", "output_tx_id", "output_date", "exchange_rate", "rate", "fees",
           "chargeback_amount", "chargeback_asset", "chargeback_tx_id", "chargeback_date", "created_at", "synced_at",
           "input_address", "output_address"${orderColumn})
         SELECT $1, r."uid", r."kind", r."state", r."reason", r."inputAmount", r."inputAsset", r."inputNetwork",
           r."inputPaymentMethod", r."inputTxId", r."outputAmount", r."outputAsset", r."outputNetwork",
           r."outputPaymentMethod", r."outputTxId", r."outputDate", r."exchangeRate", r."rate", r."fees",
           r."chargebackAmount", r."chargebackAsset", r."chargebackTxId", r."chargebackDate", r."createdAt", now(),
           r."inputAddress", r."outputAddress"${orderValue}
         FROM jsonb_to_recordset($2::jsonb) AS r("uid" text, "kind" text, "state" text, "reason" text,
           "inputAmount" numeric, "inputAsset" text, "inputNetwork" text, "inputPaymentMethod" text, "inputTxId" text,
           "outputAmount" numeric, "outputAsset" text, "outputNetwork" text, "outputPaymentMethod" text,
           "outputTxId" text, "outputDate" timestamptz, "exchangeRate" numeric, "rate" numeric, "fees" jsonb,
           "chargebackAmount" numeric, "chargebackAsset" text, "chargebackTxId" text, "chargebackDate" timestamptz,
           "createdAt" timestamptz, "inputAddress" text, "outputAddress" text, "orderUid" text)
         ON CONFLICT ("wallet_account_id", "uid") DO UPDATE SET "kind" = EXCLUDED."kind", "state" = EXCLUDED."state",
           "reason" = EXCLUDED."reason", "input_amount" = EXCLUDED."input_amount",
           "input_asset" = EXCLUDED."input_asset", "input_network" = EXCLUDED."input_network",
           "input_payment_method" = EXCLUDED."input_payment_method", "input_tx_id" = EXCLUDED."input_tx_id",
           "output_amount" = EXCLUDED."output_amount", "output_asset" = EXCLUDED."output_asset",
           "output_network" = EXCLUDED."output_network", "output_payment_method" = EXCLUDED."output_payment_method",
           "output_tx_id" = EXCLUDED."output_tx_id", "output_date" = EXCLUDED."output_date",
           "exchange_rate" = EXCLUDED."exchange_rate", "rate" = EXCLUDED."rate", "fees" = EXCLUDED."fees",
           "chargeback_amount" = EXCLUDED."chargeback_amount", "chargeback_asset" = EXCLUDED."chargeback_asset",
           "chargeback_tx_id" = EXCLUDED."chargeback_tx_id", "chargeback_date" = EXCLUDED."chargeback_date",
           "created_at" = EXCLUDED."created_at", "synced_at" = EXCLUDED."synced_at",
           "input_address" = EXCLUDED."input_address", "output_address" = EXCLUDED."output_address"${orderUpdate}`,
        [link.walletAccountId, JSON.stringify(rows)],
      );
      await tx.query(
        `UPDATE "dfx_link" SET "last_sync_at" = now(), "next_sync_at" = $2, "failures" = 0, "last_error" = NULL
         WHERE "wallet_account_id" = $1`,
        [link.walletAccountId, nextSyncAt],
      );
      await tx.query(MARK_DUE, [link.walletAccountId]);
      return true;
    });
  }
}
