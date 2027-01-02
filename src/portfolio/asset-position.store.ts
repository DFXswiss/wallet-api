import type { Queryable } from '../database/read-snapshot';

/** What is stored of one registry entry of an EVM network for the address of an account. */
export type EvmPositionRow = {
  /** The registry entry, `<network id>:<symbol>`. */
  assetId: string;
  decimals: number;
  /** The place of the entry among those of its asset (`wallet_asset.sort_order`). */
  sortOrder: number;
  /**
   * The stored balance in the smallest unit, a decimal string; `0` for an address that was read and has no row of the
   * asset (a token without a balance has none). Null before the first sync of the address on the network has ended.
   */
  amount: string | null;
  /** When the address was last read on the network, in milliseconds; null before its first sync has ended. */
  syncedMs: number | null;
  /** When the provider last confirmed the newest block of the network, in milliseconds; null without a stored head. */
  headMs: number | null;
  /**
   * The balances of the address are not those of its last read: a token could not be read (`incomplete_reads`), or a
   * reorg set the address back below the block of a balance, which is then that of a block that is gone.
   */
  unread: boolean;
};

/** SQL of a time as whole milliseconds since 1970; null stays null. */
const MS = (column: string) => `floor(extract(epoch FROM ${column}) * 1000)::bigint`;

type Row = {
  asset_id: string;
  decimals: number;
  sort_order: number;
  amount: string | null;
  synced_ms: string | null;
  head_ms: string | null;
  unread: boolean;
};

const ms = (value: string | null): number | null => (value === null ? null : Number(value));

/**
 * The read of the position that the portfolio rows do not hold: the balances of the EVM networks, which the sync
 * service stores per address (`evm_balance`, docs/evm-foundation.md, section 8). It names the account of the session,
 * reads nothing but the database of wallet-api and runs on the snapshot of the position.
 */
export class AssetPositionStore {
  constructor(private readonly db: Queryable) {}

  /**
   * The stored state of the registry entries `assetIds` for the one EVM address of the account, in the order of the
   * registry: one row per entry, and none for an account without an EVM address. One statement, so every balance
   * belongs to the state of the address beside it. Every table is read by its primary key; the marks of the address
   * are those `EvmReadStore` judges `complete` with, without the ones that speak of the history alone.
   */
  async evmBalances(walletAccountId: string, assetIds: readonly string[]): Promise<EvmPositionRow[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const rows: Row[] = await this.db.query(
      `SELECT w."id" AS "asset_id", w."decimals", w."sort_order",
         CASE WHEN e."synced_at" IS NOT NULL THEN coalesce(b."amount", 0)::text END AS "amount",
         ${MS('e."synced_at"')} AS "synced_ms", ${MS('h."synced_at"')} AS "head_ms",
         coalesce(e."incomplete_reads" > 0 OR EXISTS (
           SELECT 1 FROM "evm_balance" o
           WHERE o."network_id" = w."network_id" AND o."address" = a."address" AND o."height" > e."synced_height"
         ), false) AS "unread"
       FROM "wallet_asset" w
       JOIN "evm_account_address" a ON a."wallet_account_id" = $1
       LEFT JOIN "evm_address" e ON e."network_id" = w."network_id" AND e."address" = a."address"
       LEFT JOIN "evm_balance" b
         ON b."network_id" = w."network_id" AND b."address" = a."address" AND b."asset_id" = w."id"
       LEFT JOIN "evm_chain_head" h ON h."network_id" = w."network_id"
       WHERE w."id" = ANY($2::text[])
       ORDER BY w."sort_order", w."id"`,
      [walletAccountId, assetIds],
    );
    return rows.map((row) => ({
      assetId: row.asset_id,
      decimals: Number(row.decimals),
      sortOrder: Number(row.sort_order),
      amount: row.amount,
      syncedMs: ms(row.synced_ms),
      headMs: ms(row.head_ms),
      unread: row.unread,
    }));
  }
}
