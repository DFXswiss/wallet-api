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

export type PortfolioHoldingRow = {
  assetId: string;
  source: string;
  state: PortfolioState;
  /** In the asset's smallest unit, as a decimal string; null while the holding syncs. */
  balance: string | null;
  testValue: boolean;
  value: number | null;
};

export type PortfolioPointRow = { time: number; value: number | null };

const nullableNumber = (value: unknown): number | null => (value === null ? null : Number(value));

/**
 * The reads of the portfolio routes. They read the `portfolio_*` tables that the sync service fills, the price tables
 * for the time of the prices, and the account's wallets (`walletsKeySql`); every read names the account of the
 * session. Nothing here reaches anything but the database of wallet-api, and nothing here computes a series: the points
 * are answered as stored. Built on the DataSource, or on the query runner of a read snapshot (`snapshot`).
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

  async holdings(walletAccountId: string, currency: PortfolioCurrency): Promise<PortfolioHoldingRow[]> {
    const rows = await this.db.query(
      `SELECT "asset_id", "source", "state", "balance"::text AS "balance", "test_value",
         "${valueColumn(currency)}" AS "value"
       FROM "portfolio_holding" WHERE "wallet_account_id" = $1 ORDER BY "asset_id", "source"`,
      [walletAccountId],
    );
    return rows.map((row: Record<string, unknown>) => ({
      assetId: row.asset_id as string,
      source: row.source as string,
      state: row.state as PortfolioState,
      balance: row.balance as string | null,
      testValue: row.test_value as boolean,
      value: nullableNumber(row.value),
    }));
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
