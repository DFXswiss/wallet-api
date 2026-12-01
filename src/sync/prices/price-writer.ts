import { PRICE_ASSET, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import type { Queryable } from '../database';
import type { Quote, SeriesPoint } from './price-parsers';

/** Anything that runs SQL and can open a transaction: the sync service's database. */
export type TransactionalDb = Queryable & { transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> };

/**
 * Writes `price_quote` and `price_point` (docs/sync-migration-plan.md, step 4). Only the sync service writes these
 * tables; the endpoints of wallet-api read them.
 */
export class PriceWriter {
  constructor(private readonly db: TransactionalDb) {}

  /** Stores the current prices, all with the same source time and sync time. */
  async saveQuotes(quotes: readonly Quote[], sourceTime: Date): Promise<void> {
    await this.db.query(
      `INSERT INTO "price_quote" ("asset", "currency", "price", "source_time", "synced_at")
       SELECT $1, q."currency", q."price", $4, now()
       FROM unnest($2::text[], $3::double precision[]) AS q("currency", "price")
       ON CONFLICT ("asset", "currency") DO UPDATE SET "price" = EXCLUDED."price",
         "source_time" = EXCLUDED."source_time", "synced_at" = EXCLUDED."synced_at"`,
      [PRICE_ASSET, quotes.map((quote) => quote.currency), quotes.map((quote) => quote.price), sourceTime],
    );
  }

  /** Replaces one series in one database transaction, so a reader sees the old or the new series, never a mix. */
  async replaceSeries(currency: PriceCurrency, period: PricePeriod, points: readonly SeriesPoint[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(`DELETE FROM "price_point" WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3`, [
        PRICE_ASSET,
        currency,
        period,
      ]);
      await tx.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
         SELECT $1, $2, $3, to_timestamp(s."time"), s."price", now()
         FROM unnest($4::double precision[], $5::double precision[]) AS s("time", "price")`,
        [PRICE_ASSET, currency, period, points.map((point) => point.time), points.map((point) => point.price)],
      );
    });
  }
}
