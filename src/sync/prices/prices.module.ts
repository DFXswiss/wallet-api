import { PRICE_CURRENCIES, PRICE_PERIODS, PricePeriod } from '../../prices/price-periods';
import type { SyncJob } from '../job-runner';
import type { SyncModuleFactory } from '../sync-app';
import { HttpJsonClient } from './http-json';
import { PriceSyncConfig, historyUrl, readPriceSyncConfig } from './price-config';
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
import { PriceWriter } from './price-writer';

/** The current price is read every 30 s, so it stays within its limit of 60 s with one failed run. */
export const QUOTE_INTERVAL_MS = 30 * 1000;

/**
 * Each series is checked for holes this often. The check reads the database only; the source is asked for a series
 * only when it has a hole (`seriesHoles`). Freshness comes from the current price, which extends every series.
 */
export const HISTORY_INTERVAL_MS = 10 * 60 * 1000;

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
type Writer = Pick<PriceWriter, 'saveQuotes' | 'series' | 'addPoints' | 'prune'>;

const lag = (now: number, sourceSeconds: number) => Math.max(0, now / 1000 - sourceSeconds);

/**
 * The price jobs: the current price, which also extends the series of every period, and one job per chart period that
 * drops points older than the period and fills the holes of its series from the source.
 */
export function priceJobs(
  config: PriceSyncConfig,
  client: Client,
  writer: Writer,
  now: () => number = Date.now,
): SyncJob[] {
  const quotes: SyncJob = {
    name: QUOTE_JOB,
    intervalMs: QUOTE_INTERVAL_MS,
    run: async () => {
      const parsed = parseSimplePrice(await client.getJson(config.quoteUrl, config.access, QUOTE_MAX_BYTES));
      // The writer takes a source time ahead of the database's clock as its now.
      const sourceTime = parsed.sourceTime ?? new Date(now());
      await writer.saveQuotes(parsed.quotes, sourceTime);
      return { lagSeconds: lag(now(), Math.min(sourceTime.getTime(), now()) / 1000) };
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
            await writer.prune(currency, period, from, HOLE_STEPS * PERIOD_STEP_SECONDS[period]);
          }
          let points = await writer.series(currency, period);
          const holes = seriesHoles(points, period, nowSeconds);
          const known = unfillable.get(`${currency}/${period}`);
          if (holes.some((hole) => isAskedEveryRun(hole) || !known?.has(hole))) {
            const url = new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period]));
            const source = parseMarketChart(await client.getJson(url, config.access, HISTORY_MAX_BYTES));
            const added = missingPoints(points, source, PERIOD_STEP_SECONDS[period], nowSeconds);
            await writer.addPoints(currency, period, added, PERIOD_STEP_SECONDS[period]);
            if (from !== null && added.length > 0) {
              // A point kept from before a stop is no longer the newest once the period is filled.
              await writer.prune(currency, period, from, HOLE_STEPS * PERIOD_STEP_SECONDS[period]);
              points = await writer.series(currency, period);
            } else {
              points = mergeSeries(points, added);
            }
            unfillable.set(`${currency}/${period}`, new Set(seriesHoles(points, period, nowSeconds)));
          }
          if (points.length > 0) {
            stalest = Math.min(stalest, points[points.length - 1].time);
          }
        } catch (error) {
          failures.push(`${currency}: ${error instanceof Error ? error.message : String(error)}`);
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
 * the price routes answer 503 `PricesNotSynced` while no price is stored, and stored prices go stale.
 */
export const pricesModule: SyncModuleFactory = ({ env, config, db, log }) => {
  const prices = readPriceSyncConfig(env);
  if (prices) {
    return { jobs: priceJobs(prices, new HttpJsonClient(), new PriceWriter(db)) };
  }
  if (SIMULATED_PRICE_ENVIRONMENTS.includes(config.environment)) {
    log.warn('prices are simulated: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
    return { jobs: priceJobs(SIMULATED_PRICE_CONFIG, new PriceSimulator(), new PriceWriter(db, true)) };
  }
  log.warn('price sync not configured: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
  return { jobs: [] };
};
