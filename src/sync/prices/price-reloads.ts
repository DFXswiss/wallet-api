import { PRICE_RELOAD_KEY } from '../../prices/price-reload-key';
import type { SyncDatabase } from '../database';
import type { SyncLogger } from '../logger';
import { ReadStatus, SOURCE_CACHE_MS } from './source-requests';

/**
 * How long a reload waits for an answer of the source that is a comparison for it, counted from its request. The quote
 * job asks every 30 s, and the cache of the price proxy lives `SOURCE_CACHE_MS`: the source answers a request of the job
 * itself within a cache lifetime and one interval. Three cache lifetimes leave room for a failed run and for a cache
 * that another user of the proxy filled. A reload that is older ends as failed with the next answer that is no
 * comparison for it.
 */
export const RELOAD_BOUND_MS = 3 * SOURCE_CACHE_MS;

/** How a reload ended whose comparison happened: the stored current market prices differ after it, or they do not. */
export type PriceReloadResult = 'changed' | 'unchanged';

/**
 * Why a reload ended without a comparison, said by the run that ended it. `source_failed`: the source gave that run no
 * answer it could store. `limit`: the run was answered from the cache of the price proxy, with what the source had said
 * to an earlier request. Both only for a reload that waited longer than `RELOAD_BOUND_MS`.
 */
export type PriceReloadFailure = 'source_failed' | 'limit';

/** A pending reload: its name (`PRICE_RELOAD_KEY`) and the time of its request, in ms of the database clock. */
export type PendingPriceReload = { key: string; requestedAt: number };

/** What a run that found reloads reads before it asks the source; the time is of the database, in ms. */
export type ReloadSight = {
  now: number;
  /** The stored current market prices, as one value that differs when one of them does. */
  prices: string;
};

/**
 * The reloads a run found pending before it asked the source, all by name: `late` are those among them that have waited
 * longer than `RELOAD_BOUND_MS`. `prices` are the stored prices then.
 */
export type OpenReloads = { reloads: readonly string[]; late: readonly string[]; prices: string };

export const NONE_OPEN: OpenReloads = Object.freeze({
  reloads: Object.freeze([] as string[]),
  late: Object.freeze([] as string[]),
  prices: '',
});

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
   * The stored prices and the clock, in one statement: both of one moment, after the reloads were read and before the
   * source is asked.
   */
  async sight(): Promise<ReloadSight> {
    const [row] = await this.db.query<{ now: number | string; prices: string }>(
      `SELECT ${MS('clock_timestamp()')} AS "now", (${PRICES}) AS "prices"`,
    );
    return { now: Number(row.now), prices: row.prices };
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
 * an answer the source itself gave to a request that was sent after the reload was asked for. Every answer says where
 * it comes from (`ReadStatus`, read from the `X-Cache-Status` of the price proxy):
 *
 * - `fresh`: the source answered the request of this run, which was sent after the run read the pending reloads. That is
 *   the comparison, and it ends them once its prices are stored, as changed or unchanged. A source without a cache (a
 *   direct one, the simulator) answers every request so.
 * - `hit`: the cache of the proxy answered with what the source said to an earlier request, which may have been sent
 *   before the reload was asked for. It never ends a reload as changed or unchanged; the reload waits for the next run.
 * - A stale copy of the proxy is the failure of the request (`readSource`), like no answer at all.
 *
 * A reload that is older than `RELOAD_BOUND_MS` does not wait any longer: the next run whose answer is no comparison
 * ends it as failed, with the reason that run can name. Nothing is remembered between two runs, so a restart and a
 * second instance change nothing.
 */
export class PriceReloads {
  constructor(
    private readonly store: Pick<PriceReloadSyncStore, 'pending' | 'sight' | 'prices' | 'end'>,
    private readonly log: Pick<SyncLogger, 'warn'>,
    private readonly job: string,
  ) {}

  /** Before the source is asked: the reloads that are pending, which of them are late, and the stored prices. */
  async open(): Promise<OpenReloads> {
    const pending = await this.store.pending();
    if (pending.length === 0) {
      // The usual run: nobody asked, and nothing more is read.
      return NONE_OPEN;
    }
    // Read after the reloads: the clock is not before any of their requests.
    const { now, prices } = await this.store.sight();
    return {
      reloads: pending.map(({ key }) => key),
      late: pending.filter(({ requestedAt }) => now - requestedAt > RELOAD_BOUND_MS).map(({ key }) => key),
      prices,
    };
  }

  /**
   * The request of the run was answered, from `cache`. Answers the reloads this answer ends once its prices are stored
   * (`complete`): all that were open for a fresh answer, none for a hit, which ends the late ones as failed with
   * `limit`. It never fails.
   */
  async answered(open: OpenReloads, cache: ReadStatus): Promise<ReloadRun> {
    if (cache === 'fresh') {
      return open.reloads.length > 0 ? { reloads: open.reloads, prices: open.prices } : NO_RELOADS;
    }
    await this.fail(open.late, 'limit');
    return NO_RELOADS;
  }

  /**
   * The run got no answer of the source, or none it could store: ends the late reloads as failed with `source_failed`;
   * the others wait for the next run. It never fails.
   */
  async unanswered(open: OpenReloads): Promise<void> {
    await this.fail(open.late, 'source_failed');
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
    if (keys.length === 0) {
      return;
    }
    const ended = await this.ending(() => this.store.end(keys, 'failed', reason));
    if (ended > 0) {
      this.log.warn('price reloads ended without a comparison', { job: this.job, reloads: ended, reason });
    }
  }

  /** Answers how many reloads were ended; 0 also when the database refused. */
  private async ending(end: () => Promise<string[]>): Promise<number> {
    try {
      return (await end()).length;
    } catch (error) {
      this.log.warn('price reloads not ended', {
        job: this.job,
        error: error instanceof Error ? error.message : error,
      });
      return 0;
    }
  }
}
