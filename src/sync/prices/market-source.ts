import { PRICE_ASSET, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import type { SyncLogger } from '../logger';
import { HttpJsonClient, StaleAnswerError } from './http-json';
import { PriceSyncConfig, historyUrl, quoteUrlOf } from './price-config';
import { ParsedChart, parseMarketChart } from './price-parsers';
import type { PriceSource } from './price-writer';
import { ReadStatus, SourceRequests, recorded } from './source-requests';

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
  client: SourceClient;
  requests: SourceRequests;
};

/**
 * What answers a request to the source. `getAnswer` also says where the answer comes from; a client without it (the
 * simulator, which answers in the process) has no cache, and each of its answers is fresh.
 */
export type SourceClient = Pick<HttpJsonClient, 'getJson'> & Partial<Pick<HttpJsonClient, 'getAnswer'>>;

/** An answer that was read, and whether the source gave it to this request (`fresh`) or the cache of the proxy did. */
export type ReadAnswer = { body: unknown; cache: ReadStatus };

/**
 * An answer of the source for the current prices, with the time of the database it counts as read at: for a fresh one
 * the time it came, for a hit the time of the read that filled the cache, and null for a hit whose read this service
 * did not note (`SourceRequests.answered`). Such a hit has `filledAfter`, a time the cache was certainly filled after
 * (`recorded`).
 */
export type QuotesAnswer = ReadAnswer & { readAt: Date | null; filledAfter?: Date };

/** An answer the source gave to the request itself, which therefore has the time it was read at. */
export type FreshAnswer = ReadAnswer & { readAt: Date };

/**
 * One request to the source. A stale copy, which the price proxy answers with HTTP 200 while the source fails, is no
 * answer of the source: it is an error, like the failure it stands for, and nothing is read from it.
 */
export async function readSource(
  { config, client }: Pick<MarketSource, 'config' | 'client'>,
  url: URL,
  maxBytes: number,
): Promise<ReadAnswer> {
  if (!client.getAnswer) {
    return { body: await client.getJson(url, config.access, maxBytes), cache: 'fresh' };
  }
  const { body, cache } = await client.getAnswer(url, config.access, maxBytes);
  if (cache === 'stale') {
    throw new StaleAnswerError(url.hostname);
  }
  return { body, cache };
}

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
export async function askQuotes(market: MarketSource, marketIds: readonly string[]): Promise<QuotesAnswer> {
  const { config, requests } = market;
  const url = quotesUrl(config, marketIds);
  return recorded(requests, await requests.begin(url), () => readSource(market, url, QUOTE_MAX_BYTES));
}

/**
 * The history of one coin, in one recorded request. A hit is read like a fresh answer: a point of the past is stored
 * for its own time and counts as synced at that time (`PriceWriter.addPoints`), so no read of it renews anything.
 */
export async function askChart(
  market: MarketSource,
  { asset, marketId }: Pick<PriceSource, 'asset' | 'marketId'>,
  currency: PriceCurrency,
  period: PricePeriod,
  log: Pick<SyncLogger, 'warn'>,
  now: () => number,
): Promise<ParsedChart> {
  const { config, requests } = market;
  const url = chartUrl(config, marketId, currency, period);
  const { body } = await recorded(requests, await requests.begin(url), () =>
    readSource(market, url, HISTORY_MAX_BYTES),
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
