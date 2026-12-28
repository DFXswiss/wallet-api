import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import { PRICE_ASSET, PriceCurrency, PricePeriod } from './price-periods';

export type PriceQuoteRow = {
  currency: string;
  price: number;
  sourceTime: Date;
  syncedAt: Date;
  /**
   * An invented price of the price simulator (docs/sync-service.md, "Price simulator"): it never decides or values an
   * amount of real bitcoin.
   */
  simulated: boolean;
};

export type PriceSeriesRows = {
  /** Oldest first, Unix seconds. */
  points: { time: number; price: number }[];
  /**
   * Write time of the newest point of the series: its `synced_at`, set by the current price when it writes the point,
   * and for a point filled from the source its own time. A fill of an older hole does not make a series fresh whose
   * newest point is old, and a filled end is never fresher than its price.
   */
  syncedAt: Date;
};

/**
 * Reads the prices that the sync service keeps in `price_quote` and `price_point` (docs/sync-migration-plan.md, step
 * 4). The endpoints only read these tables; the database role `wallet_api` may not write them. Built on the
 * DataSource, or on the query runner of a read snapshot (`readSnapshot`, used by `balance-history`).
 */
@Injectable()
export class PriceStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  async quotes(): Promise<PriceQuoteRow[]> {
    const rows: { currency: string; price: number; source_time: Date; synced_at: Date; simulated: boolean }[] =
      await this.dataSource.query(
        `SELECT "currency", "price", "source_time", "synced_at", "simulated" FROM "price_quote"
         WHERE "asset" = $1 ORDER BY "currency"`,
        [PRICE_ASSET],
      );
    return rows.map((row) => ({
      currency: row.currency,
      price: Number(row.price),
      sourceTime: new Date(row.source_time),
      syncedAt: new Date(row.synced_at),
      simulated: row.simulated,
    }));
  }

  /** The stored series of (currency, period), or null while the sync service has not written it. */
  async series(currency: PriceCurrency, period: PricePeriod): Promise<PriceSeriesRows | null> {
    const rows: { time: string | number; price: number; synced_at: Date }[] = await this.dataSource.query(
      `SELECT extract(epoch FROM "time")::bigint AS "time", "price", "synced_at" FROM "price_point"
       WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3 ORDER BY "time"`,
      [PRICE_ASSET, currency, period],
    );
    if (rows.length === 0) {
      return null;
    }
    return {
      points: rows.map((row) => ({ time: Number(row.time), price: Number(row.price) })),
      syncedAt: new Date(rows[rows.length - 1].synced_at),
    };
  }
}
