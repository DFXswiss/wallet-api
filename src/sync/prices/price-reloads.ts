import { PRICE_RELOAD_KEY } from '../../prices/price-reload-key';
import type { SyncDatabase } from '../database';
import type { SyncLogger } from '../logger';
import { SOURCE_CACHE_MS, SOURCE_REQUEST_MS } from './source-requests';

/**
 * How long a reload waits for an answer of the source that is a comparison for it, counted from its request. The quote
 * job asks every 30 s, and the cache of the price proxy lives `SOURCE_CACHE_MS`: an answer that cannot come from a cache
 * filled before the request is read within a cache lifetime and one interval. Three cache lifetimes leave room for a
 * failed run and a request that was under way. A reload that is older ends as failed.
 */
export const RELOAD_BOUND_MS = 3 * SOURCE_CACHE_MS;

/** How a reload ended whose comparison happened: the stored current market prices differ after it, or they do not. */
export type PriceReloadResult = 'changed' | 'unchanged';

/**
 * Why a reload ended without a comparison. `source_failed`: the source gave no answer after the request. `limit`: it
 * did, but none that is known to be read from the source after the request, within `RELOAD_BOUND_MS`.
 */
export type PriceReloadFailure = 'source_failed' | 'limit';

/** A pending reload: its name (`PRICE_RELOAD_KEY`) and the time of its request, in ms of the database clock. */
export type PendingPriceReload = { key: string; requestedAt: number };

/** What a run that found reloads reads before it asks the source; every time is of the database, in ms. */
export type ReloadSight = {
  now: number;
  /** When the newest answer of the URL of the current prices was read, by any job or instance; null without one. */
  answeredAt: number | null;
  /** When a request to that URL began that is not known to have ended; null without one. */
  askedAt: number | null;
  /** The stored current market prices, as one value that differs when one of them does. */
  prices: string;
};

/** The reloads the answer of one run ends once its prices are stored, and the stored prices before it. */
export type ReloadRun = { reloads: readonly string[]; prices: string };

export const NO_RELOADS: ReloadRun = Object.freeze({ reloads: Object.freeze([] as string[]), prices: '' });

const MS = (column: string) => `(extract(epoch FROM ${column}) * 1000)::float8`;

/**
 * The current market prices as one value: the price and the source time of every asset the source is asked for, per
 * currency. Prices derived from a contract are not among them; they follow the stored contract state.
 */
const PRICES = `SELECT coalesce(md5(string_agg(q."asset" || '/' || q."currency" || '/' || q."price"::text || '/' ||
      extract(epoch FROM q."source_time")::text, ',' ORDER BY q."asset", q."currency")), '')
    FROM "price_quote" AS q
    WHERE q."asset" IN (SELECT s."price_asset" FROM "price_source" AS s WHERE s."source" = 'market')`;

/** The requests in `asset_price_reload` (migration `1799561700000-AssetPriceReload`), as the sync service sees them. */
export class PriceReloadSyncStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query'>) {}

  /**
   * The reloads nobody ended yet, by the time of their request. Every run of the quote job asks this, and nothing else
   * while there is none.
   */
  async pending(): Promise<PendingPriceReload[]> {
    const rows = await this.db.query<{ key: string; requestedAt: number | string }>(
      `SELECT ${PRICE_RELOAD_KEY} AS "key", ${MS('"requested_at"')} AS "requestedAt"
       FROM "asset_price_reload" WHERE "done_at" IS NULL ORDER BY "requested_at"`,
    );
    return rows.map(({ key, requestedAt }) => ({ key, requestedAt: Number(requestedAt) }));
  }

  /**
   * The record of the requests to the URL named `request` (`requestKey`; null where the source has no cache), the
   * stored prices and the clock, in one statement: all of one moment, after the reloads were read and before the
   * source is asked.
   */
  async sight(request: string | null): Promise<ReloadSight> {
    const [row] = await this.db.query<{
      now: number | string;
      answeredAt: number | string | null;
      askedAt: number | string | null;
      prices: string;
    }>(
      `SELECT ${MS('clock_timestamp()')} AS "now",
         (SELECT ${MS('"answered_at"')} FROM "price_source_request" WHERE "request" = $1) AS "answeredAt",
         (SELECT ${MS('"asked_at"')} FROM "price_source_request" WHERE "request" = $1) AS "askedAt",
         (${PRICES}) AS "prices"`,
      [request],
    );
    const time = (value: number | string | null) => (value === null ? null : Number(value));
    return {
      now: Number(row.now),
      answeredAt: time(row.answeredAt),
      askedAt: time(row.askedAt),
      prices: row.prices,
    };
  }

  /** The stored current market prices now, as `sight` answers them. */
  async prices(): Promise<string> {
    const [row] = await this.db.query<{ prices: string }>(`SELECT (${PRICES}) AS "prices"`);
    return row.prices;
  }

  /**
   * Ends these reloads with `result`, unless the account asked again meanwhile; the trigger of the table tells the
   * accounts that asked. `reason` is set exactly for `failed`. Answers the name of each reload it ended.
   */
  async end(
    keys: readonly string[],
    result: PriceReloadResult | 'failed',
    reason: PriceReloadFailure | null,
  ): Promise<string[]> {
    const rows = await this.db.query<{ key: string }>(
      `UPDATE "asset_price_reload" SET "done_at" = clock_timestamp(), "result" = $2, "reason" = $3
       WHERE "done_at" IS NULL AND ${PRICE_RELOAD_KEY} = ANY($1::text[])
       RETURNING ${PRICE_RELOAD_KEY} AS "key"`,
      [keys, result, reason],
    );
    return rows.map(({ key }) => key);
  }
}

/**
 * The reloads of the current prices between the request of an account and the quote job (docs/asset-prices.md, "Reload
 * of the current prices"). They are no reload of one asset, which `price-reload.ts` compares.
 *
 * A reload sends no request of its own. It is ended by the next answer the quote job reads that is a comparison for it:
 * an answer of a request that was sent after the reload was asked for and that cannot come from a cache of the price
 * proxy filled before it. The proxy answers a URL from its cache for `SOURCE_CACHE_MS` and does not say so. So the run
 * that first finds a reload pending reads when the newest answer of the URL was read (`price_source_request`): a cache
 * that was filled before the reload was asked for is gone `SOURCE_CACHE_MS` after that time, and every request sent from
 * then on is answered by the source or from a cache filled after the reload was asked for. That time is kept per reload
 * and never moves. A request to the URL that was under way when the reload was first found counts as answered at the
 * latest it can be (`SOURCE_REQUEST_MS`).
 *
 * A reload that is older than `RELOAD_BOUND_MS` without such an answer ends as failed.
 */
export class PriceReloads {
  /** Per pending reload: from when on (database clock, ms) a request to the source is a comparison for it. */
  private readonly freshFrom = new Map<string, number>();

  constructor(
    private readonly store: Pick<PriceReloadSyncStore, 'pending' | 'sight' | 'prices' | 'end'>,
    private readonly log: Pick<SyncLogger, 'warn'>,
    private readonly job: string,
  ) {}

  /**
   * Before the source is asked: the reloads the answer of this run ends, and the stored prices to compare with. Ends
   * the reloads that waited longer than `RELOAD_BOUND_MS` as failed. `request` names the URL that is asked
   * (`requestKey`), null where the source answers without a cache: then every answer is a comparison.
   */
  async open(request: string | null): Promise<ReloadRun> {
    const pending = await this.store.pending();
    const isPending = new Set(pending.map(({ key }) => key));
    // What is over, or what a later request of the account replaced, is forgotten.
    [...this.freshFrom.keys()].filter((key) => !isPending.has(key)).forEach((key) => this.freshFrom.delete(key));
    if (pending.length === 0) {
      // The usual run: nobody asked, and nothing more is read.
      return NO_RELOADS;
    }
    // Read after the reloads: the clock is not before any of their requests.
    const { now, answeredAt, askedAt, prices } = await this.store.sight(request);
    const underWay = askedAt !== null && askedAt > now - SOURCE_REQUEST_MS ? askedAt + SOURCE_REQUEST_MS : -Infinity;
    const cacheGone = Math.max(answeredAt ?? -Infinity, underWay) + SOURCE_CACHE_MS;
    const reloads: string[] = [];
    const late: Record<PriceReloadFailure, string[]> = { source_failed: [], limit: [] };
    for (const { key, requestedAt } of pending) {
      const from = this.freshFrom.get(key) ?? cacheGone;
      this.freshFrom.set(key, from);
      if (now - requestedAt > RELOAD_BOUND_MS) {
        // The source answered since, but with nothing that is known to be newer than the request: its pause.
        late[answeredAt !== null && answeredAt > requestedAt ? 'limit' : 'source_failed'].push(key);
      } else if (now >= from) {
        reloads.push(key);
      }
    }
    await this.fail(late.source_failed, 'source_failed');
    await this.fail(late.limit, 'limit');
    return { reloads, prices };
  }

  /**
   * The prices of the answer of `run` are stored: ends its reloads, as changed when the stored prices differ from those
   * before the source was asked. It never fails: a reload that could not be ended stays pending for the next run.
   */
  async complete({ reloads, prices }: ReloadRun): Promise<void> {
    if (reloads.length === 0) {
      return;
    }
    await this.ending(async () => {
      const result = (await this.store.prices()) === prices ? 'unchanged' : 'changed';
      return this.store.end(reloads, result, null);
    });
  }

  private async fail(keys: readonly string[], reason: PriceReloadFailure): Promise<void> {
    if (keys.length > 0) {
      this.log.warn('price reloads ended without a comparison', { job: this.job, reloads: keys.length, reason });
      await this.ending(() => this.store.end(keys, 'failed', reason));
    }
  }

  private async ending(end: () => Promise<string[]>): Promise<void> {
    try {
      (await end()).forEach((key) => this.freshFrom.delete(key));
    } catch (error) {
      this.log.warn('price reloads not ended', {
        job: this.job,
        error: error instanceof Error ? error.message : error,
      });
    }
  }
}
