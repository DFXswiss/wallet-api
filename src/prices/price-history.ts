import { walletError } from '../common/wallet-error';

/** Fiat currencies of the chart, lower case as in the query string. */
export const PRICE_HISTORY_CURRENCIES = ['chf', 'eur', 'usd'] as const;
export type PriceHistoryCurrency = (typeof PRICE_HISTORY_CURRENCIES)[number];

/** Chart periods. `all` is the whole series the source has. */
export const PRICE_HISTORY_PERIODS = ['1d', '1w', '1m', '1y', 'all'] as const;
export type PriceHistoryPeriod = (typeof PRICE_HISTORY_PERIODS)[number];

/** Most points a history response carries, for prices and balances alike. */
export const MAX_HISTORY_POINTS = 120;

/** Largest source answer read. CoinGecko `days=max` (prices, market caps, volumes) stays well below this. */
export const PRICE_HISTORY_MAX_BYTES = 4 * 1024 * 1024;

/** The value that replaces `{days}` in `WALLET_PRICE_HISTORY_URL`. */
export const PERIOD_DAYS: Readonly<Record<PriceHistoryPeriod, string>> = Object.freeze({
  '1d': '1',
  '1w': '7',
  '1m': '30',
  '1y': '365',
  all: 'max',
});

/** Length of a period in seconds; `all` has no fixed length. */
export const PERIOD_SECONDS: Readonly<Record<PriceHistoryPeriod, number | null>> = Object.freeze({
  '1d': 24 * 60 * 60,
  '1w': 7 * 24 * 60 * 60,
  '1m': 30 * 24 * 60 * 60,
  '1y': 365 * 24 * 60 * 60,
  all: null,
});

/**
 * How long one (currency, period) series is cached in this process, and the `max-age` the CDN may keep it. Short
 * periods move visibly within minutes; from one month on, the source's points are hours or days apart.
 */
export const PERIOD_TTL_MS: Readonly<Record<PriceHistoryPeriod, number>> = Object.freeze({
  '1d': 5 * 60 * 1000,
  '1w': 15 * 60 * 1000,
  '1m': 60 * 60 * 1000,
  '1y': 60 * 60 * 1000,
  all: 60 * 60 * 1000,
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
 * Fills `{currency}` and `{days}` into the configured template. Both placeholders must be present: a template without
 * them would answer the same series for every currency or period. Throws 503 `PriceSourceNotConfigured`.
 */
export function fillHistoryTemplate(
  template: string | undefined,
  currency: PriceHistoryCurrency,
  days: string,
): string {
  const trimmed = template?.trim();
  if (!trimmed || !trimmed.includes('{currency}') || !trimmed.includes('{days}')) {
    throw walletError(503, 'PriceSourceNotConfigured');
  }
  return trimmed.split('{currency}').join(currency).split('{days}').join(days);
}

function malformed(): never {
  throw walletError(502, 'OutboundRequestFailed');
}

/**
 * Parses a CoinGecko `market_chart` answer, `{ "prices": [[<unix ms>, <price>], ...] }`, into points in Unix seconds,
 * oldest first, one per second (the later entry wins). Any malformed entry, a price that is not a positive finite
 * number, or an empty series answers 502 `OutboundRequestFailed`: no partial series is returned.
 */
export function parseMarketChart(body: unknown): PricePoint[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    malformed();
  }
  const prices = (body as Record<string, unknown>).prices;
  if (!Array.isArray(prices) || prices.length === 0) {
    malformed();
  }
  const bySecond = new Map<number, number>();
  for (const entry of prices) {
    if (!Array.isArray(entry) || entry.length < 2) {
      malformed();
    }
    const [ms, price] = entry as unknown[];
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
      malformed();
    }
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
      malformed();
    }
    bySecond.set(Math.floor(ms / 1000), price);
  }
  return [...bySecond.entries()].sort((a, b) => a[0] - b[0]).map(([time, price]) => ({ time, price }));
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
