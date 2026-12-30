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

export type ParsedChart = {
  points: SeriesPoint[];
  /** How many malformed entries were left out. */
  leftOut: number;
};

/** At most one of this many entries of a chart may be left out; with more the answer is malformed. */
export const CHART_ENTRIES_PER_BAD_ONE = 10;

/** The point of a `market_chart` entry up to `latestMs`, or null when it is malformed. */
function chartPoint(entry: unknown, latestMs: number): SeriesPoint | null {
  const [ms, price] = Array.isArray(entry) ? (entry as unknown[]) : [];
  if (typeof ms !== 'number' || !(ms >= SOURCE_TIME_MIN * 1000 && ms <= latestMs) || !isPrice(price)) {
    return null;
  }
  return { time: Math.floor(ms / 1000), price };
}

/**
 * A CoinGecko `market_chart` answer, `{ "prices": [[<unix ms>, <price>], ...] }`, as points in Unix seconds, oldest
 * first, one per second (the later entry wins). An entry is malformed without a positive finite price or with a time out
 * of the range of a source time (`isSourceTime`); a time in seconds instead of milliseconds is one.
 *
 * Of Bitcoin any malformed entry makes the whole answer malformed: no partial series is stored. A time ahead of the
 * clock is none there: `missingPoints` never takes a point of the current step or a later one. With `tolerant`, for the
 * other coins, malformed entries are left out as long as they are at most a tenth of all and the rest is in order of
 * time; otherwise the answer is malformed. An empty series is malformed too, unless `tolerant`: the source has no points
 * of a coin without trades in the period.
 */
export function parseMarketChart(body: unknown, tolerant = false, nowMs: number = Date.now()): ParsedChart {
  if (!isRecord(body)) {
    malformed('price history');
  }
  const prices = body.prices;
  if (!Array.isArray(prices) || (prices.length === 0 && !tolerant)) {
    malformed('price history');
  }
  const latestMs = tolerant ? nowMs + SOURCE_TIME_AHEAD * 1000 : Number.MAX_VALUE;
  const valid = prices
    .map((entry) => chartPoint(entry, latestMs))
    .filter((point): point is SeriesPoint => point !== null);
  const leftOut = prices.length - valid.length;
  const inOrder = valid.every((point, index) => index === 0 || point.time >= valid[index - 1].time);
  if (leftOut > 0 && (!tolerant || leftOut * CHART_ENTRIES_PER_BAD_ONE > prices.length || !inOrder)) {
    malformed('price history');
  }
  const bySecond = new Map(valid.map(({ time, price }) => [time, price]));
  const points = [...bySecond.entries()].sort((a, b) => a[0] - b[0]).map(([time, price]) => ({ time, price }));
  return { points, leftOut };
}
