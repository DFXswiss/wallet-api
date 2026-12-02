import { PRICE_CURRENCIES, PriceCurrency } from '../../prices/price-periods';

export type Quote = { currency: PriceCurrency; price: number };

export type ParsedQuotes = {
  quotes: Quote[];
  /** `last_updated_at` of the source, when it sent one. */
  sourceTime: Date | null;
};

export type SeriesPoint = {
  /** Unix seconds. */
  time: number;
  price: number;
};

function malformed(what: string): never {
  throw new Error(`malformed ${what}`);
}

function isPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * A CoinGecko `simple/price` answer for `bitcoin`: `{ "bitcoin": { "chf": 72514.31, ..., "last_updated_at": 1764288000 } }`.
 * Keeps the currencies of the wallet that the answer has; at least one is required. A known currency with a value that
 * is not a positive number makes the whole answer malformed, so no half-checked price is stored.
 */
export function parseSimplePrice(body: unknown): ParsedQuotes {
  const coin =
    body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).bitcoin : undefined;
  if (!coin || typeof coin !== 'object' || Array.isArray(coin)) {
    malformed('price answer');
  }
  const record = coin as Record<string, unknown>;
  const quotes: Quote[] = [];
  for (const currency of PRICE_CURRENCIES) {
    if (!Object.hasOwn(record, currency)) {
      continue;
    }
    const price = record[currency];
    if (!isPrice(price)) {
      malformed('price answer');
    }
    quotes.push({ currency, price });
  }
  if (quotes.length === 0) {
    malformed('price answer');
  }
  const updated = record.last_updated_at;
  let sourceTime: Date | null = null;
  if (updated !== undefined) {
    if (typeof updated !== 'number' || !Number.isFinite(updated) || updated <= 0) {
      malformed('price answer');
    }
    sourceTime = new Date(updated * 1000);
  }
  return { quotes, sourceTime };
}

/**
 * A CoinGecko `market_chart` answer, `{ "prices": [[<unix ms>, <price>], ...] }`, as points in Unix seconds, oldest
 * first, one per second (the later entry wins). Any malformed entry, a price that is not a positive finite number, or
 * an empty series makes the whole answer malformed: no partial series is stored.
 */
export function parseMarketChart(body: unknown): SeriesPoint[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    malformed('price history');
  }
  const prices = (body as Record<string, unknown>).prices;
  if (!Array.isArray(prices) || prices.length === 0) {
    malformed('price history');
  }
  const bySecond = new Map<number, number>();
  for (const entry of prices) {
    if (!Array.isArray(entry) || entry.length < 2) {
      malformed('price history');
    }
    const [ms, price] = entry as unknown[];
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || !isPrice(price)) {
      malformed('price history');
    }
    bySecond.set(Math.floor(ms / 1000), price);
  }
  return [...bySecond.entries()].sort((a, b) => a[0] - b[0]).map(([time, price]) => ({ time, price }));
}
