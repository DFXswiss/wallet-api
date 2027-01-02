import { PRICE_ASSET, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import type { SyncLogger } from '../logger';
import type { HttpJsonClient } from './http-json';
import { PriceSyncConfig, historyUrl, quoteUrlOf } from './price-config';
import { ParsedChart, parseMarketChart } from './price-parsers';
import type { PriceSource } from './price-writer';
import { SourceRequests, recorded } from './source-requests';

/** The value of `{days}` per period, asked when a series has a hole or is reloaded. */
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

/**
 * The source of the market prices: CoinGecko, or the simulator in its place. `requests` is the record every request is
 * noted in, for all jobs and instances together (`SourceRequests`).
 */
export type MarketSource = {
  config: PriceSyncConfig;
  client: Pick<HttpJsonClient, 'getJson'>;
  requests: SourceRequests;
};

/** An answer of the source for the current prices, with the time of the database at which it was read. */
export type QuotesAnswer = { body: unknown; readAt: Date };

/** The URL of the current prices of the coins. */
export const quotesUrl = (config: PriceSyncConfig, marketIds: readonly string[]): URL =>
  quoteUrlOf(config.quoteUrl, marketIds);

/** The URL of the history of one coin. */
export const chartUrl = (
  config: PriceSyncConfig,
  marketId: string,
  currency: PriceCurrency,
  period: PricePeriod,
): URL => new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period], marketId));

/**
 * The current prices of the coins, in one request; `parseSimplePrice` reads the answer. The request is recorded, and the
 * answer carries the time it was read at.
 */
export async function askQuotes(
  { config, client, requests }: MarketSource,
  marketIds: readonly string[],
): Promise<QuotesAnswer> {
  const url = quotesUrl(config, marketIds);
  return recorded(requests, await requests.begin(url), () => client.getJson(url, config.access, QUOTE_MAX_BYTES));
}

/** The history of one coin, in one recorded request. */
export async function askChart(
  { config, client, requests }: MarketSource,
  { asset, marketId }: Pick<PriceSource, 'asset' | 'marketId'>,
  currency: PriceCurrency,
  period: PricePeriod,
  log: Pick<SyncLogger, 'warn'>,
  now: () => number,
): Promise<ParsedChart> {
  const url = chartUrl(config, marketId, currency, period);
  const { body } = await recorded(requests, await requests.begin(url), () =>
    client.getJson(url, config.access, HISTORY_MAX_BYTES),
  );
  return readChart(body, asset, currency, period, log, now);
}

/** Reads a history. An answer of Bitcoin must be whole; of another coin malformed points are left out and logged. */
export function readChart(
  body: unknown,
  asset: string,
  currency: PriceCurrency,
  period: PricePeriod,
  log: Pick<SyncLogger, 'warn'>,
  now: () => number,
): ParsedChart {
  const chart = parseMarketChart(body, asset !== PRICE_ASSET, now());
  if (chart.leftOut > 0) {
    const fields = { asset, currency, period, leftOut: chart.leftOut };
    log.warn('malformed points of a price history left out', fields);
  }
  return chart;
}
