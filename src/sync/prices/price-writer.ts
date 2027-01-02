import { PRICE_ASSET, PRICE_PERIODS, PriceCurrency, PricePeriod, isPrice } from '../../prices/price-periods';
import type { Queryable } from '../database';
import type { BudgetAnswer } from './history-budget';
import type { Quote, SeriesPoint } from './price-parsers';
import { MIGRATED, PriceSchemaState } from './price-schema';
import { PERIOD_STEP_SECONDS, headWrite } from './price-series';

/** Transaction-scoped lock under which the history requests are counted. */
export const PRICE_REQUEST_ADVISORY_LOCK = 481201040;

/** SQL of the times of the requests of the last minute in the row `d` of `price_request_day`, and of this one. */
const RECENT_REQUESTS = `ARRAY(
           SELECT r."time" FROM unnest(d."recent") AS r("time") WHERE r."time" > now() - interval '1 minute'
         ) || now()`;

/**
 * First key of the transaction-scoped lock of the series of one asset; the second key is `hashtext` of the key of the
 * asset in the price tables. Every transaction that adds points to a series holds it from before it looks at the series
 * until it commits: the current price (`saveQuotes`) and the fills of the history job and of a reload (`addPoints`). So
 * the look for a step without a point and the insert are one step for all of them, in every instance of the sync
 * service, and a step never gets two points from two writers.
 */
export const PRICE_SERIES_ADVISORY_LOCK = 481201080;

/**
 * SQL, a further column of a `SELECT`: takes the lock of the series of every asset of `$2`, `$1` being
 * `PRICE_SERIES_ADVISORY_LOCK`, in the order of the keys, so two transactions with several assets cannot wait for each
 * other. A statement of its own, before the statements that read: those then see what the holder before committed.
 */
const SERIES_LOCKS = `, (
         SELECT count(*) FILTER (WHERE pg_advisory_xact_lock($1::int, k."key") IS NOT NULL)
         FROM (SELECT DISTINCT hashtext(a."asset") AS "key" FROM unnest($2::text[]) AS a("asset") ORDER BY 1) AS k
       ) AS "locks"`;

/**
 * SQL, the price of a point that is written again for the same second, in the `DO UPDATE` of `price_point`: the order
 * of the current price decides, and no second one. The current price is ordered by the full time its answer is stored
 * for (`price_quote.source_time`), a point by whole seconds, so two answers of one second meet in one point. The point
 * takes the price that is written exactly when that price is the current one now, which the statement before decided
 * in this transaction: the later stored time has won there, in whatever order the two were written. So the newest
 * point of a series carries the price of the current quote.
 *
 * With `marked`, where the points say whether the simulator invented them, the mark goes with the price it describes,
 * as it does in `price_quote`: the current price is that of this write only when its mark is too, and the point then
 * takes both. So a real price that replaces a simulated one within a second, or the other way round, which only the
 * series of Bitcoin can hold, never keeps the mark of the price it replaced.
 */
const headPrice = (marked: boolean): string => {
  const isCurrent = `EXISTS (
             SELECT 1 FROM "price_quote" AS q
             WHERE q."asset" = EXCLUDED."asset" AND q."currency" = EXCLUDED."currency"
               AND q."price" = EXCLUDED."price" AND date_trunc('second', q."source_time") = EXCLUDED."time"${
                 marked ? ' AND q."simulated" = EXCLUDED."simulated"' : ''
               }
           )`;
  const price = `"price" = CASE WHEN ${isCurrent} THEN EXCLUDED."price" ELSE "price_point"."price" END`;
  return marked
    ? `${price},
           "simulated" = CASE WHEN ${isCurrent} THEN EXCLUDED."simulated" ELSE "price_point"."simulated" END`
    : price;
};

/** Anything that runs SQL and can open a transaction: the sync service's database. */
export type TransactionalDb = Queryable & { transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> };

type SeriesKey = { asset: string; currency: string; resolution: string; time: number };

/** The newest point of a series. */
type SeriesHead = { asset: string; currency: string; resolution: string; time: string | number; simulated: boolean };

/** One price the jobs keep: its key in the price tables, its coin at the source, and the base price of the simulator. */
export type PriceSource = { asset: string; marketId: string; simulatedUsd: number };

/**
 * The current prices of one asset, all with the same source time. `readAt` is when the answer that holds them was read
 * from the source, by the clock of the database: every job reads it once, at the moment the answer arrives
 * (`SourceRequests.answered`), and hands it on with every price of that answer, also with those that are stored later
 * or again. The writer takes it as it is. Without it the prices count as read at their write.
 *
 * `readAt` null says that nobody here knows when the answer was read: it came out of the cache of the price proxy, and
 * this service did not note the read that filled that cache (`SourceRequests.answered`). No time is made up for such
 * an answer, because every read of it would make up another one, and one price of the source would be stored for good
 * at as many times as it was read (`price_tick`, which the value of a receipt reads). Its prices are stored for the
 * time the source names: the one time that is the same at every read of the answer, by whichever job or instance and
 * after whatever restart. While that time is still ahead of the clock of the database the prices of the asset are not
 * stored at all; the first read after it has come stores them.
 *
 * The time such prices count as synced at is another column and names no price, so it may differ from read to read. It
 * is a time at which the source certainly still named them: `filledAfter`, a time the cache that answered was filled
 * after (`recorded` in source-requests.ts), or the newest time the source names in what is written with them, where
 * that is later; the source named all of them when it gave that answer. So a price that hits keep confirming stays
 * current, and one that no read confirms any more grows old. A stored sync time never moves back.
 */
export type AssetQuotes = {
  asset: string;
  quotes: readonly Quote[];
  sourceTime: Date;
  readAt?: Date | null;
  filledAfter?: Date;
};

/** Prices derived from stored ones (`contract-prices.ts`): nothing was read from a source for them. */
export type DerivedQuotes = Omit<AssetQuotes, 'readAt' | 'filledAfter'>;

/**
 * Writes `price_quote` and `price_point` (docs/sync-migration-plan.md, step 4) and `price_tick` (added after step 4)
 * of every asset, and counts the requests for histories and reloads in `price_request_day`. Only the sync service writes
 * these tables; the endpoints of wallet-api read them. An `asset` here is the key of the price tables,
 * `price_source.price_asset`.
 *
 * A series is kept, not fetched again: the current price extends every series (`saveQuotes`), and the source is asked
 * only for steps that have no point (`addPoints`). A point of a past step is never changed.
 *
 * Every point says whether the simulator invented it (`price_point.simulated`). A series of an asset other than Bitcoin
 * never holds both kinds: once an environment changes its source, the series of the former one is dropped, and the
 * history job fills it from the new one. The points of Bitcoin stay, as the routes of Bitcoin have always read them.
 */
export class PriceWriter {
  /**
   * `simulated`: the prices of this writer are invented (`PriceSimulator`); `price_quote` and `price_point` keep that
   * with the price. `schema` tells whether the migration of the asset prices has run (`PriceSchema`): until it has,
   * the prices of Bitcoin are written with the statements of the sync service before it, and no other price is.
   */
  constructor(
    private readonly db: TransactionalDb,
    private readonly simulated = false,
    private readonly schema: Pick<PriceSchemaState, 'prices'> = MIGRATED,
  ) {}

  /**
   * The prices to keep, each once, Bitcoin first, then by key: the market assets, and on the simulator also those whose
   * price a contract gives, with their key as the id of the coin.
   */
  async sources(): Promise<PriceSource[]> {
    const rows: { asset: string; market_id: string; simulated_usd: number }[] = await this.db.query(
      `SELECT DISTINCT ON ("price_asset" <> $1, "price_asset") "price_asset" AS "asset",
         coalesce("market_id", "price_asset") AS "market_id", "simulated_usd"
       FROM "price_source" WHERE "source" = 'market' OR ("source" = 'contract' AND $2)
       ORDER BY "price_asset" <> $1, "price_asset"`,
      [PRICE_ASSET, this.simulated],
    );
    return rows.map((row) => ({
      asset: row.asset,
      marketId: row.market_id,
      simulatedUsd: Number(row.simulated_usd),
    }));
  }

  /**
   * Counts one history request, or answers the limit it would break and counts nothing: `perDay` requests of the UTC
   * day, `perMinute` in any minute. Both are counted in the database, so a restart starts neither again, and one
   * request at a time, so two instances of the sync service share one budget.
   */
  async takeRequest(perDay: number, perMinute: number): Promise<BudgetAnswer> {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [PRICE_REQUEST_ADVISORY_LOCK]);
      const [used]: { day: number; minute: number }[] = await tx.query(
        `SELECT
           coalesce((SELECT "count" - "reloads" FROM "price_request_day"
             WHERE "day" = (now() AT TIME ZONE 'UTC')::date), 0) AS "day",
           (SELECT count(*)::int FROM "price_request_day" AS d CROSS JOIN unnest(d."recent") AS r("time")
            WHERE d."day" >= (now() AT TIME ZONE 'UTC')::date - 1 AND r."time" > now() - interval '1 minute') AS "minute"`,
      );
      if (used.day >= perDay) {
        return 'day';
      }
      if (used.minute >= perMinute) {
        return 'minute';
      }
      await tx.query(
        `INSERT INTO "price_request_day" AS d ("day", "count", "recent")
         VALUES ((now() AT TIME ZONE 'UTC')::date, 1, ARRAY[now()])
         ON CONFLICT ("day") DO UPDATE SET "count" = d."count" + 1, "recent" = ${RECENT_REQUESTS}`,
      );
      return 'granted';
    });
  }

  /**
   * Counts one request of a reload, or answers false and counts nothing once the reloads of the UTC day sent `perDay`.
   * The history requests keep their own limit of the day. In their limit of a minute this request counts as well, but it
   * does not wait for that one: a user waits for it.
   */
  async takeReloadRequest(perDay: number): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [PRICE_REQUEST_ADVISORY_LOCK]);
      const counted = await tx.query(
        `INSERT INTO "price_request_day" AS d ("day", "count", "recent", "reloads")
         VALUES ((now() AT TIME ZONE 'UTC')::date, 1, ARRAY[now()], 1)
         ON CONFLICT ("day") DO UPDATE SET "count" = d."count" + 1, "recent" = ${RECENT_REQUESTS},
           "reloads" = d."reloads" + 1
         WHERE d."reloads" < $1 RETURNING d."day"`,
        [perDay],
      );
      return counted.length > 0;
    });
  }

  /** The current prices of an asset as one text, which differs exactly when one of them does. */
  async quoteState(asset: string): Promise<string> {
    const [{ state }]: { state: string }[] = await this.db.query(
      `SELECT coalesce(string_agg("currency" || '=' || "price" || '/' || "simulated", ',' ORDER BY "currency"), '')
         AS "state" FROM "price_quote" WHERE "asset" = $1`,
      [asset],
    );
    return state;
  }

  /**
   * Stores the current prices of the assets, those of one asset with the same source time, all with the same sync time:
   * as the current price (`price_quote`, which takes only a newer source time and otherwise keeps its price and only
   * refreshes its sync time), for good as the price at their source time (`price_tick`; a source time already stored
   * stays as it is), and into the series of every period that has a point (`headWrite`), in one database transaction.
   * `price_tick` takes every price of Bitcoin, which the receipts read, and the first real price of each hour of the
   * other assets: it has no mark for a simulated one and nothing is ever deleted there. `simulated` always goes with the
   * price it describes: it changes only when the price does.
   *
   * Every answer has the time it was read at (`AssetQuotes.readAt`), and that time decides, not the time or the order
   * of the writes. A source time ahead of it is taken as it: a price is never stored for a time it was not yet known at,
   * and `price_quote`, which takes only a newer source time, is not held by a time in the future. So the time a price is
   * stored for is the same at every write of its answer, however late and however often it is written, and an answer
   * read earlier never counts as newer than a price whose time had come when it was read later. The read time is the
   * sync time of the rows: the newest read that had an answer for the price, which a later write of an earlier read
   * does not move. The read time is a time of the database's own clock, read once with the answer, and no write
   * compares it with its own clock again: a second cap by the clock of a later write would give the prices of one
   * answer different times, and a later one of them would count as newer than a real price stored in between. So the
   * clock of the sync service, ahead or behind, plays no part in the time a price is stored for.
   *
   * A price that is not a positive finite number refuses the whole write (`isPrice`).
   *
   * The write holds the lock of the series of each asset it stores (`PRICE_SERIES_ADVISORY_LOCK`).
   *
   * `derivedSync` is set for prices derived from a contract (`contract-prices.ts`): the sync time of what they are
   * derived from. Such a price has two sources and the time of the older one, so it may change at the same source time and
   * then replaces the stored one, also as the newest point. No history of it can be asked for: its series start with it.
   *
   * Before the migration of the asset prices has run (`schema`) only prices of Bitcoin are written, with the statements
   * of the sync service before it; any other price is refused.
   *
   * Answers the sync time of the rows it wrote, unless `derivedSync` is set: then the time of the write. Answers null
   * when it stored nothing: every answer of the write was one without a read time whose source time is still ahead of
   * the clock of the database. Such a write changed no row, so it is no sync, and whoever reports a sync (the state and
   * the lag of a job, the event of a write, the end of a reload) must not report one for it.
   */
  async saveQuotes(prices: readonly AssetQuotes[], derivedSync?: Date): Promise<Date | null> {
    return this.db.transaction((tx) => this.write(tx, prices, derivedSync));
  }

  /**
   * `saveQuotes` of derived prices in the transaction of `guard`, which runs first: when it answers false nothing is
   * stored, and the answer is false. For what must only be written while what it was derived from still stands.
   */
  async saveGuarded(
    prices: readonly DerivedQuotes[],
    derivedSync: Date,
    guard: (tx: Queryable) => Promise<boolean>,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await guard(tx))) {
        return false;
      }
      if (prices.length > 0) {
        await this.write(tx, prices, derivedSync);
      }
      return true;
    });
  }

  /** What `saveQuotes` does, in the transaction `tx`; null when nothing was stored. */
  private async write(tx: Queryable, prices: readonly AssetQuotes[], derivedSync?: Date): Promise<Date | null> {
    const derived = derivedSync !== undefined;
    // No half of an answer is stored: one value that is no price refuses all that is written with it.
    for (const { asset, quotes } of prices) {
      const bad = quotes.find(({ price }) => !isPrice(price));
      if (bad) {
        throw new Error(`the price of ${asset} in ${bad.currency} is not a positive finite number`);
      }
    }
    // Without the migration the table of the points has no mark for a simulated one, and no asset but Bitcoin is kept.
    const isMigrated = await this.schema.prices();
    if (!isMigrated && prices.some(({ asset }) => asset !== PRICE_ASSET)) {
      throw new Error('the migration of the asset prices has not run: only prices of Bitcoin are stored');
    }
    const isNewer = `EXCLUDED."source_time" ${derived ? '>=' : '>'} "price_quote"."source_time"`;
    // The clock, and the locks of the series this write extends, before anything is read (`SERIES_LOCKS`).
    const [clock]: { now: Date | string }[] = await tx.query(`SELECT now() AS "now"${SERIES_LOCKS}`, [
      PRICE_SERIES_ADVISORY_LOCK,
      [...new Set(prices.map(({ asset }) => asset))],
    ]);
    const now = new Date(clock.now).getTime();
    // An answer nobody here knows the read of has the time of the source alone, once that time has come: no time of
    // this write stands in for it, so every read of the answer stores the same.
    const isUnread = ({ readAt, sourceTime }: AssetQuotes) => readAt === null && sourceTime.getTime() <= now;
    // The one sync time of the prices of such answers in this write: a time the source certainly still named each of
    // them at, and the same for all of them, so what is told of this write is what is stored for every asset of it.
    const unread = prices.filter(isUnread);
    const named = Math.max(
      0,
      ...unread.map(({ sourceTime }) => sourceTime.getTime()),
      ...unread.map(({ filledAfter }) => filledAfter?.getTime() ?? 0),
    );
    const rows = prices.flatMap((price) => {
      const { asset, quotes, sourceTime, readAt } = price;
      if (readAt === null && !isUnread(price)) {
        return [];
      }
      // The read time is the one the answer got when it was read, and is not judged again by the clock of this write.
      const read = readAt === null ? named : (readAt?.getTime() ?? now);
      // The time the price is stored for follows from the answer and its read alone, whenever it is written.
      const stored = new Date(readAt === null ? sourceTime.getTime() : Math.min(sourceTime.getTime(), read));
      const synced = new Date(read);
      return quotes.map(({ currency, price: value }) => ({ asset, currency, price: value, stored, read: synced }));
    });
    if (rows.length === 0) {
      // Nothing is stored, so nothing was synced: no time of this write stands in for a sync that did not happen.
      return null;
    }
    const assets = rows.map((row) => row.asset);
    const currencies = rows.map((row) => row.currency);
    const current = [assets, currencies, rows.map((row) => row.price), rows.map((row) => row.stored)];
    // The sync time of each row: the older of the write and what the price is derived from, or the read of the answer.
    const synced = derived ? derivedSync : rows.map((row) => row.read);
    const syncedAt = derived ? 'least(now(), $6::timestamptz)' : 'q."read"';
    const reads = derived ? '' : ', $6::timestamptz[]';
    await tx.query(
      `INSERT INTO "price_quote" ("asset", "currency", "price", "source_time", "synced_at", "simulated")
       SELECT q."asset", q."currency", q."price", q."time", ${syncedAt}, $5
       FROM unnest($1::text[], $2::text[], $3::double precision[], $4::timestamptz[]${reads})
         AS q("asset", "currency", "price", "time"${derived ? '' : ', "read"'})
       ON CONFLICT ("asset", "currency") DO UPDATE SET
         "price" = CASE WHEN ${isNewer} THEN EXCLUDED."price" ELSE "price_quote"."price" END,
         "simulated" = CASE WHEN ${isNewer} THEN EXCLUDED."simulated" ELSE "price_quote"."simulated" END,
         "source_time" = greatest("price_quote"."source_time", EXCLUDED."source_time"),
         "synced_at" = ${derived ? 'EXCLUDED."synced_at"' : 'greatest("price_quote"."synced_at", EXCLUDED."synced_at")'}`,
      [...current, this.simulated, synced],
    );
    await tx.query(
      `INSERT INTO "price_tick" ("asset", "currency", "time", "price", "synced_at")
       SELECT q."asset", q."currency", q."time", q."price", now()
       FROM unnest($1::text[], $2::text[], $3::double precision[], $4::timestamptz[])
         AS q("asset", "currency", "price", "time")
       WHERE q."asset" = $5 OR (NOT $6::boolean AND NOT EXISTS (
         SELECT 1 FROM "price_tick" AS t
         WHERE t."asset" = q."asset" AND t."currency" = q."currency"
           AND t."time" >= date_bin('1 hour', q."time", 'epoch')
           AND t."time" < date_bin('1 hour', q."time", 'epoch') + interval '1 hour'
       ))
       ON CONFLICT ("asset", "currency", "time") DO NOTHING`,
      [...current, PRICE_ASSET, this.simulated],
    );
    // One lookup of the primary key per series, never a scan of the points.
    const mark = isMigrated ? 'h."simulated"' : `${this.simulated} AS "simulated"`;
    const heads: SeriesHead[] = await tx.query(
      `SELECT k."asset", k."currency", r."resolution", extract(epoch FROM p."time")::bigint AS "time", p."simulated"
       FROM unnest($1::text[], $2::text[]) AS k("asset", "currency")
       CROSS JOIN unnest($3::text[]) AS r("resolution")
       CROSS JOIN LATERAL (
         SELECT h."time", ${mark} FROM "price_point" AS h
         WHERE h."asset" = k."asset" AND h."currency" = k."currency" AND h."resolution" = r."resolution"
         ORDER BY h."time" DESC LIMIT 1
       ) AS p`,
      [assets, currencies, PRICE_PERIODS],
    );
    // The newest point tells the source of the whole series of an asset other than Bitcoin.
    const isOther = (head: SeriesHead) => head.asset !== PRICE_ASSET && head.simulated !== this.simulated;
    const others = heads.filter(isOther);
    if (others.length > 0) {
      await tx.query(
        `DELETE FROM "price_point" AS p
         USING unnest($1::text[], $2::text[], $3::text[]) AS s("asset", "currency", "resolution")
         WHERE p."asset" = s."asset" AND p."currency" = s."currency" AND p."resolution" = s."resolution"`,
        [others.map((head) => head.asset), others.map((head) => head.currency), others.map((head) => head.resolution)],
      );
    }
    const newest = new Map(
      heads
        .filter((head) => !isOther(head))
        .map((head) => [`${head.asset}/${head.currency}/${head.resolution}`, Number(head.time)]),
    );
    const removals: SeriesKey[] = [];
    const writes: (SeriesKey & { price: number; read: Date })[] = [];
    for (const { asset, currency, price, stored, read } of rows) {
      const time = Math.floor(stored.getTime() / 1000);
      for (const resolution of PRICE_PERIODS) {
        const write = headWrite(
          newest.get(`${asset}/${currency}/${resolution}`),
          time,
          PERIOD_STEP_SECONDS[resolution],
          derived,
        );
        if (!write) {
          continue;
        }
        if (write.remove !== null) {
          removals.push({ asset, currency, resolution, time: write.remove });
        }
        writes.push({ asset, currency, resolution, time, price, read });
      }
    }
    if (removals.length > 0) {
      await tx.query(
        `DELETE FROM "price_point" AS p
         USING unnest($1::text[], $2::text[], $3::text[], $4::bigint[])
           AS r("asset", "currency", "resolution", "time")
         WHERE p."asset" = r."asset" AND p."currency" = r."currency" AND p."resolution" = r."resolution"
           AND p."time" = to_timestamp(r."time")`,
        columns(removals),
      );
    }
    if (writes.length > 0) {
      // The mark of a simulated point is the parameter before the sync time, where the table has the column.
      const at = isMigrated ? 7 : 6;
      const pointSynced = derived ? `least(now(), $${at}::timestamptz)` : 'w."read"';
      // A point of a step keeps the newest read that wrote it, as the current price does.
      const kept = derived
        ? '"synced_at" = EXCLUDED."synced_at", "price" = EXCLUDED."price"'
        : `"synced_at" = greatest("price_point"."synced_at", EXCLUDED."synced_at"), ${headPrice(isMigrated)}`;
      await tx.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at"${
          isMigrated ? ', "simulated"' : ''
        })
         SELECT w."asset", w."currency", w."resolution", to_timestamp(w."time"), w."price", ${pointSynced}${
           isMigrated ? ', $6::boolean' : ''
         }
         FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::double precision[]${
           derived ? '' : `, $${at}::timestamptz[]`
         }) AS w("asset", "currency", "resolution", "time", "price"${derived ? '' : ', "read"'})
         ON CONFLICT ("asset", "currency", "resolution", "time") DO UPDATE SET ${kept}`,
        [
          ...columns(writes),
          writes.map((write) => write.price),
          ...(isMigrated ? [this.simulated] : []),
          derived ? derivedSync : writes.map((write) => write.read),
        ],
      );
    }
    return derived ? new Date(now) : new Date(Math.max(...rows.map((row) => row.read.getTime())));
  }

  /** The stored series of (asset, currency, period), oldest first. */
  async series(asset: string, currency: PriceCurrency, period: PricePeriod): Promise<SeriesPoint[]> {
    const rows: { time: string | number; price: number }[] = await this.db.query(
      `SELECT extract(epoch FROM "time")::bigint AS "time", "price" FROM "price_point"
       WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3 ORDER BY "time"`,
      [asset, currency, period],
    );
    return rows.map((row) => ({ time: Number(row.time), price: Number(row.price) }));
  }

  /**
   * Adds points of steps that have none: a point is skipped when its step of `step` seconds already holds a point, also
   * one that the current price or another fill wrote after the series was read. The look and the insert run under the
   * lock of the series of the asset (`PRICE_SERIES_ADVISORY_LOCK`), in one transaction: the lock is taken by a statement
   * of its own, so the insert sees what the writer before it committed, and two fills at once (the history job and a
   * reload, or two instances) never leave two points in one step. Of several points of one step in `points` the newest
   * is taken. A stored point stays. An added point counts as written at its own time, so a fill of a stale end makes the
   * series exactly as fresh as its newest point (`PriceStore.series` takes the freshness of the newest point).
   *
   * A point whose price is not a positive finite number refuses the whole fill (`isPrice`).
   */
  async addPoints(
    asset: string,
    currency: PriceCurrency,
    period: PricePeriod,
    points: readonly SeriesPoint[],
    step: number,
  ): Promise<void> {
    if (points.length === 0) {
      return;
    }
    if (points.some(({ price }) => !isPrice(price))) {
      throw new Error(`a point of ${asset} in ${currency} has a price that is not a positive finite number`);
    }
    // Before the migration of the asset prices the points have no mark, and only those of Bitcoin are kept.
    const isMigrated = await this.schema.prices();
    if (!isMigrated && asset !== PRICE_ASSET) {
      throw new Error('the migration of the asset prices has not run: only prices of Bitcoin are stored');
    }
    await this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))', [PRICE_SERIES_ADVISORY_LOCK, asset]);
      await tx.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at"${
          isMigrated ? ', "simulated"' : ''
        })
         SELECT $1, $2, $3, to_timestamp(s."time"), s."price", least(now(), to_timestamp(s."time"))${
           isMigrated ? ', $7::boolean' : ''
         }
         FROM (
           SELECT DISTINCT ON (floor(u."time" / $6::double precision)) u."time", u."price"
           FROM unnest($4::bigint[], $5::double precision[]) AS u("time", "price")
           ORDER BY floor(u."time" / $6::double precision), u."time" DESC
         ) AS s
         WHERE NOT EXISTS (
           SELECT 1 FROM "price_point" AS p
           WHERE p."asset" = $1 AND p."currency" = $2 AND p."resolution" = $3
             AND p."time" >= to_timestamp(floor(s."time" / $6::double precision) * $6::double precision)
             AND p."time" < to_timestamp((floor(s."time" / $6::double precision) + 1) * $6::double precision)
         )
         ON CONFLICT ("asset", "currency", "resolution", "time") DO NOTHING`,
        [
          asset,
          currency,
          period,
          points.map((point) => point.time),
          points.map((point) => point.price),
          step,
          ...(isMigrated ? [this.simulated] : []),
        ],
      );
    });
  }

  /**
   * Drops the points of the simulator from a series of a real source, and the other way round, so a series never mixes
   * the two after an environment changed its source. The points of Bitcoin stay.
   */
  async dropOtherSource(asset: string, currency: PriceCurrency, period: PricePeriod): Promise<void> {
    if (asset === PRICE_ASSET) {
      return;
    }
    await this.db.query(
      `DELETE FROM "price_point"
       WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3 AND "simulated" <> $4`,
      [asset, currency, period, this.simulated],
    );
  }

  /** Marks the points of Bitcoin that have no mark and that `isSimulated` tells as those of the simulator. */
  async markSimulated(isSimulated: (currency: PriceCurrency, time: number, price: number) => boolean): Promise<void> {
    const rows: { currency: PriceCurrency; resolution: string; time: string | number; price: number }[] =
      await this.db.query(
        `SELECT "currency", "resolution", extract(epoch FROM "time")::bigint AS "time", "price" FROM "price_point"
         WHERE "asset" = $1 AND NOT "simulated"`,
        [PRICE_ASSET],
      );
    const found = rows
      .filter((row) => isSimulated(row.currency, Number(row.time), Number(row.price)))
      .map((row) => ({ ...row, asset: PRICE_ASSET, time: Number(row.time) }));
    if (found.length === 0) {
      return;
    }
    await this.db.query(
      `UPDATE "price_point" AS p SET "simulated" = true
       FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[]) AS f("asset", "currency", "resolution", "time")
       WHERE p."asset" = f."asset" AND p."currency" = f."currency" AND p."resolution" = f."resolution"
         AND p."time" = to_timestamp(f."time")`,
      columns(found),
    );
  }

  /**
   * Drops the points at or before `from` (Unix seconds) except the newest of them when it is at most `within` seconds
   * older, so the period stays covered; a start lost in a stop shows up as a hole instead of an old point. The newest
   * point of the series always stays, so a series is never emptied: it stays stale until its holes are filled.
   */
  async prune(
    asset: string,
    currency: PriceCurrency,
    period: PricePeriod,
    from: number,
    within: number,
  ): Promise<void> {
    await this.db.query(
      `DELETE FROM "price_point" WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3
         AND "time" <= to_timestamp($4) AND "time" IS DISTINCT FROM (
           SELECT max("time") FROM "price_point"
           WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3
             AND "time" <= to_timestamp($4) AND "time" >= to_timestamp($4 - $5)
         )
         AND "time" < (SELECT max("time") FROM "price_point" WHERE "asset" = $1 AND "currency" = $2 AND "resolution" = $3)`,
      [asset, currency, period, from, within],
    );
  }
}

/** The key columns of `rows`, as the arrays of an `unnest`. */
function columns(rows: readonly SeriesKey[]): [string[], string[], string[], number[]] {
  return [
    rows.map((row) => row.asset),
    rows.map((row) => row.currency),
    rows.map((row) => row.resolution),
    rows.map((row) => row.time),
  ];
}
