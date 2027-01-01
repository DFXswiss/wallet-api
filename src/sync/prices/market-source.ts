import { PRICE_ASSET, PriceCurrency, PricePeriod } from '../../prices/price-periods';
import type { SyncLogger } from '../logger';
import type { HttpJsonClient } from './http-json';
import { PriceSyncConfig, historyUrl, quoteUrlOf } from './price-config';
import { ParsedChart, parseMarketChart } from './price-parsers';
import type { PriceSource } from './price-writer';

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

/** The source of the market prices: CoinGecko, or the simulator in its place. */
export type MarketSource = { config: PriceSyncConfig; client: Pick<HttpJsonClient, 'getJson'> };

/** The current prices of the coins, in one request; `parseSimplePrice` reads the answer. */
export function askQuotes({ config, client }: MarketSource, marketIds: readonly string[]): Promise<unknown> {
  return client.getJson(quoteUrlOf(config.quoteUrl, marketIds), config.access, QUOTE_MAX_BYTES);
}

/** The history of one coin. An answer of Bitcoin must be whole; of another coin malformed points are left out and logged. */
export async function askChart(
  { config, client }: MarketSource,
  { asset, marketId }: Pick<PriceSource, 'asset' | 'marketId'>,
  currency: PriceCurrency,
  period: PricePeriod,
  log: Pick<SyncLogger, 'warn'>,
  now: () => number,
): Promise<ParsedChart> {
  const url = new URL(historyUrl(config.historyTemplate, currency, HISTORY_DAYS[period], marketId));
  const body = await client.getJson(url, config.access, HISTORY_MAX_BYTES);
  const chart = parseMarketChart(body, asset !== PRICE_ASSET, now());
  if (chart.leftOut > 0) {
    const fields = { asset, currency, period, leftOut: chart.leftOut };
    log.warn('malformed points of a price history left out', fields);
  }
  return chart;
}
