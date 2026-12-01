import { walletError } from '../common/wallet-error';
import { PRICE_CURRENCIES, PRICE_PERIODS, PriceCurrency, PricePeriod } from './price-periods';

/** Fiat currencies of the chart, lower case as in the query string. */
export const PRICE_HISTORY_CURRENCIES = PRICE_CURRENCIES;
export type PriceHistoryCurrency = PriceCurrency;

/** Chart periods. `all` is the whole series the source has. */
export const PRICE_HISTORY_PERIODS = PRICE_PERIODS;
export type PriceHistoryPeriod = PricePeriod;

/** Most points a history response carries, for prices and balances alike. */
export const MAX_HISTORY_POINTS = 120;

/** Length of a period in seconds; `all` has no fixed length. */
export const PERIOD_SECONDS: Readonly<Record<PriceHistoryPeriod, number | null>> = Object.freeze({
  '1d': 24 * 60 * 60,
  '1w': 7 * 24 * 60 * 60,
  '1m': 30 * 24 * 60 * 60,
  '1y': 365 * 24 * 60 * 60,
  all: null,
});

export type PricePoint = {
  /** Unix seconds. */
  time: number;
  price: number;
};

/** Exactly `chf`, `eur`, or `usd`. Throws 400 `CurrencyInvalid`. */
export function parseCurrency(raw: unknown): PriceHistoryCurrency {
  if (typeof raw !== 'string' || !(PRICE_HISTORY_CURRENCIES as readonly string[]).includes(raw)) {
    throw walletError(400, 'CurrencyInvalid');
  }
  return raw as PriceHistoryCurrency;
}

/** Exactly `1d`, `1w`, `1m`, `1y`, or `all`. Throws 400 `PeriodInvalid`. */
export function parsePeriod(raw: unknown): PriceHistoryPeriod {
  if (typeof raw !== 'string' || !(PRICE_HISTORY_PERIODS as readonly string[]).includes(raw)) {
    throw walletError(400, 'PeriodInvalid');
  }
  return raw as PriceHistoryPeriod;
}

/**
 * Keeps at most `max` items, evenly spaced by index, always with the first and the last item. Deterministic, so the
 * same series gives the same points on every instance.
 */
export function downsample<T>(items: readonly T[], max: number = MAX_HISTORY_POINTS): T[] {
  if (items.length <= max) {
    return [...items];
  }
  if (max <= 1) {
    return items.length > 0 ? [items[items.length - 1]] : [];
  }
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => items[Math.round(index * step)]);
}

/**
 * The price at `time`: the last point at or before it, or the first point when `time` is older than the series.
 * `points` must be sorted oldest first and not empty.
 */
export function priceAt(points: readonly PricePoint[], time: number): number {
  let low = 0;
  let high = points.length - 1;
  if (time < points[0].time) {
    return points[0].price;
  }
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (points[middle].time <= time) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return points[low].price;
}
