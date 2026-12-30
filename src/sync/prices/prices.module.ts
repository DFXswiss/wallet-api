import { PRICE_CURRENCIES, PRICE_PERIODS, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncModuleFactory } from '../sync-app';
import { HistoryBudget, RequestBudget, UNLIMITED } from './history-budget';
import { HttpJsonClient } from './http-json';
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
 * An empty series or a stale end the source had no points for is asked for again after this time. Bitcoin is asked on
 * every run: it always trades, so the source has the points sooner.
 */
export const UNFILLED_RETRY_MS = 24 * 60 * 60 * 1000;

/** The holes of a series whose request failed are asked for again after this time; those of Bitcoin on the next run. */
export const FAILED_RETRY_MS = 60 * 60 * 1000;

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
type Writer = Pick<PriceWriter, 'sources' | 'saveQuotes' | 'series' | 'addPoints' | 'prune'>;

/** What the price jobs use besides the source and the database. */
export type PriceJobTools = {
  /** Grants every history request. */
  budget: RequestBudget;
  log: Pick<SyncLogger, 'warn'>;
  /** Runs a history job again once the budget of the minute is free. */
  retry(job: string): void;
  now?: () => number;
};

/** The holes a series had when the source was asked last, and from when on they are asked for again. */
type Asked = { holes: ReadonlySet<string>; again: number; failed: boolean };

const lag = (now: number, sourceSeconds: number) => Math.max(0, now / 1000 - sourceSeconds);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isBitcoin = (source: PriceSource) => source.marketId === BITCOIN_MARKET_ID;

/**
 * The price jobs: the current prices of every asset in one request, which also extend the series of every period, and
 * one job per chart period that drops points older than the period and fills the holes of its series from the source,
 * Bitcoin first. The job state is that of Bitcoin: another coin that the source fails for or no longer lists keeps its
 * stored price, which grows old, is logged, and stops no other.
 */
export function priceJobs(config: PriceSyncConfig, client: Client, writer: Writer, tools: PriceJobTools): SyncJob[] {
  const now = tools.now ?? Date.now;
  const sourcesAsked = async () => {
    const sources = await writer.sources();
    return servesEveryCoin(config) ? sources : sources.filter(isBitcoin);
  };

  // What was logged last per asset without a price: each trouble once, not every 30 s.
  const reported = new Map<string, string>();
  const report = (asset: string, trouble: string) => {
    if (reported.get(asset) !== trouble) {
      reported.set(asset, trouble);
      tools.log.warn('no current price of an asset', { asset, error: trouble });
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
      const prices: AssetQuotes[] = [];
      let bitcoinTime: number | null = null;
      for (const source of sources) {
        try {
          const parsed = parseSimplePrice(body, source.marketId);
          if (!parsed) {
            report(source.asset, 'the price source has no price');
            continue;
          }
          // The writer takes a source time ahead of the database's clock as its now.
          const sourceTime = parsed.sourceTime ?? new Date(now());
          prices.push({ asset: source.asset, quotes: parsed.quotes, sourceTime });
          reported.delete(source.asset);
          if (isBitcoin(source)) {
            bitcoinTime = sourceTime.getTime();
          }
        } catch (error) {
          report(source.asset, messageOf(error));
        }
      }
      if (prices.length > 0) {
        await writer.saveQuotes(prices);
      }
      if (bitcoinTime === null) {
        throw new Error('malformed price answer');
      }
      return { lagSeconds: lag(now(), Math.min(bitcoinTime, now()) / 1000) };
    },
  };

  const asked = new Map<string, Asked>();
  /** Whether the source is asked for a series with `holes`. */
  const isDue = (key: string, holes: readonly string[]): boolean => {
    const last = asked.get(key);
    return holes.some(
      (hole) => !last?.holes.has(hole) || ((last.failed || isAskedEveryRun(hole)) && now() >= last.again),
    );
  };

  /**
   * One series: drops what is older than its period and fills its holes, when `request` grants it. Answers the time of
   * its newest point, or null without one.
   */
  async function syncSeries(
    source: PriceSource,
    currency: PriceCurrency,
    period: PricePeriod,
    request: () => Promise<boolean>,
  ): Promise<number | null> {
    const { asset } = source;
    const key = `${asset}/${currency}/${period}`;
    const step = PERIOD_STEP_SECONDS[period];
    const nowSeconds = Math.floor(now() / 1000);
    const from = keepFrom(period, nowSeconds);
    if (from !== null) {
      await writer.prune(asset, currency, period, from, HOLE_STEPS * step);
    }
    let points = await writer.series(asset, currency, period);
    const holes = seriesHoles(points, period, nowSeconds);
    if (isDue(key, holes) && (await request())) {
      try {
        const url = new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period], source.marketId));
        const answer = await client.getJson(url, config.access, HISTORY_MAX_BYTES);
        const added = missingPoints(points, parseMarketChart(answer, !isBitcoin(source)), step, nowSeconds);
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
          again: isBitcoin(source) ? 0 : now() + UNFILLED_RETRY_MS,
          failed: false,
        });
      } catch (error) {
        if (!isBitcoin(source)) {
          asked.set(key, { holes: new Set(holes), again: now() + FAILED_RETRY_MS, failed: true });
        }
        throw error;
      }
    }
    return points.length > 0 ? points[points.length - 1].time : null;
  }

  const history = PRICE_PERIODS.map((period): SyncJob => ({
    name: historyJobName(period),
    intervalMs: HISTORY_INTERVAL_MS,
    run: async () => {
      // Every currency is tried; one failing source answer does not keep the others' holes open.
      const failures: string[] = [];
      // The lag is that of the stalest currency: a series the source cannot fill shows in it.
      let stalest = Infinity;
      // Once refused, no further request of this run is asked for: the limits hold for all assets.
      let refused = false;
      const request = (source: PriceSource) => async () => {
        const answer = refused ? 'day' : await tools.budget.take(isBitcoin(source));
        if (answer === 'minute') {
          tools.retry(historyJobName(period));
        }
        refused = answer !== 'granted';
        return !refused;
      };
      for (const source of await sourcesAsked()) {
        for (const currency of PRICE_CURRENCIES) {
          try {
            const newest = await syncSeries(source, currency, period, request(source));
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
      if (failures.length > 0) {
        throw new Error(`price history ${period} not synced (${failures.join('; ')})`);
      }
      return stalest < Infinity ? { lagSeconds: lag(now(), stalest) } : {};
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
  const retry = (job: string) => void setTimeout(() => trigger(job), BUDGET_RETRY_MS).unref();
  if (prices) {
    const writer = new PriceWriter(db);
    return { jobs: priceJobs(prices, new HttpJsonClient(), writer, { budget: new HistoryBudget(writer), log, retry }) };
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
