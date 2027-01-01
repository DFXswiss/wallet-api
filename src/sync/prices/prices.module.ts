import { ASSET_PRICE_RELOAD_CHANNEL } from '../../migrations/1799561300000-AssetPriceReload';
import { PRICE_ASSET, PRICE_CURRENCIES, PRICE_PERIODS, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory } from '../database-listener';
import type { JobEvent, SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncModuleFactory } from '../sync-app';
import { CONTRACT_PRICE_JOB, ContractPriceStore, MARKET_PRICES_EVENT, contractPriceJob } from './contract-prices';
import { BudgetAnswer, RequestBudget, UNLIMITED, historyBudget } from './history-budget';
import { CoinNotFoundError, HttpJsonClient } from './http-json';
import {
  BITCOIN_MARKET_ID,
  PriceSyncConfig,
  historyUrl,
  quoteUrlOf,
  readPriceSyncConfig,
  servesEveryCoin,
} from './price-config';
import { parseMarketChart, parseSimplePrice } from './price-parsers';
import { PriceReloadSyncStore, PriceReloads, RELOAD_GAP_MS } from './price-reloads';
import {
  HOLE_STEPS,
  PERIOD_STEP_SECONDS,
  isAskedEveryRun,
  keepFrom,
  mergeSeries,
  missingPoints,
  seriesHoles,
} from './price-series';
import {
  PriceSimulator,
  SIMULATED_PRICE_CONFIG,
  SIMULATED_PRICE_ENVIRONMENTS,
  simulatedPrice,
} from './price-simulator';
import { AssetQuotes, PriceSource, PriceWriter } from './price-writer';

/** The current price is read every 30 s, so it stays within its limit of 60 s with one failed run. */
export const QUOTE_INTERVAL_MS = 30 * 1000;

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

/** The value of `{days}` per period, asked when a series has a hole. */
export const HISTORY_DAYS: Readonly<Record<PricePeriod, string>> = Object.freeze({
  '1d': '1',
  '1w': '7',
  '1m': '30',
  '1y': '365',
  all: 'max',
});

/** Largest answers read. CoinGecko `days=max` (prices, market caps, volumes) stays well below 4 MiB. */
export const QUOTE_MAX_BYTES = 64 * 1024;
export const HISTORY_MAX_BYTES = 4 * 1024 * 1024;

/** The jobs of Bitcoin; the first one also asks for the prices of the other assets, in the same request. */
export const QUOTE_JOB = 'price-quotes';
export const historyJobName = (period: PricePeriod) => `price-history-${period}`;
/** The jobs of the other assets. */
export const ASSET_QUOTE_JOB = 'price-quotes-assets';
export const ASSET_HISTORY_JOB = 'price-history-assets';
/** Only on the price simulator. */
export const SIMULATED_MARKS_JOB = 'price-simulated-marks';

type Client = Pick<HttpJsonClient, 'getJson'>;
type Writer = Pick<PriceWriter, 'sources' | 'saveQuotes' | 'series' | 'addPoints' | 'prune' | 'dropOtherSource'>;

/** What the price jobs use besides the source and the database. */
export type PriceJobTools = {
  /** Grants the history requests of the other assets; those of Bitcoin need no grant. */
  budget: RequestBudget;
  log: Pick<SyncLogger, 'warn'>;
  /** Runs a job of the other assets after `afterMs`, before its next interval, and tells it of `event`. */
  retry(job: string, afterMs: number, event?: JobEvent): void;
  /** Prices of the other assets were stored with this sync time: what is derived from them follows. */
  stored?(syncedAt: Date): void;
  /** Whether the service is stopping: the history of the other assets then ends its run. */
  stopping?(): boolean;
  /**
   * The reloads accounts asked for (docs/asset-prices.md, "Reload"): read before the source is asked and ended once the
   * prices of its answer are stored. With them a request for the current prices begins at least `RELOAD_GAP_MS` after
   * the one before it.
   */
  reloads?: Pick<PriceReloads, 'pending' | 'complete' | 'pause'>;
  now?: () => number;
};

/** What the jobs of the other assets share. */
type AssetJobContext = {
  config: PriceSyncConfig;
  client: Client;
  writer: Writer;
  tools: PriceJobTools;
  now: () => number;
  /** The assets but Bitcoin the source is asked for. */
  assets(): Promise<PriceSource[]>;
};

/**
 * An answer of the quote job, for the prices of the assets but Bitcoin in it, and the reloads that end once these prices
 * are stored.
 */
type QuoteAnswer = { body: unknown; assets: readonly PriceSource[]; reloads: readonly string[] };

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
  const assets = async () =>
    servesEveryCoin(config) ? (await writer.sources()).filter((source) => source.asset !== PRICE_ASSET) : [];
  const context: AssetJobContext = { config, client, writer, tools, now, assets };
  const assetQuotes = assetQuoteJob(context);
  const assetsInTime = withinTime(assets, SOURCES_TIMEOUT_MS, 'list of the assets');
  const { reloads } = tools;
  const pendingReloads = async () => (await reloads?.pending()) ?? [];
  const reloadsInTime = withinTime(pendingReloads, SOURCES_TIMEOUT_MS, 'list of the reloads');
  /** When the last request for the current prices began. */
  let askedAt = -Infinity;

  const quotes: SyncJob = {
    name: QUOTE_JOB,
    intervalMs: QUOTE_INTERVAL_MS,
    run: async () => {
      if (reloads) {
        // Never longer than the gap, whatever the clock did meanwhile.
        const left = Math.min(askedAt + RELOAD_GAP_MS - now(), RELOAD_GAP_MS);
        if (left > 0) {
          await reloads.pause(left);
        }
      }
      // Whatever happens to the lists, Bitcoin is asked for. A reload that was asked for from here on waits for the next
      // run, which its notification starts.
      let isListed = true;
      const [others, pending] = await Promise.all([
        assetsInTime().catch((error: unknown): PriceSource[] => {
          isListed = false;
          tools.log.warn('prices of the other assets left out of a run', { error: messageOf(error) });
          return [];
        }),
        reloadsInTime().catch((error: unknown): string[] => {
          tools.log.warn('price reloads left out of a run', { error: messageOf(error) });
          return [];
        }),
      ]);
      const url = quoteUrlOf(config.quoteUrl, [BITCOIN_MARKET_ID, ...others.map((source) => source.marketId)]);
      askedAt = now();
      const body = await client.getJson(url, config.access, QUOTE_MAX_BYTES);
      // A run that compared only Bitcoin because the list could not be read ends no reload.
      let ended: readonly string[] = [];
      try {
        const parsed = parseSimplePrice(body, BITCOIN_MARKET_ID, false, now());
        if (!parsed) {
          throw new Error('malformed price answer');
        }
        // The writer takes a source time ahead of the database's clock as its now.
        await writer.saveQuotes([{ asset: PRICE_ASSET, quotes: parsed.quotes, sourceTime: parsed.sourceTime }]);
        ended = isListed ? pending : [];
        if (others.length === 0) {
          // No other asset: the comparison is complete with the price of Bitcoin.
          await reloads?.complete(ended);
        }
        return { lagSeconds: lag(now(), Math.min(parsed.sourceTime.getTime(), now()) / 1000) };
      } finally {
        // Not awaited, and also without a price of Bitcoin; the reloads go along only with one.
        assetQuotes.take({ body, assets: others, reloads: ended });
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
            const url = new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period]));
            const source = parseMarketChart(await client.getJson(url, config.access, HISTORY_MAX_BYTES)).points;
            const added = missingPoints(points, source, PERIOD_STEP_SECONDS[period], nowSeconds);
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
  return [quotes, ...history, assetQuotes.job, assetHistoryJob(context)];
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
  /** Stores the prices together, and one by one when that fails: one stops no other. Answers whether all were refused. */
  const save = async (prices: readonly AssetQuotes[], troubles: Map<string, string>): Promise<boolean> => {
    if (prices.length === 0) {
      return false;
    }
    const store = async (part: readonly AssetQuotes[]) => {
      const syncedAt = await writer.saveQuotes(part);
      tools.stored?.(syncedAt);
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
      const { id, body, assets, reloads } = waiting;
      waiting = null;
      const troubles = new Map<string, string>();
      const prices: AssetQuotes[] = [];
      for (const { asset, marketId } of assets) {
        try {
          const parsed = parseSimplePrice(body, marketId, true, now());
          if (!parsed) {
            troubles.set(asset, 'the price source has no price');
            continue;
          }
          prices.push({ asset, quotes: parsed.quotes, sourceTime: parsed.sourceTime });
          if (parsed.missing.length > 0) {
            troubles.set(asset, `the price source has no price in ${parsed.missing.join(', ')}`);
          }
        } catch (error) {
          troubles.set(asset, messageOf(error));
        }
      }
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
      await tools.reloads?.complete(reloads);
    },
  };
  return {
    job,
    take: (answer) => {
      if (answer.assets.length > 0) {
        taken += 1;
        // An answer that replaces one not stored yet is the later comparison: it ends the reloads of both.
        waiting = { ...answer, reloads: [...(waiting?.reloads ?? []), ...answer.reloads], id: taken };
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
function assetHistoryJob({ config, client, writer, tools, now, assets }: AssetJobContext): SyncJob {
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
      const url = new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period], marketId));
      const chart = parseMarketChart(await client.getJson(url, config.access, HISTORY_MAX_BYTES), true, now());
      if (chart.leftOut > 0) {
        const fields = { asset, currency, period, leftOut: chart.leftOut };
        tools.log.warn('malformed points of a price history left out', fields);
      }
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
 * run the same jobs on the price simulator, whose prices are stored as simulated; `prd` and `loc` have no jobs and warn:
 * the price routes answer that no price is known while none is stored, and stored prices go stale.
 */
export function pricesModuleWith(options: { listenClient?: ListenClientFactory } = {}): SyncModuleFactory {
  return ({ env, config, db, log, metrics, trigger }) => {
    const prices = readPriceSyncConfig(env);
    const simulates = !prices && SIMULATED_PRICE_ENVIRONMENTS.includes(config.environment);
    if (!prices && !simulates) {
      log.warn('price sync not configured: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
      return { jobs: [] };
    }
    const retry = (job: string, afterMs: number, event?: JobEvent) => {
      if (afterMs > 0) {
        setTimeout(() => trigger(job, event), afterMs).unref();
      } else {
        // Not by a timer: a run that begins meanwhile would take up the new input before it is told of it.
        trigger(job, event);
      }
    };
    // A reload wallet-api was asked for starts the quote job; its interval finds what no notification named.
    const reloads = new PriceReloads(new PriceReloadSyncStore(db), log, QUOTE_JOB);
    const { listenClient } = options;
    const listener = new DatabaseListener(config.databaseUrl, log, metrics, DEFAULT_LISTEN_OPTIONS, listenClient);
    listener.on(ASSET_PRICE_RELOAD_CHANNEL, (key) => {
      // Without a name the listener has just connected: nothing is known to be asked for.
      if (key !== undefined) {
        reloads.requested(key);
        trigger(QUOTE_JOB);
      }
    });
    listener.onListening = (time) => reloads.listening(time);
    let isStopping = false;
    const tools = { log, retry, reloads, stopping: () => isStopping };
    const rest = {
      start: async () => listener.start(),
      stopping: () => {
        isStopping = true;
        reloads.stop();
      },
      stop: () => listener.stop(),
    };
    if (prices) {
      const writer = new PriceWriter(db);
      const stored = (syncedAt: Date) =>
        trigger(CONTRACT_PRICE_JOB, { name: MARKET_PRICES_EVENT, at: syncedAt.getTime() });
      const jobs = priceJobs(prices, new HttpJsonClient(), writer, { ...tools, stored, budget: historyBudget(writer) });
      // Only `prd` reads the real chain; every other environment has the EVM simulator (`readEvmSyncConfig`).
      const simulated = config.environment !== 'prd';
      const contracts = contractPriceJob(new ContractPriceStore(db, simulated), new PriceWriter(db, simulated), log);
      return { jobs: [...jobs, contracts], ...rest };
    }
    log.warn('prices are simulated: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
    const writer = new PriceWriter(db, true);
    const simulator = new PriceSimulator(() => writer.sources());
    const jobs = priceJobs(SIMULATED_PRICE_CONFIG, simulator, writer, { ...tools, budget: UNLIMITED });
    return { jobs: [...jobs, simulatedMarksJob(writer)], ...rest };
  };
}

export const pricesModule: SyncModuleFactory = pricesModuleWith();
