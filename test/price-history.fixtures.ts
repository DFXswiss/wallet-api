import { ConfigService } from '@nestjs/config';
import { PriceHistoryService } from '../src/prices/price-history.service';
import { SafeFetchService } from '../src/outbound/safe-fetch.service';
import { isolatedConfig } from './bitcoin-fixtures';

export const HISTORY_TEMPLATE = 'https://prices.example.com/market_chart?vs_currency={currency}&days={days}';
export const PRICE_HOSTS = 'prices.example.com';

/** A CoinGecko `market_chart` body with `count` points `stepSeconds` apart from `startSeconds`, prices 100, 101, …. */
export function marketChart(count: number, startSeconds = 1_700_000_000, stepSeconds = 300) {
  const prices = Array.from({ length: count }, (_, index) => {
    const ms = (startSeconds + index * stepSeconds) * 1000;
    return [ms, 100 + index];
  });
  return { prices, market_caps: [], total_volumes: [] };
}

export function historyConfig(values: Record<string, string | undefined> = {}): ConfigService {
  return isolatedConfig({ WALLET_PRICE_HISTORY_URL: HISTORY_TEMPLATE, WALLET_PRICE_HOSTS: PRICE_HOSTS, ...values });
}

/** A PriceHistoryService whose SafeFetchService is replaced by `fetchJson`. */
export function historyService(fetchJson: jest.Mock, values: Record<string, string | undefined> = {}) {
  return new PriceHistoryService(historyConfig(values), { fetchJson } as unknown as SafeFetchService);
}
