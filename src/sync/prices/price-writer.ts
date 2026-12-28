import { PRICE_ASSET, PRICE_PERIODS, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import type { Queryable } from '../database';
import type { Quote, SeriesPoint } from './price-parsers';
import { PERIOD_STEP_SECONDS, headWrite } from './price-series';

/** Anything that runs SQL and can open a transaction: the sync service's database. */
export type TransactionalDb = Queryable & { transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> };

type SeriesKey = { currency: string; resolution: string; time: number };

/**
 * Writes `price_quote` and `price_point` (docs/sync-migration-plan.md, step 4) and `price_tick` (added after step 4).
 * Only the sync service writes these tables; the endpoints of wallet-api read them.
 *
 * A series is kept, not fetched again: the current price extends every series (`saveQuotes`), and the source is asked
 * only for steps that have no point (`addPoints`). A point of a past step is never changed.
 */
export class PriceWriter {
  /** `simulated`: the prices of this writer are invented (`PriceSimulator`); `price_quote` keeps that with the price. */
  constructor(
    private readonly db: TransactionalDb,
    private readonly simulated = false,
  ) {}

  /**
   * Stores the current prices, all with the same source time and sync time: as the current price (`price_quote`, which
   * takes only a newer source time and otherwise keeps its price and only refreshes its sync time), for good as the
   * price at their source time (`price_tick`; a source time already stored stays as it is), and into the series of
   * every period that has a point (`headWrite`), in one database transaction. A source time ahead of the database's
   * clock is taken as its now, the sync time of the rows: a price is never stored for a time it was not yet known at,
   * and `price_quote`, which takes only a newer source time, is not held by a time in the future. `simulated` always
   * goes with the price it describes: it changes only when the price does.
   */
  async saveQuotes(quotes: readonly Quote[], sourceTime: Date): Promise<void> {
    const currencies = quotes.map((quote) => quote.currency);
    await this.db.transaction(async (tx) => {
      const [clock]: { now: Date | string }[] = await tx.query(`SELECT now() AS "now"`);
      const stored = new Date(Math.min(sourceTime.getTime(), new Date(clock.now).getTime()));
      const time = Math.floor(stored.getTime() / 1000);
      await tx.query(
        `INSERT INTO "price_quote" ("asset", "currency", "price", "source_time", "synced_at", "simulated")
         SELECT $1, q."currency", q."price", $4, now(), $5
         FROM unnest($2::text[], $3::double precision[]) AS q("currency", "price")
         ON CONFLICT ("asset", "currency") DO UPDATE SET
           "price" = CASE WHEN EXCLUDED."source_time" > "price_quote"."source_time" THEN EXCLUDED."price"
             ELSE "price_quote"."price" END,
           "simulated" = CASE WHEN EXCLUDED."source_time" > "price_quote"."source_time" THEN EXCLUDED."simulated"
             ELSE "price_quote"."simulated" END,
           "source_time" = greatest("price_quote"."source_time", EXCLUDED."source_time"),
           "synced_at" = EXCLUDED."synced_at"`,
        [PRICE_ASSET, currencies, quotes.map((quote) => quote.price), stored, this.simulated],
      );
      await tx.query(
        `INSERT INTO "price_tick" ("asset", "currency", "time", "price", "synced_at")
         SELECT $1, q."currency", $4, q."price", now()
         FROM unnest($2::text[], $3::double precision[]) AS q("currency", "price")
         ON CONFLICT ("asset", "currency", "time") DO NOTHING`,
        [PRICE_ASSET, currencies, quotes.map((quote) => quote.price), stored],
      );
      const rows: { currency: string; resolution: string; time: string | number }[] = await tx.query(
        `SELECT DISTINCT ON ("currency", "resolution") "currency", "resolution",
           extract(epoch FROM "time")::bigint AS "time"
         FROM "price_point" WHERE "asset" = $1 AND "currency" = ANY($2::text[])
         ORDER BY "currency", "resolution", "time" DESC`,
        [PRICE_ASSET, currencies],
      );
      const newest = new Map(rows.map((row) => [`${row.currency}/${row.resolution}`, Number(row.time)]));
      const removals: SeriesKey[] = [];
      const writes: (SeriesKey & { price: number })[] = [];
      for (const quote of quotes) {
        for (const period of PRICE_PERIODS) {
          const write = headWrite(newest.get(`${quote.currency}/${period}`), time, PERIOD_STEP_SECONDS[period]);
          if (!write) {
            continue;
          }
          if (write.remove !== null) {
            removals.push({ currency: quote.currency, resolution: period, time: write.remove });
          }
          writes.push({ currency: quote.currency, resolution: period, time, price: quote.price });
        }
      }
      if (removals.length > 0) {
        await tx.query(
          `DELETE FROM "price_point" AS p
           USING unnest($2::text[], $3::text[], $4::bigint[]) AS r("currency", "resolution", "time")
           WHERE p."asset" = $1 AND p."currency" = r."currency" AND p."resolution" = r."resolution"
             AND p."time" = to_timestamp(r."time")`,
          [PRICE_ASSET, ...columns(removals)],
        );
      }
      if (writes.length > 0) {
        await tx.query(
          `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
           SELECT $1, w."currency", w."resolution", to_timestamp(w."time"), w."price", now()
           FROM unnest($2::text[], $3::text[], $4::bigint[], $5::double precision[])
             AS w("currency", "resolution", "time", "price")
           ON CONFLICT ("asset", "currency", "resolution", "time") DO UPDATE SET "synced_at" = EXCLUDED."synced_at"`,
          [PRICE_ASSET, ...columns(writes), writes.map((write) => write.price)],
        );
      }
    });
  }

  /** The stored series of (currency, period), oldest first. */
  async series(currency: PriceCurrency, period: PricePeriod): Promise<SeriesPoint[]> {
    const rows: { time: string | number; price: number }[] = await this.db.query(
      `SELECT extract(epoch FROM "time")::bigint AS "time", "price" FROM "price_point"
       WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3 ORDER BY "time"`,
      [PRICE_ASSET, currency, period],
    );
    return rows.map((row) => ({ time: Number(row.time), price: Number(row.price) }));
  }

  /**
   * Adds points of steps that have none: a point is skipped when its step of `step` seconds already holds a committed
   * point, also one that the current price wrote after the series was read. A price written at the same moment can
   * still leave a second point in that step, which the chart shows as one more point. A stored point stays. An added
   * point counts as written at its own time, so a fill of a stale end makes the series exactly as fresh as its newest
   * point (`PriceStore.series` takes the freshness of the newest point).
   */
  async addPoints(
    currency: PriceCurrency,
    period: PricePeriod,
    points: readonly SeriesPoint[],
    step: number,
  ): Promise<void> {
    if (points.length === 0) {
      return;
    }
    await this.db.query(
      `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
       SELECT $1, $2, $3, to_timestamp(s."time"), s."price", least(now(), to_timestamp(s."time"))
       FROM unnest($4::bigint[], $5::double precision[]) AS s("time", "price")
       WHERE NOT EXISTS (
         SELECT 1 FROM "price_point" AS p
         WHERE p."asset" = $1 AND p."currency" = $2 AND p."resolution" = $3
           AND p."time" >= to_timestamp(floor(s."time" / $6::double precision) * $6::double precision)
           AND p."time" < to_timestamp((floor(s."time" / $6::double precision) + 1) * $6::double precision)
       )
       ON CONFLICT ("asset", "currency", "resolution", "time") DO NOTHING`,
      [PRICE_ASSET, currency, period, points.map((point) => point.time), points.map((point) => point.price), step],
    );
  }

  /**
   * Drops the points at or before `from` (Unix seconds) except the newest of them when it is at most `within` seconds
   * older, so the period stays covered; a start lost in a stop shows up as a hole instead of an old point. The newest
   * point of the series always stays, so a series is never emptied: it stays stale until its holes are filled.
   */
  async prune(currency: PriceCurrency, period: PricePeriod, from: number, within: number): Promise<void> {
    await this.db.query(
      `DELETE FROM "price_point" WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3
         AND "time" <= to_timestamp($4) AND "time" IS DISTINCT FROM (
           SELECT max("time") FROM "price_point"
           WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3
             AND "time" <= to_timestamp($4) AND "time" >= to_timestamp($4 - $5)
         )
         AND "time" < (SELECT max("time") FROM "price_point" WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3)`,
      [PRICE_ASSET, currency, period, from, within],
    );
  }
}

/** The key columns of `rows`, as the arrays of an `unnest`. */
function columns(rows: readonly SeriesKey[]): [string[], string[], number[]] {
  return [rows.map((row) => row.currency), rows.map((row) => row.resolution), rows.map((row) => row.time)];
}
