import { ASSET_RELOAD_CHANNEL } from '../../migrations/1799561500000-AssetReload';
import {
  PRICE_ASSET,
  PRICE_CURRENCIES,
  PRICE_PERIODS,
  PriceCurrency,
  PricePeriod,
  QUOTE_INTERVAL_MS,
} from '../../prices/price-periods';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory } from '../database-listener';
import type { JobEvent, SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncModule, SyncModuleFactory } from '../sync-app';
import { CONTRACT_PRICE_JOB, ContractPriceStore, MARKET_PRICES_EVENT, contractPriceJob } from './contract-prices';
import {
  BudgetAnswer,
  RequestBudget,
  UNLIMITED,
  UNLIMITED_RELOADS,
  historyBudget,
  reloadBudget,
} from './history-budget';
import { CoinNotFoundError, HttpJsonClient } from './http-json';
import { MarketSource, QuotesAnswer, SourceClient, askChart, askQuotes } from './market-source';
import { BITCOIN_MARKET_ID, PriceSyncConfig, readPriceSyncConfig, servesEveryCoin } from './price-config';
import { parseSimplePrice } from './price-parsers';
import {
  PRICE_RELOAD_JOB,
  PRICE_RELOAD_PREFIX,
  PriceReloadDependencies,
  PriceReloadJob,
  PriceReloadStore,
} from './price-reload';
import { NONE_OPEN, NO_RELOADS, OpenReloads, PriceReloadSyncStore, PriceReloads, ReloadRun } from './price-reloads';
import {
  HOLE_STEPS,
  PERIOD_STEP_SECONDS,
  isAskedEveryRun,
  keepFrom,
  mergeSeries,
  missingPoints,
  seriesHoles,
} from './price-series';
import { PriceSchema, afterMigration } from './price-schema';
import {
  PriceSimulator,
  SIMULATED_BITCOIN_ONLY,
  SIMULATED_PRICE_CONFIG,
  SIMULATED_PRICE_ENVIRONMENTS,
  simulatedPrice,
} from './price-simulator';
import { AssetQuotes, PriceSource, PriceWriter } from './price-writer';
import { ReadStatus, SourceRequestStore, SourceRequests, UncachedRequests } from './source-requests';

/**
 * The current price is read every 30 s. Behind the pricing proxy only the read after the end of its 60 s cache gets an
 * answer of the source and renews the sync time; the read in between gets the cached answer and renews nothing. The
 * limit of a current price is derived from exactly that (`QUOTE_FRESH_MS`, 120 s: cache, interval and the time of a
 * run), so a price stays within it while the source answers, and one failed run after the end of the cache uses the
 * margin up. The interval is defined beside the limit.
 */
export { QUOTE_INTERVAL_MS };

/** The quote job waits this long for the list of the other assets, then it asks for Bitcoin alone. */
export const SOURCES_TIMEOUT_MS = 1000;

/**
 * Each series is checked for holes this often. The check reads the database only; the source is asked for a series
 * only when it has a hole (`seriesHoles`). Freshness comes from the current price, which extends every series.
 */
export const HISTORY_INTERVAL_MS = 10 * 60 * 1000;

/** The history job of the other assets runs again after this time when the budget of the minute stopped it. */
export const BUDGET_RETRY_MS = 60 * 1000;

/** An empty series or a stale end of another asset the source had no points for is asked for again after this time. */
export const UNFILLED_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * A series of another asset whose request failed is asked for again after this time, which doubles with every further
 * failure up to `FAILED_RETRY_MAX_MS`.
 */
export const FAILED_RETRY_MS = 60 * 60 * 1000;
export const FAILED_RETRY_MAX_MS = 6 * 60 * 60 * 1000;

export { HISTORY_DAYS, HISTORY_MAX_BYTES, QUOTE_MAX_BYTES } from './market-source';

/** The jobs of Bitcoin; the first one also asks for the prices of the other assets, in the same request. */
export const QUOTE_JOB = 'price-quotes';
export const historyJobName = (period: PricePeriod) => `price-history-${period}`;
/** The jobs of the other assets. */
export const ASSET_QUOTE_JOB = 'price-quotes-assets';
export const ASSET_HISTORY_JOB = 'price-history-assets';
/** Only on the price simulator. */
export const SIMULATED_MARKS_JOB = 'price-simulated-marks';

type Client = SourceClient;
type Writer = Pick<PriceWriter, 'sources' | 'saveQuotes' | 'series' | 'addPoints' | 'prune' | 'dropOtherSource'>;

/** What the price jobs use besides the source and the database. */
export type PriceJobTools = {
  /** Grants the history requests of the other assets; those of Bitcoin need no grant. */
  budget: RequestBudget;
  /**
   * The record of the requests to the source, which every job and instance shares: each request of these jobs is noted
   * there, and the time an answer was read at comes from it (`SourceRequests`).
   */
  requests: SourceRequests;
  log: Pick<SyncLogger, 'warn'>;
  /** Runs a job of the other assets after `afterMs`, before its next interval, and tells it of `event`. */
  retry(job: string, afterMs: number, event?: JobEvent): void;
  /** Prices of the other assets were stored with this sync time: what is derived from them follows. */
  stored?(syncedAt: Date): void;
  /** The source answered the request for the current prices. */
  answered?(body: unknown): void;
  /** Whether the service is stopping: the history of the other assets then ends its run. */
  stopping?(): boolean;
  /**
   * Whether the migrations of the asset prices have run (`PriceSchema.reloads`); absent where they always have. Until
   * then the jobs of Bitcoin work as before them, and those of the other assets wait (`afterMigration`).
   */
  migrated?(): Promise<boolean>;
  /**
   * The reloads of the current prices accounts asked for (docs/asset-prices.md, "Reload of the current prices"): the
   * pending ones are read before the source is asked (`open`). The answer says whether the source gave it to this
   * request or the cache of the proxy did (`answered`), and only the first ends them, once the prices of the answer are
   * stored (`complete`); `unanswered` is a run without an answer that could be stored. They cause no request: the job
   * asks as without them.
   */
  reloads?: {
    open(): Promise<OpenReloads>;
    answered(open: OpenReloads, cache: ReadStatus): Promise<ReloadRun>;
    unanswered(open: OpenReloads): Promise<void>;
    complete(run: ReloadRun): Promise<void>;
  };
  now?: () => number;
};

/** What the jobs of the other assets share. */
type AssetJobContext = {
  market: MarketSource;
  writer: Writer;
  tools: PriceJobTools;
  now: () => number;
  /** The assets but Bitcoin the source is asked for. */
  assets(): Promise<PriceSource[]>;
};

/**
 * An answer of the quote job, for the prices of the assets but Bitcoin in it, and when it was read: null for a hit of
 * the price proxy whose read this service did not note (`SourceRequests.answered`). With it the reloads of the current
 * prices that end once these prices are stored.
 */
type QuoteAnswer = {
  body: unknown;
  assets: readonly PriceSource[];
  readAt: Date | null;
  filledAfter?: Date;
  reloads: ReloadRun;
};

/**
 * Where an answer comes from for the reloads of the current prices. One without a read time is a copy out of a cache
 * nobody here saw filled: it is a hit whatever else is said of it, and never a comparison.
 */
export const reloadStatus = ({ cache, readAt }: Pick<QuotesAnswer, 'cache' | 'readAt'>): ReadStatus =>
  readAt === null ? 'hit' : cache;

/** The event of an answer, told by its number. */
export const QUOTE_ANSWER_EVENT = 'answer';

/** What the last request for a series of another asset left. */
type Asked = {
  /** The holes the source could not fill when it last answered; a failure leaves them as they are. */
  holes: ReadonlySet<string>;
  /** From when on an empty series and a stale end are asked for again; after a failure, anything. */
  again: number;
  /** Failed requests in a row. */
  failures: number;
};

const lag = (now: number, sourceSeconds: number) => Math.max(0, now / 1000 - sourceSeconds);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The price jobs. Those of Bitcoin: the current price, which also extends the series of every period, and one job per
 * chart period that drops points older than the period and fills the holes of its series from the source. The other
 * assets have jobs of their own, which are not part of `/health`: nothing they wait for or fail at delays a run of
 * Bitcoin or changes its state. They share one thing, the request for the current prices, which names every coin.
 */
export function priceJobs(config: PriceSyncConfig, client: Client, writer: Writer, tools: PriceJobTools): SyncJob[] {
  const now = tools.now ?? Date.now;
  const migrated = tools.migrated ?? (async () => true);
  // Before the migration there is no list of the assets: Bitcoin is asked for alone, as before it.
  const assets = async () =>
    servesEveryCoin(config) && (await migrated())
      ? (await writer.sources()).filter((source) => source.asset !== PRICE_ASSET)
      : [];
  const waiting = (job: SyncJob) => (tools.migrated ? afterMigration(job, migrated, tools.log) : job);
  const market: MarketSource = { config, client, requests: tools.requests };
  const context: AssetJobContext = { market, writer, tools, now, assets };
  const assetQuotes = assetQuoteJob(context);
  const assetsInTime = withinTime(assets, SOURCES_TIMEOUT_MS, 'list of the assets');
  const { reloads } = tools;
  const openReloads = async () => (await reloads?.open()) ?? NONE_OPEN;
  const reloadsInTime = withinTime(openReloads, SOURCES_TIMEOUT_MS, 'list of the reloads');

  const quotes: SyncJob = {
    name: QUOTE_JOB,
    intervalMs: QUOTE_INTERVAL_MS,
    run: async () => {
      // Whatever happens to the lists, Bitcoin is asked for.
      let isListed = true;
      const others = await assetsInTime().catch((error: unknown): PriceSource[] => {
        isListed = false;
        tools.log.warn('prices of the other assets left out of a run', { error: messageOf(error) });
        return [];
      });
      const marketIds = [BITCOIN_MARKET_ID, ...others.map((source) => source.marketId)];
      // The pending reloads are read before the source is asked: one that is asked for from here on waits for a later
      // answer. A run that compares only Bitcoin because the list could not be read ends none, and reads none: its
      // answer holds no price of the other assets.
      const open = isListed
        ? await reloadsInTime().catch((error: unknown): OpenReloads => {
            tools.log.warn('price reloads left out of a run', { error: messageOf(error) });
            return NONE_OPEN;
          })
        : NONE_OPEN;
      // The read time of every price of the answer, also of those the job of the other assets stores later: the time of
      // the database when the answer came, read once. No later write and no clock of this process changes it. An answer
      // out of the cache of the price proxy counts as read when the cache was filled, so it renews no sync time, and a
      // stale copy, which the proxy gives while the source fails, is the failure of this run (`readSource`). An answer
      // out of a cache this service did not fill has no read time (null): the writer stores it for the time the source
      // names, the same at every read of it, and never for a time made up from the clock of a read. It counts as synced
      // from `filledAfter` on, a time the cache was certainly filled after, so a price that such hits keep confirming
      // stays current.
      let answer: QuotesAnswer;
      try {
        answer = await askQuotes(market, marketIds);
      } catch (error) {
        await reloads?.unanswered(open);
        throw error;
      }
      const { body, readAt, filledAfter } = answer;
      tools.answered?.(body);
      // Only an answer the source gave to the request of this run is a comparison for the reloads: one out of the cache
      // of the proxy is what the source said to an earlier request, which may be older than theirs, and ends none. That
      // holds for a hit with a noted read and for one without a read time alike.
      const from = reloadStatus(answer);
      const served = (await reloads?.answered(open, from)) ?? NO_RELOADS;
      // Without a stored price of Bitcoin the comparison is not complete, and no reload ends.
      let ended: ReloadRun = NO_RELOADS;
      try {
        const parsed = parseSimplePrice(body, BITCOIN_MARKET_ID, false, readAt?.getTime() ?? now());
        if (!parsed) {
          throw new Error('malformed price answer');
        }
        const { quotes: prices, sourceTime } = parsed;
        // The writer takes a source time ahead of the read time as that time.
        const bitcoin: AssetQuotes = { asset: PRICE_ASSET, quotes: prices, sourceTime, readAt, filledAfter };
        const synced = await writer.saveQuotes([bitcoin]);
        if (synced === null) {
          // Nothing of Bitcoin was stored: the answer has no read time and names a source time that has not come yet.
          // That is no sync. The run is no success of the job and has no lag (`partial`): the state, the lag and the
          // health stay those of the last run that stored a price, and no reload ends as compared on it.
          return { partial: true };
        }
        ended = served;
        if (others.length === 0) {
          // No other asset: the comparison is complete with the price of Bitcoin.
          await reloads?.complete(ended);
        }
        const storedFor = Math.min(sourceTime.getTime(), readAt?.getTime() ?? Infinity);
        return { lagSeconds: lag(now(), storedFor / 1000) };
      } catch (error) {
        if (ended === NO_RELOADS && from === 'fresh') {
          // The answer of the source could not be read or stored: for a reload that is late it is none.
          await reloads?.unanswered(open);
        }
        throw error;
      } finally {
        // Not awaited, and also without a price of Bitcoin; the reloads go along only with one.
        assetQuotes.take({ body, assets: others, readAt, filledAfter, reloads: ended });
      }
    },
  };
  // Holes the source could not fill either, per series: asked again only after a restart, or once they change.
  const unfillable = new Map<string, ReadonlySet<string>>();
  const history = PRICE_PERIODS.map((period): SyncJob => ({
    name: historyJobName(period),
    intervalMs: HISTORY_INTERVAL_MS,
    run: async () => {
      // Every currency is tried; one failing source answer does not keep the others' holes open.
      const failures: string[] = [];
      // The lag is that of the stalest currency: a series the source cannot fill shows in it.
      let stalest = Infinity;
      for (const currency of PRICE_CURRENCIES) {
        try {
          const nowSeconds = Math.floor(now() / 1000);
          const from = keepFrom(period, nowSeconds);
          if (from !== null) {
            await writer.prune(PRICE_ASSET, currency, period, from, HOLE_STEPS * PERIOD_STEP_SECONDS[period]);
          }
          let points = await writer.series(PRICE_ASSET, currency, period);
          const holes = seriesHoles(points, period, nowSeconds);
          const known = unfillable.get(`${currency}/${period}`);
          if (holes.some((hole) => isAskedEveryRun(hole) || !known?.has(hole))) {
            const bitcoin = { asset: PRICE_ASSET, marketId: BITCOIN_MARKET_ID };
            const chart = await askChart(market, bitcoin, currency, period, tools.log, now);
            const added = missingPoints(points, chart.points, PERIOD_STEP_SECONDS[period], nowSeconds);
            await writer.addPoints(PRICE_ASSET, currency, period, added, PERIOD_STEP_SECONDS[period]);
            if (from !== null && added.length > 0) {
              // A point kept from before a stop is no longer the newest once the period is filled.
              await writer.prune(PRICE_ASSET, currency, period, from, HOLE_STEPS * PERIOD_STEP_SECONDS[period]);
              points = await writer.series(PRICE_ASSET, currency, period);
            } else {
              points = mergeSeries(points, added);
            }
            unfillable.set(`${currency}/${period}`, new Set(seriesHoles(points, period, nowSeconds)));
          }
          if (points.length > 0) {
            stalest = Math.min(stalest, points[points.length - 1].time);
          }
        } catch (error) {
          failures.push(`${currency}: ${messageOf(error)}`);
        }
      }
      if (failures.length > 0) {
        throw new Error(`price history ${period} not synced (${failures.join('; ')})`);
      }
      return stalest < Infinity ? { lagSeconds: lag(now(), stalest) } : {};
    },
  }));
  return [quotes, ...history, waiting(assetQuotes.job), waiting(assetHistoryJob(context))];
}

/**
 * `read`, given up after `ms`. A read that is given up may still hold a connection of the pool, so the next call waits for
 * that one instead of starting another: a database that does not answer never costs more than one connection here.
 */
function withinTime<T>(read: () => Promise<T>, ms: number, what: string): () => Promise<T> {
  let reading: Promise<T> | null = null;
  return async () => {
    reading ??= read().finally(() => {
      reading = null;
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no ${what} within ${ms} ms`)), ms);
    });
    try {
      return await Promise.race([reading, late]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Stores the current prices of the assets but Bitcoin. It sends no request: the quote job gives it each answer (`take`)
 * and starts it. While it is still busy only the newest answer waits. A run without an answer does nothing; one that
 * could store none of the prices it got fails. An answer whose own start never came was left to the interval, the safety
 * net, or to the start of another one: the run that stores it logs that the event was missed.
 */
function assetQuoteJob({ writer, tools, now }: AssetJobContext): { job: SyncJob; take(answer: QuoteAnswer): void } {
  let waiting: (QuoteAnswer & { id: number }) | null = null;
  let taken = 0;
  // The answers the job was started for, but those before the last one it took up.
  const started = new Set<number>();
  // What was logged last per asset without a price: each trouble once, not every 30 s.
  const reported = new Map<string, string>();
  const report = (assets: readonly PriceSource[], troubles: ReadonlyMap<string, string>) => {
    for (const { asset } of assets) {
      const trouble = troubles.get(asset);
      if (trouble === undefined) {
        reported.delete(asset);
      } else if (reported.get(asset) !== trouble) {
        reported.set(asset, trouble);
        tools.log.warn('no current price of an asset', { asset, error: trouble });
      }
    }
  };
  // The error of the last batch the database refused, logged once as well.
  let batchError: string | null = null;
  // Writes of the run under way that stored a price; a write that stored nothing is none, and tells no event.
  let writes = 0;
  /** Stores the prices together, and one by one when that fails: one stops no other. Answers whether all were refused. */
  const save = async (prices: readonly AssetQuotes[], troubles: Map<string, string>): Promise<boolean> => {
    if (prices.length === 0) {
      return false;
    }
    const store = async (part: readonly AssetQuotes[]) => {
      const syncedAt = await writer.saveQuotes(part);
      if (syncedAt !== null) {
        writes += 1;
        tools.stored?.(syncedAt);
      }
    };
    try {
      await store(prices);
      batchError = null;
      return false;
    } catch (failure) {
      if (batchError !== messageOf(failure)) {
        batchError = messageOf(failure);
        tools.log.warn('prices of the assets not stored together, storing them one by one', { error: batchError });
      }
      let refused = 0;
      for (const price of prices) {
        try {
          await store([price]);
        } catch (error) {
          refused += 1;
          troubles.set(price.asset, messageOf(error));
        }
      }
      return refused === prices.length;
    }
  };
  const job: SyncJob = {
    name: ASSET_QUOTE_JOB,
    // The quote job starts it; the interval is the safety net.
    intervalMs: HISTORY_INTERVAL_MS,
    inHealth: false,
    triggered: (event) => {
      if (event) {
        started.add(event.at);
      }
    },
    run: async () => {
      if (!waiting) {
        return;
      }
      const { id, body, assets, readAt, filledAfter, reloads } = waiting;
      waiting = null;
      const troubles = new Map<string, string>();
      const prices: AssetQuotes[] = [];
      for (const { asset, marketId } of assets) {
        try {
          // Judged and stored by the time the answer was read, not by the time this run got to it. An answer without
          // one is judged by the clock, and stored for the time the source names.
          const parsed = parseSimplePrice(body, marketId, true, readAt?.getTime() ?? now());
          if (!parsed) {
            troubles.set(asset, 'the price source has no price');
            continue;
          }
          prices.push({ asset, quotes: parsed.quotes, sourceTime: parsed.sourceTime, readAt, filledAfter });
          if (parsed.missing.length > 0) {
            troubles.set(asset, `the price source has no price in ${parsed.missing.join(', ')}`);
          }
        } catch (error) {
          troubles.set(asset, messageOf(error));
        }
      }
      writes = 0;
      const allRefused = await save(prices, troubles);
      // Now, not at the start: the answer may have been taken up just before its start came.
      if (prices.length > 0 && !started.has(id)) {
        tools.log.warn('price answer event missed', { job: ASSET_QUOTE_JOB });
      }
      started.forEach((answer) => answer <= id && started.delete(answer));
      report(assets, troubles);
      if (allRefused) {
        // Its reloads stay pending: the next run of the quote job finds them again.
        throw new Error(`no price of ${prices.length} assets stored: ${batchError}`);
      }
      if (prices.length > 0 && writes === 0) {
        // The answer had prices and none was stored, because it has no read time and their source times have not come
        // yet. Nothing was synced and nothing compared: the run is no success of the job, and the reloads that came
        // along with an answer this one replaced stay pending for the next run of the quote job.
        return { partial: true };
      }
      await tools.reloads?.complete(reloads);
    },
  };
  return {
    job,
    take: (answer) => {
      if (answer.assets.length > 0) {
        taken += 1;
        // An answer that replaces one not stored yet is the later comparison: it ends the reloads of both, compared
        // with the prices stored before the earlier one.
        const reloads: ReloadRun =
          waiting && waiting.reloads.reloads.length > 0
            ? { reloads: [...waiting.reloads.reloads, ...answer.reloads.reloads], prices: waiting.reloads.prices }
            : answer.reloads;
        waiting = { ...answer, reloads, id: taken };
        tools.retry(ASSET_QUOTE_JOB, 0, { name: QUOTE_ANSWER_EVENT, at: taken });
      }
    },
  };
}

/**
 * The series of the assets but Bitcoin, one after the other, period by period: drops what is older than the period and
 * fills the holes from the source, within the request budget. A series that fails is logged, stops no other and rests
 * (`FAILED_RETRY_MS`).
 */
function assetHistoryJob({ market, writer, tools, now, assets }: AssetJobContext): SyncJob {
  const asked = new Map<string, Asked>();
  /** The coins the source said it does not have: they are not asked for again before a restart. */
  const notFound = new Set<string>();
  /** Whether the source is asked for a series with `holes`. */
  const isDue = (key: string, holes: readonly string[]): boolean => {
    const last = asked.get(key);
    if (last && last.failures > 0 && now() < last.again) {
      return false;
    }
    return holes.some((hole) => !last?.holes.has(hole) || (isAskedEveryRun(hole) && now() >= last.again));
  };

  async function syncSeries(
    { asset, marketId }: PriceSource,
    currency: PriceCurrency,
    period: PricePeriod,
    request: () => Promise<boolean>,
  ): Promise<void> {
    const key = `${asset}/${currency}/${period}`;
    const step = PERIOD_STEP_SECONDS[period];
    const nowSeconds = Math.floor(now() / 1000);
    const from = keepFrom(period, nowSeconds);
    // Before the holes are looked for: a series of the simulator has none, and is filled anew from a real source.
    await writer.dropOtherSource(asset, currency, period);
    if (from !== null) {
      await writer.prune(asset, currency, period, from, HOLE_STEPS * step);
    }
    let points = await writer.series(asset, currency, period);
    if (notFound.has(marketId) || !isDue(key, seriesHoles(points, period, nowSeconds))) {
      return;
    }
    if (!(await request())) {
      return;
    }
    try {
      const chart = await askChart(market, { asset, marketId }, currency, period, tools.log, now);
      const added = missingPoints(points, chart.points, step, nowSeconds);
      await writer.addPoints(asset, currency, period, added, step);
      if (from !== null && added.length > 0) {
        await writer.prune(asset, currency, period, from, HOLE_STEPS * step);
        points = await writer.series(asset, currency, period);
      } else {
        points = mergeSeries(points, added);
      }
      // Holes the source could not fill either are asked for again only after a restart, or once they change; an empty
      // series and a stale end from `again` on.
      const holes = new Set(seriesHoles(points, period, nowSeconds));
      asked.set(key, { holes, again: now() + UNFILLED_RETRY_MS, failures: 0 });
    } catch (error) {
      if (error instanceof CoinNotFoundError) {
        notFound.add(marketId);
        tools.log.warn('the price source has no history of an asset', { asset, error: error.message });
        return;
      }
      const last = asked.get(key);
      const failures = (last?.failures ?? 0) + 1;
      const rest = Math.min(FAILED_RETRY_MS * 2 ** (failures - 1), FAILED_RETRY_MAX_MS);
      asked.set(key, { holes: last?.holes ?? new Set(), again: now() + rest, failures });
      throw error;
    }
  }

  return {
    name: ASSET_HISTORY_JOB,
    intervalMs: HISTORY_INTERVAL_MS,
    inHealth: false,
    run: async () => {
      // Once refused, no further request of this run is asked for.
      const left = { by: 'granted' as BudgetAnswer, assets: new Set<string>(), series: 0 };
      const request = (asset: string) => async () => {
        if (left.by === 'granted') {
          left.by = await tools.budget.take();
          if (left.by === 'granted') {
            return true;
          }
        }
        left.assets.add(asset);
        left.series += 1;
        return false;
      };
      const sources = await assets();
      const series = PRICE_PERIODS.flatMap((period) =>
        sources.flatMap((source) => PRICE_CURRENCIES.map((currency) => ({ source, currency, period }))),
      );
      for (const { source, currency, period } of series) {
        if (tools.stopping?.()) {
          return;
        }
        const { asset } = source;
        try {
          await syncSeries(source, currency, period, request(asset));
        } catch (error) {
          tools.log.warn('price history of an asset not synced', { asset, currency, period, error: messageOf(error) });
        }
      }
      if (left.series > 0) {
        tools.log.warn('price history left out by the request budget', {
          budget: left.by,
          assets: left.assets.size,
          series: left.series,
        });
      }
      if (left.by === 'minute') {
        tools.retry(ASSET_HISTORY_JOB, BUDGET_RETRY_MS);
      }
      return { leftOut: left.series };
    },
  };
}

/**
 * Marks the points of Bitcoin that the simulator of the build before `price_point.simulated` wrote after the migration:
 * it knew no mark. They are told by their price, which is that of the simulator at their time, to the cent; its formula
 * for Bitcoin is the same in both builds. So no order of the rollout matters, and a real point keeps being real. The job
 * exists only where the simulator runs (`pricesModule`), never on `prd`. It repeats, because the previous build may
 * still be writing when this one starts.
 */
function simulatedMarksJob(writer: Pick<PriceWriter, 'markSimulated'>): SyncJob {
  return {
    name: SIMULATED_MARKS_JOB,
    intervalMs: HISTORY_INTERVAL_MS,
    inHealth: false,
    run: () => writer.markSimulated((currency, time, price) => price === simulatedPrice(currency, time)),
  };
}

/**
 * The prices part of the sync service. A configured price source is always the one asked. Without one, `dev` and `stg`
 * run the same jobs on the price simulator, whose prices are stored as simulated; `prd` and `loc` have only the job of
 * the reloads, which ends each as failed, and warn: the price routes answer that no price is known while none is stored,
 * and stored prices go stale.
 *
 * The reloads are asked for by wallet-api: a `LISTEN` connection of this module starts their job with each request.
 */
export function pricesModuleWith(listenClient?: ListenClientFactory): SyncModuleFactory {
  return ({ env, config, db, log, metrics, trigger }) => {
    const prices = readPriceSyncConfig(env);
    const retry = (job: string, afterMs: number, event?: JobEvent) => {
      if (afterMs > 0) {
        setTimeout(() => trigger(job, event), afterMs).unref();
      } else {
        // Not by a timer: a run that begins meanwhile would take up the new input before it is told of it.
        trigger(job, event);
      }
    };
    let isStopping = false;
    // The sync service runs no migrations and can start before wallet-api has run those of the asset prices.
    const schema = new PriceSchema(db);
    const migrated = () => schema.reloads();
    const tools = { log, retry, stopping: () => isStopping, migrated };
    const reloadJob = (source: PriceReloadDependencies['source'], stored?: PriceJobTools['stored']) =>
      new PriceReloadJob({ reloads: new PriceReloadStore(db), source, log, stored, stopping: tools.stopping });
    // The reloads of the current prices accounts asked for are ended by the answers the quote job reads anyway; they
    // start no run and send no request. Until `1799561700000-AssetPriceReload` has run there is no request to read.
    // Whether an answer is a comparison for them says the answer itself (`ReadStatus`), for every source alike.
    const accountReloads = new PriceReloads(new PriceReloadSyncStore(db), log, QUOTE_JOB);
    const reloads: PriceJobTools['reloads'] = {
      open: async () => ((await schema.accountReloads()) ? accountReloads.open() : NONE_OPEN),
      answered: (open, cache) => accountReloads.answered(open, cache),
      unanswered: (open) => accountReloads.unanswered(open),
      complete: (run) => accountReloads.complete(run),
    };
    const moduleOf = (jobs: readonly SyncJob[], reload: PriceReloadJob): SyncModule => {
      const listener = reloadListener(
        new DatabaseListener(config.databaseUrl, log, metrics, DEFAULT_LISTEN_OPTIONS, listenClient),
        reload,
        () => trigger(PRICE_RELOAD_JOB),
      );
      return {
        jobs: [...jobs, afterMigration(reload, migrated, log)],
        start: async () => listener.start(),
        stopping: () => {
          isStopping = true;
        },
        stop: () => listener.stop(),
      };
    };
    // Only `prd` reads the real chain; every other environment has the EVM simulator (`readEvmSyncConfig`).
    const isChainSimulated = config.environment !== 'prd';
    const contracts = {
      store: new ContractPriceStore(db, isChainSimulated),
      writer: new PriceWriter(db, isChainSimulated, schema),
    };
    if (prices) {
      const writer = new PriceWriter(db, false, schema);
      const client = new HttpJsonClient();
      // One record for the jobs and the reloads: what one of them asked the proxy for, the others know.
      const requests = new SourceRequestStore(db, schema);
      const stored = (syncedAt: Date) =>
        trigger(CONTRACT_PRICE_JOB, { name: MARKET_PRICES_EVENT, at: syncedAt.getTime() });
      const reload = reloadJob(
        { config: prices, client, requests, writer, budget: reloadBudget(writer), contracts },
        stored,
      );
      const budget = historyBudget(writer);
      const jobs = priceJobs(prices, client, writer, { ...tools, stored, requests, budget, reloads });
      const derived = afterMigration(contractPriceJob(contracts.store, contracts.writer, log), migrated, log);
      return moduleOf([...jobs, derived], reload);
    }
    if (SIMULATED_PRICE_ENVIRONMENTS.includes(config.environment)) {
      log.warn('prices are simulated: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
      const writer = new PriceWriter(db, true, schema);
      // Until `price_source` is there the simulator knows Bitcoin alone, the one coin that is asked for then.
      const coins = async () => ((await migrated()) ? writer.sources() : SIMULATED_BITCOIN_ONLY);
      // The simulator answers in this process: it has no cache a reload could be answered from.
      const requests = new UncachedRequests(db);
      const source = { config: SIMULATED_PRICE_CONFIG, client: new PriceSimulator(coins), requests };
      const jobs = priceJobs(source.config, source.client, writer, {
        ...tools,
        requests,
        budget: UNLIMITED,
        reloads,
      });
      const reload = reloadJob({ ...source, writer, budget: UNLIMITED_RELOADS, contracts });
      return moduleOf([...jobs, afterMigration(simulatedMarksJob(writer), migrated, log)], reload);
    }
    log.warn('price sync not configured: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
    return moduleOf([], reloadJob(null));
  };
}

/** Lets the notifications of the requests for a reload start the job `reload`, and name them to it. */
function reloadListener(listener: DatabaseListener, reload: PriceReloadJob, start: () => void): DatabaseListener {
  listener.on(ASSET_RELOAD_CHANNEL, (payload) => {
    if (payload?.startsWith(PRICE_RELOAD_PREFIX)) {
      reload.requested(payload.slice(PRICE_RELOAD_PREFIX.length));
      start();
    } else if (!payload) {
      // The listener just connected: any request may have come before. Another part is not for this job.
      start();
    }
  });
  listener.onListening = (time) => reload.listening(time);
  return listener;
}

/** The prices part of the deployed sync service. */
export const pricesModule: SyncModuleFactory = pricesModuleWith();
