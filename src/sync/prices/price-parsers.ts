import { PRICE_CURRENCIES, PriceCurrency } from '../../prices/price-periods';

export type Quote = { currency: PriceCurrency; price: number };

export type ParsedQuotes = {
  quotes: Quote[];
  /** `last_updated_at` of the source. */
  sourceTime: Date;
  /** The currencies of the wallet the source has no price in. */
  missing: PriceCurrency[];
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first block of Bitcoin, Unix seconds: no price of a coin is older. */
export const SOURCE_TIME_MIN = 1_231_006_505;

/**
 * How far a source time may be ahead of this clock, in seconds: the clocks may differ, and the writer takes such a time
 * as its now. Anything later is no time of a price.
 */
export const SOURCE_TIME_AHEAD = 60 * 60;

const isSourceTime = (value: unknown, nowMs: number): value is number =>
  typeof value === 'number' && value >= SOURCE_TIME_MIN && value <= nowMs / 1000 + SOURCE_TIME_AHEAD;

/**
 * The prices of the coin `marketId` in a CoinGecko `simple/price` answer, which has one entry per coin asked:
 * `{ "bitcoin": { "chf": 72514.31, ..., "last_updated_at": 1764288000 }, "ethereum": { ... } }`. Null when the answer
 * has no price of the coin: no entry, or no currency of the wallet with a price in it. A currency with a value that is
 * not a positive number makes the prices of this coin malformed, so no half-checked price is stored; with `mayBeNull`,
 * for a coin the source may have no price of, a null is a missing price instead. A price without the time the jobs ask
 * for (`quoteUrlOf`), or with one no price can have, is malformed as well: the time of the request would make an old
 * price look current, and the database refuses a time out of its range together with everything written beside it.
 */
export function parseSimplePrice(
  body: unknown,
  marketId: string,
  mayBeNull = false,
  nowMs: number = Date.now(),
): ParsedQuotes | null {
  if (!isRecord(body)) {
    malformed('price answer');
  }
  if (!Object.hasOwn(body, marketId)) {
    return null;
  }
  const record = body[marketId];
  if (!isRecord(record)) {
    malformed('price answer');
  }
  const quotes: Quote[] = [];
  const missing: PriceCurrency[] = [];
  for (const currency of PRICE_CURRENCIES) {
    if (!Object.hasOwn(record, currency) || (mayBeNull && record[currency] === null)) {
      missing.push(currency);
      continue;
    }
    const price = record[currency];
    if (!isPrice(price)) {
      malformed('price answer');
    }
    quotes.push({ currency, price });
  }
  if (quotes.length === 0) {
    return null;
  }
  const updated = record.last_updated_at;
  if (!isSourceTime(updated, nowMs)) {
    malformed('price answer: no valid source time');
  }
  return { quotes, sourceTime: new Date(updated * 1000), missing };
}

/**
 * A CoinGecko `market_chart` answer, `{ "prices": [[<unix ms>, <price>], ...] }`, as points in Unix seconds, oldest
 * first, one per second (the later entry wins). Any malformed entry or a price that is not a positive finite number
 * makes the whole answer malformed: no partial series is stored. So does an empty series, unless `mayBeEmpty`: the
 * source has no points of a coin without trades in the period.
 */
export function parseMarketChart(body: unknown, mayBeEmpty = false): SeriesPoint[] {
  if (!isRecord(body)) {
    malformed('price history');
  }
  const prices = body.prices;
  if (!Array.isArray(prices) || (prices.length === 0 && !mayBeEmpty)) {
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
