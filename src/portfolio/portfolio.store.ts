import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable, readSnapshot } from '../database/read-snapshot';
import { PRICE_ASSET } from '../prices/price-periods';
import { PortfolioCurrency, PortfolioPeriod, PortfolioState, valueColumn, walletsKeySql } from './portfolio-model';

export type PortfolioAccountRow = {
  walletsKey: string;
  /** When the sync service last looked at the account (also during a re-sync, which computes nothing). */
  checkedAt: Date;
  /**
   * Up to when the stored values and points are known current: when the sync service computed them, or, when a chain
   * tip was behind then, when the sync service last confirmed that tip.
   */
  syncedAt: Date;
  total: number | null;
};

/** The asset a holding is a form of, as the registry states it (`wallet_asset_identity`). */
export type HoldingAsset = {
  /** Its key; for a test value the test asset, also where the registry entry of the holding names the real one. */
  id: string;
  symbol: string;
  name: string;
  /** The most decimals the asset has on any of its networks. */
  decimals: number;
  sortOrder: number;
  /** The place of the holding's own network among those of the asset. */
  networkSortOrder: number;
};

export type PortfolioHoldingRow = {
  assetId: string;
  source: string;
  state: PortfolioState;
  /** In the asset's smallest unit, as a decimal string; null while the holding syncs. */
  balance: string | null;
  /** The decimals of `balance`. */
  decimals: number;
  testValue: boolean;
  value: number | null;
  /** Null for a holding the registry states no asset for: the fiat balances. */
  asset: HoldingAsset | null;
};

export type PortfolioPointRow = { time: number; value: number | null };

const nullableNumber = (value: unknown): number | null => (value === null ? null : Number(value));

/**
 * The reads of the portfolio routes. They read the `portfolio_*` tables that the sync service fills, the asset registry
 * for the asset of each holding, the price tables for the time of the prices, and the account's wallets
 * (`walletsKeySql`); every read of account data names the account of the session. Nothing here reaches anything but the
 * database of wallet-api, and nothing here computes a series: the points are answered as stored. Built on the
 * DataSource, or on the query runner of a read snapshot (`snapshot`).
 */
@Injectable()
export class PortfolioStore {
  constructor(@Inject(DataSource) private readonly db: Queryable) {}

  /** Runs `read` on one read-only snapshot of the database, with a store on that snapshot. */
  snapshot<T>(read: (store: PortfolioStore) => Promise<T>): Promise<T> {
    return readSnapshot(this.db as DataSource, (db) => read(new PortfolioStore(db)));
  }

  /**
   * The md5 of the account's wallets as they are now; `EMPTY_WALLETS_KEY` without a wallet. With `fiat` (the fiat
   * balances are part of the portfolio) the account's `active` DFX link is one of them, as the sync service counts it.
   */
  async walletsKey(walletAccountId: string, fiat: boolean, spark: boolean): Promise<string> {
    const [row] = await this.db.query(walletsKeySql(fiat, spark), [walletAccountId]);
    return row.key;
  }

  async account(walletAccountId: string, currency: PortfolioCurrency): Promise<PortfolioAccountRow | undefined> {
    const [row] = await this.db.query(
      `SELECT "wallets_key", "checked_at", "synced_at", "total_${currency}" AS "total" FROM "portfolio_account"
       WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    return row
      ? {
          walletsKey: row.wallets_key,
          checkedAt: new Date(row.checked_at),
          syncedAt: new Date(row.synced_at),
          total: nullableNumber(row.total),
        }
      : undefined;
  }

  /**
   * The stored holdings of the account, each with the asset the registry states for it. A test value never gets the
   * asset of real money: where a network of a real asset runs on a test backend (Spark outside mainnet), its holding is
   * a form of the test asset `test:<key>`, or of none when the registry has no such asset.
   */
  async holdings(walletAccountId: string, currency: PortfolioCurrency): Promise<PortfolioHoldingRow[]> {
    const rows = await this.db.query(
      `SELECT h."asset_id", h."source", h."state", h."balance"::text AS "balance", h."decimals", h."test_value",
         h."${valueColumn(currency)}" AS "value", i."id" AS "asset", i."symbol", i."name", i."sort_order",
         a."sort_order" AS "network_sort_order",
         (SELECT max(f."decimals") FROM "wallet_asset" f WHERE f."asset" = i."id") AS "asset_decimals"
       FROM "portfolio_holding" h
       LEFT JOIN "wallet_asset" a ON a."id" = h."asset_id"
       LEFT JOIN "wallet_asset_identity" i ON i."testnet" = h."test_value"
         AND i."id" = CASE WHEN h."test_value" AND a."asset" NOT LIKE 'test:%' THEN 'test:' || a."asset" ELSE a."asset" END
       WHERE h."wallet_account_id" = $1 ORDER BY h."asset_id", h."source"`,
      [walletAccountId],
    );
    return rows.map((row: Record<string, unknown>) => ({
      assetId: row.asset_id as string,
      source: row.source as string,
      state: row.state as PortfolioState,
      balance: row.balance as string | null,
      decimals: Number(row.decimals),
      testValue: row.test_value as boolean,
      value: nullableNumber(row.value),
      asset:
        row.asset === null
          ? null
          : {
              id: row.asset as string,
              symbol: row.symbol as string,
              name: row.name as string,
              decimals: Number(row.asset_decimals),
              sortOrder: Number(row.sort_order),
              networkSortOrder: Number(row.network_sort_order),
            },
    }));
  }

  /**
   * The entries of an asset in the registry, one per network; none for a key that is no asset of the registry or has no
   * entry.
   */
  async entries(asset: string): Promise<{ assetId: string; decimals: number }[]> {
    const rows = await this.db.query(`SELECT "id", "decimals" FROM "wallet_asset" WHERE "asset" = $1`, [asset]);
    return rows.map((row: { id: string; decimals: number }) => ({ assetId: row.id, decimals: Number(row.decimals) }));
  }

  /** The stored total of the account over the period, oldest first. */
  async totalPoints(
    walletAccountId: string,
    currency: PortfolioCurrency,
    period: PortfolioPeriod,
  ): Promise<PortfolioPointRow[]> {
    const rows = await this.db.query(
      `SELECT extract(epoch FROM "time")::bigint AS "time", "${valueColumn(currency)}" AS "value"
       FROM "portfolio_total_point" WHERE "wallet_account_id" = $1 AND "resolution" = $2 ORDER BY "time"`,
      [walletAccountId, period],
    );
    return rows.map((row: Record<string, unknown>) => ({ time: Number(row.time), value: nullableNumber(row.value) }));
  }

  /** When the sync service wrote the current price of the currency, or undefined before it did. */
  async quoteSyncedAt(currency: PortfolioCurrency): Promise<Date | undefined> {
    const [row] = await this.db.query(`SELECT "synced_at" FROM "price_quote" WHERE "asset" = $1 AND "currency" = $2`, [
      PRICE_ASSET,
      currency,
    ]);
    return row ? new Date(row.synced_at) : undefined;
  }

  /**
   * When the sync service wrote the price series of the currency and period, or undefined before it did: the
   * `synced_at` of its newest point, as `price-history` reads it. The series is kept and its older points keep the
   * write time of their own step, so the oldest row says nothing about whether the series is current.
   */
  async seriesSyncedAt(currency: PortfolioCurrency, period: PortfolioPeriod): Promise<Date | undefined> {
    const [row] = await this.db.query(
      `SELECT "synced_at" FROM "price_point"
       WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3 ORDER BY "time" DESC LIMIT 1`,
      [PRICE_ASSET, currency, period],
    );
    return row ? new Date(row.synced_at) : undefined;
  }
}
