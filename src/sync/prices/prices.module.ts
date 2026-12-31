import { PRICE_CURRENCIES, PRICE_PERIODS, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncModuleFactory } from '../sync-app';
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
import {
  HOLE_STEPS,
  PERIOD_STEP_SECONDS,
  isAskedEveryRun,
  keepFrom,
  mergeSeries,
  missingPoints,
  seriesHoles,
} from './price-series';
import { PriceSimulator, SIMULATED_PRICE_CONFIG, SIMULATED_PRICE_ENVIRONMENTS } from './price-simulator';
import { AssetQuotes, PriceSource, PriceWriter } from './price-writer';

/** The current price is read every 30 s, so it stays within its limit of 60 s with one failed run. */
export const QUOTE_INTERVAL_MS = 30 * 1000;

/**
 * Each series is checked for holes this often. The check reads the database only; the source is asked for a series
 * only when it has a hole (`seriesHoles`). Freshness comes from the current price, which extends every series.
 */
export const HISTORY_INTERVAL_MS = 10 * 60 * 1000;

/** A history job that the budget of the minute stopped runs again after this time. */
export const BUDGET_RETRY_MS = 60 * 1000;

/**
 * An empty series or a stale end the source had no points for is asked for again after this time. Bitcoin is asked
 * every `HISTORY_INTERVAL_MS`: it always trades, so the source has the points sooner.
 */
export const UNFILLED_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * A series whose request failed is asked for again after this time, which doubles with every further failure up to
 * `FAILED_RETRY_MAX_MS`; one of Bitcoin after `HISTORY_INTERVAL_MS`.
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

export const QUOTE_JOB = 'price-quotes';
export const historyJobName = (period: PricePeriod) => `price-history-${period}`;

type Client = Pick<HttpJsonClient, 'getJson'>;
type Writer = Pick<PriceWriter, 'sources' | 'saveQuotes' | 'series' | 'addPoints' | 'prune' | 'dropOtherSource'>;

/** What the price jobs use besides the source and the database. */
export type PriceJobTools = {
  /** Grants every history request but those of Bitcoin, which need no grant. */
  budget: RequestBudget;
  log: Pick<SyncLogger, 'warn'>;
  /** Runs a history job again after `afterMs`, before its next interval. */
  retry(job: string, afterMs: number): void;
  now?: () => number;
};

/** What the last request for a series left. */
type Asked = {
  /** The holes the source could not fill when it last answered; a failure leaves them as they are. */
  holes: ReadonlySet<string>;
  /** From when on an empty series and a stale end are asked for again. */
  again: number;
  /** Whether nothing is asked for before `again`, not even a new hole. */
  strict: boolean;
  /** Failed requests in a row. */
  failures: number;
};

/** What a series of Bitcoin with a hole waits for. */
type Rest = {
  /** When it may be asked for again. */
  until: number;
  /** Whether the source has not answered for one of its holes yet: the last request failed, or the hole is new. */
  open: boolean;
};

const lag = (now: number, sourceSeconds: number) => Math.max(0, now / 1000 - sourceSeconds);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isBitcoin = (source: PriceSource) => source.marketId === BITCOIN_MARKET_ID;

/**
 * The price jobs: the current prices of every asset in one request, which also extend the series of every period, and
 * one job per chart period that drops points older than the period and fills the holes of its series from the source,
 * Bitcoin first. The job state is that of Bitcoin: another coin that the source fails for or no longer lists keeps its
 * stored price, which grows old, is logged, and stops no other. A run for the other coins alone, while a hole of Bitcoin
 * waits for its next request, leaves the state as it is (`held`). The prices of Bitcoin are written in a transaction of
 * their own, so no row of another asset can undo them.
 */
export function priceJobs(config: PriceSyncConfig, client: Client, writer: Writer, tools: PriceJobTools): SyncJob[] {
  const now = tools.now ?? Date.now;
  const sourcesAsked = async () => {
    const sources = await writer.sources();
    return servesEveryCoin(config) ? sources : sources.filter(isBitcoin);
  };

  // What was logged last per asset without a price: each trouble once, not every 30 s.
  const reported = new Map<string, string>();
  const report = (sources: readonly PriceSource[], troubles: ReadonlyMap<string, string>) => {
    for (const { asset } of sources) {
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
  /** Stores the prices of the assets but Bitcoin together, and one by one when that fails: one stops no other. */
  const saveOthers = async (prices: readonly AssetQuotes[], troubles: Map<string, string>) => {
    if (prices.length === 0) {
      return;
    }
    try {
      await writer.saveQuotes(prices);
      batchError = null;
    } catch (failure) {
      if (batchError !== messageOf(failure)) {
        batchError = messageOf(failure);
        tools.log.warn('prices of the assets not stored together, storing them one by one', { error: batchError });
      }
      for (const price of prices) {
        try {
          await writer.saveQuotes([price]);
        } catch (error) {
          troubles.set(price.asset, messageOf(error));
        }
      }
    }
  };
  const quotes: SyncJob = {
    name: QUOTE_JOB,
    intervalMs: QUOTE_INTERVAL_MS,
    run: async () => {
      const sources = await sourcesAsked();
      const url = quoteUrlOf(
        config.quoteUrl,
        sources.map((source) => source.marketId),
      );
      const body = await client.getJson(url, config.access, QUOTE_MAX_BYTES);
      const troubles = new Map<string, string>();
      const bitcoin: AssetQuotes[] = [];
      const others: AssetQuotes[] = [];
      for (const source of sources) {
        const { asset, marketId } = source;
        try {
          const parsed = parseSimplePrice(body, marketId, !isBitcoin(source), now());
          if (!parsed) {
            troubles.set(asset, 'the price source has no price');
            continue;
          }
          // The writer takes a source time ahead of the database's clock as its now.
          (isBitcoin(source) ? bitcoin : others).push({ asset, quotes: parsed.quotes, sourceTime: parsed.sourceTime });
          if (parsed.missing.length > 0) {
            troubles.set(asset, `the price source has no price in ${parsed.missing.join(', ')}`);
          }
        } catch (error) {
          troubles.set(asset, messageOf(error));
        }
      }
      if (bitcoin.length > 0) {
        await writer.saveQuotes(bitcoin);
      }
      await saveOthers(others, troubles);
      report(sources, troubles);
      if (bitcoin.length === 0) {
        throw new Error('malformed price answer');
      }
      return { lagSeconds: lag(now(), Math.min(bitcoin[0].sourceTime.getTime(), now()) / 1000) };
    },
  };

  const asked = new Map<string, Asked>();
  /** The coins the source said it does not have: they are not asked for again before a restart. */
  const notFound = new Set<string>();
  /** Whether the source is asked for a series with `holes`. */
  const isDue = (key: string, holes: readonly string[]): boolean => {
    const last = asked.get(key);
    if (last?.strict && now() < last.again) {
      return false;
    }
    return holes.some((hole) => !last?.holes.has(hole) || (isAskedEveryRun(hole) && now() >= last.again));
  };
  /**
   * What keeps a series of Bitcoin with `holes` from its next request, or null when nothing does. A hole the source
   * answered for without filling it is no trouble of the job; one it has not answered for keeps the job from a success.
   */
  const bitcoinRest = (source: PriceSource, key: string, holes: readonly string[]): Rest | null => {
    const last = asked.get(key);
    if (!isBitcoin(source) || !last || now() >= last.again) {
      return null;
    }
    const isNew = holes.some((hole) => !last.holes.has(hole));
    if (!isNew && !holes.some(isAskedEveryRun)) {
      return null;
    }
    return { until: last.again, open: isNew || last.failures > 0 };
  };
  /**
   * How long a series rests after a request, after `failures` failed ones in a row. Each series of Bitcoin is asked for
   * at most once per interval, also when the budget of the others makes a job run more often: this bounds its requests.
   */
  const restMs = (source: PriceSource, failures: number): number => {
    if (isBitcoin(source)) {
      return HISTORY_INTERVAL_MS;
    }
    return failures === 0 ? UNFILLED_RETRY_MS : Math.min(FAILED_RETRY_MS * 2 ** (failures - 1), FAILED_RETRY_MAX_MS);
  };

  /**
   * One series: drops what is older than its period and fills its holes, when `request` grants it. Answers the time of
   * its newest point, or null without one, and the rest of a series of Bitcoin that kept it from being asked for.
   */
  async function syncSeries(
    source: PriceSource,
    currency: PriceCurrency,
    period: PricePeriod,
    request: () => Promise<boolean>,
  ): Promise<{ newest: number | null; rest: Rest | null }> {
    const { asset } = source;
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
    const holes = seriesHoles(points, period, nowSeconds);
    const rest = bitcoinRest(source, key, holes);
    if (!rest && !notFound.has(source.marketId) && isDue(key, holes) && (await request())) {
      try {
        const url = new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period], source.marketId));
        const answer = await client.getJson(url, config.access, HISTORY_MAX_BYTES);
        const chart = parseMarketChart(answer, !isBitcoin(source), now());
        if (chart.leftOut > 0) {
          const fields = { asset, currency, period, leftOut: chart.leftOut };
          tools.log.warn('malformed points of a price history left out', fields);
        }
        const added = missingPoints(points, chart.points, step, nowSeconds);
        await writer.addPoints(asset, currency, period, added, step);
        if (from !== null && added.length > 0) {
          // A point kept from before a stop is no longer the newest once the period is filled.
          await writer.prune(asset, currency, period, from, HOLE_STEPS * step);
          points = await writer.series(asset, currency, period);
        } else {
          points = mergeSeries(points, added);
        }
        // Holes the source could not fill either are asked for again only after a restart, or once they change; an
        // empty series and a stale end from `again` on.
        asked.set(key, {
          holes: new Set(seriesHoles(points, period, nowSeconds)),
          again: now() + restMs(source, 0),
          strict: isBitcoin(source),
          failures: 0,
        });
      } catch (error) {
        if (error instanceof CoinNotFoundError && !isBitcoin(source)) {
          // The jobs of the periods may learn it at the same time.
          if (!notFound.has(source.marketId)) {
            notFound.add(source.marketId);
            tools.log.warn('the price source has no history of an asset', { asset, error: error.message });
          }
        } else {
          const last = asked.get(key);
          const failures = (last?.failures ?? 0) + 1;
          asked.set(key, {
            holes: last?.holes ?? new Set(),
            again: now() + restMs(source, failures),
            strict: true,
            failures,
          });
          throw error;
        }
      }
    }
    return { newest: points.length > 0 ? points[points.length - 1].time : null, rest };
  }

  /** The periods whose last run was held: a hold is logged once, not on every run. */
  const holding = new Set<PricePeriod>();
  const history = PRICE_PERIODS.map((period): SyncJob => ({
    name: historyJobName(period),
    intervalMs: HISTORY_INTERVAL_MS,
    run: async () => {
      // Every currency is tried; one failing source answer does not keep the others' holes open.
      const failures: string[] = [];
      // The lag is that of the stalest currency: a series the source cannot fill shows in it.
      let stalest = Infinity;
      // The series of Bitcoin that this run found resting with a hole: the first to be asked for again, and whether
      // the source still owes an answer for one of them.
      let resumeAt = Infinity;
      let held = false;
      // Once refused, no further request of this run is asked for: the limits hold for all assets but Bitcoin.
      const left = { by: 'granted' as BudgetAnswer, assets: new Set<string>(), series: 0 };
      const request = (source: PriceSource) => async () => {
        if (isBitcoin(source)) {
          return true;
        }
        if (left.by === 'granted') {
          left.by = await tools.budget.take();
          if (left.by === 'granted') {
            return true;
          }
        }
        left.assets.add(source.asset);
        left.series += 1;
        return false;
      };
      for (const source of await sourcesAsked()) {
        for (const currency of PRICE_CURRENCIES) {
          try {
            const { newest, rest } = await syncSeries(source, currency, period, request(source));
            if (rest) {
              resumeAt = Math.min(resumeAt, rest.until);
              held ||= rest.open;
            }
            if (newest !== null && isBitcoin(source)) {
              stalest = Math.min(stalest, newest);
            }
          } catch (error) {
            if (isBitcoin(source)) {
              failures.push(`${currency}: ${messageOf(error)}`);
            } else {
              tools.log.warn('price history of an asset not synced', {
                asset: source.asset,
                currency,
                period,
                error: messageOf(error),
              });
            }
          }
        }
      }
      if (left.series > 0) {
        tools.log.warn('price history left out by the request budget', {
          period,
          budget: left.by,
          assets: left.assets.size,
          series: left.series,
        });
      }
      if (!held) {
        holding.delete(period);
      } else if (!holding.has(period)) {
        holding.add(period);
        tools.log.warn('price history of bitcoin waits for its next request', { period });
      }
      // The interval counts from this run, so without `resumeAt` Bitcoin would be asked for later than after its rest.
      const retryMs = Math.min(left.by === 'minute' ? BUDGET_RETRY_MS : Infinity, Math.max(0, resumeAt - now()));
      if (retryMs < Infinity) {
        tools.retry(historyJobName(period), retryMs);
      }
      if (failures.length > 0) {
        throw new Error(`price history ${period} not synced (${failures.join('; ')})`);
      }
      return {
        ...(stalest < Infinity ? { lagSeconds: lag(now(), stalest) } : {}),
        leftOut: left.series,
        ...(held ? { held } : {}),
      };
    },
  }));
  return [quotes, ...history];
}

/**
 * The prices part of the sync service. A configured price source is always the one asked. Without one, `dev` and `stg`
 * run the same jobs on the price simulator, whose prices are stored as simulated; `prd` and `loc` have no jobs and warn:
 * the price routes answer that no price is known while none is stored, and stored prices go stale.
 */
export const pricesModule: SyncModuleFactory = ({ env, config, db, log, trigger }) => {
  const prices = readPriceSyncConfig(env);
  const retry = (job: string, afterMs: number) => void setTimeout(() => trigger(job), afterMs).unref();
  if (prices) {
    const writer = new PriceWriter(db);
    return { jobs: priceJobs(prices, new HttpJsonClient(), writer, { budget: historyBudget(writer), log, retry }) };
  }
  if (SIMULATED_PRICE_ENVIRONMENTS.includes(config.environment)) {
    log.warn('prices are simulated: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
    const writer = new PriceWriter(db, true);
    const simulator = new PriceSimulator(() => writer.sources());
    return { jobs: priceJobs(SIMULATED_PRICE_CONFIG, simulator, writer, { budget: UNLIMITED, log, retry }) };
  }
  log.warn('price sync not configured: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
  return { jobs: [] };
};
