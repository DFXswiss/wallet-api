import { PRICE_CURRENCIES, PRICE_PERIODS, PricePeriod } from '../../prices/price-periods';
import type { SyncJob } from '../job-runner';
import type { SyncModuleFactory } from '../sync-app';
import { HttpJsonClient } from './http-json';
import { PriceSyncConfig, historyUrl, readPriceSyncConfig } from './price-config';
import { parseMarketChart, parseSimplePrice } from './price-parsers';
import { PriceWriter } from './price-writer';

/** The current price is read every 30 s, so it stays within its limit of 60 s with one failed run. */
export const QUOTE_INTERVAL_MS = 30 * 1000;

/** Each series is read at least twice within its freshness limit (src/prices/price-periods.ts). */
export const HISTORY_INTERVAL_MS: Readonly<Record<PricePeriod, number>> = Object.freeze({
  '1d': 2 * 60 * 1000,
  '1w': 5 * 60 * 1000,
  '1m': 20 * 60 * 1000,
  '1y': 20 * 60 * 1000,
  all: 20 * 60 * 1000,
});

/** The value of `{days}` per period. */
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
type Writer = Pick<PriceWriter, 'saveQuotes' | 'replaceSeries'>;

const lag = (now: number, sourceSeconds: number) => Math.max(0, now / 1000 - sourceSeconds);

/** The price jobs: the current price, and one job per chart period for the series of every currency. */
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
      const parsed = parseSimplePrice(await client.getJson(config.quoteUrl, config.hosts, QUOTE_MAX_BYTES));
      const sourceTime = parsed.sourceTime ?? new Date(now());
      await writer.saveQuotes(parsed.quotes, sourceTime);
      return { lagSeconds: lag(now(), sourceTime.getTime() / 1000) };
    },
  };
  const history = PRICE_PERIODS.map((period): SyncJob => ({
    name: historyJobName(period),
    intervalMs: HISTORY_INTERVAL_MS[period],
    run: async () => {
      // Every currency is tried; one failing source answer does not keep the others stale.
      const failures: string[] = [];
      let newest = 0;
      for (const currency of PRICE_CURRENCIES) {
        try {
          const url = new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period]));
          const points = parseMarketChart(await client.getJson(url, config.hosts, HISTORY_MAX_BYTES));
          await writer.replaceSeries(currency, period, points);
          newest = Math.max(newest, points[points.length - 1].time);
        } catch (error) {
          failures.push(`${currency}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (failures.length > 0) {
        throw new Error(`price history ${period} not synced (${failures.join('; ')})`);
      }
      return { lagSeconds: lag(now(), newest) };
    },
  }));
  return [quotes, ...history];
}

/**
 * The prices part of the sync service. Without a price source it has no jobs, except on `prd`, where it refuses to
 * start: the wallet's prices come from nowhere else.
 */
export const pricesModule: SyncModuleFactory = ({ env, config, db, log }) => {
  const prices = readPriceSyncConfig(env);
  if (!prices) {
    if (config.environment === 'prd') {
      throw new Error('WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are required on prd');
    }
    log.warn('price sync not configured: WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL are unset');
    return { jobs: [] };
  }
  return { jobs: priceJobs(prices, new HttpJsonClient(), new PriceWriter(db)) };
};
