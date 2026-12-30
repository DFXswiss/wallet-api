import { PricePoint } from '../src/prices/price-history';
import { PriceHistoryService } from '../src/prices/price-history.service';
import {
  ContractQuoteRow,
  PriceQuoteRow,
  PriceSeriesRows,
  PriceSourceRow,
  PriceStore,
} from '../src/prices/price.store';

/** `count` points `stepSeconds` apart from `startSeconds`, prices 100, 101, …. */
export function pricePoints(count: number, startSeconds = 1_700_000_000, stepSeconds = 300): PricePoint[] {
  return Array.from({ length: count }, (_, index) => ({
    time: startSeconds + index * stepSeconds,
    price: 100 + index,
  }));
}

/** A PriceStore stub: `series` answers the given rows (or null), `quotes` the given quotes. */
export function priceStore(series: PriceSeriesRows | null = null, quotes: PriceQuoteRow[] = []) {
  return {
    series: jest.fn(async () => series),
    quotes: jest.fn(async () => quotes),
  };
}

/** A PriceStore stub for the prices of one asset with the source `source` (null: not listed). */
export function assetStore(
  source: Partial<PriceSourceRow> | null,
  rows: { quotes?: PriceQuoteRow[]; series?: PriceSeriesRows; contract?: ContractQuoteRow } = {},
) {
  const listed = { priceAsset: 'ETH', source: 'market', quoteAsset: null, testValue: false, ...source };
  return {
    ...priceStore(rows.series ?? null, rows.quotes),
    source: jest.fn(async () => (source === null ? null : listed)),
    contractQuote: jest.fn(async () => rows.contract ?? null),
  };
}

export function historyService(store: ReturnType<typeof priceStore>): PriceHistoryService {
  return new PriceHistoryService(store as unknown as PriceStore);
}
