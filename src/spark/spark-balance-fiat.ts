import { priceFreshness } from '../prices/price-freshness';
import { PRICE_CURRENCIES, PriceCurrency, QUOTE_FRESH_MS } from '../prices/price-periods';

/**
 * The fiat value of the Spark balance, from the current prices the sync service keeps (`price_quote`). The endpoint
 * computes it, never the client. A currency has a value only while its price is fresh by the rule of the price routes
 * (synced within `QUOTE_FRESH_MS`); a missing or older price gives no value, never an outdated one.
 */
export type BalanceQuote = { currency: string; price: number; sourceTime: Date; syncedAt: Date };

export type BalanceFiat = Record<PriceCurrency, string | null> & {
  /** The oldest source time of the prices the values were computed with, ISO 8601; null when there is no value. */
  priceTime: string | null;
  /** True when at least one currency has no value because its price is missing or too old. */
  stale: boolean;
};

const SATS_PER_BTC = 100_000_000n;
const CENTS = 100n;
/** A price as JavaScript writes a plain decimal number (no exponent). */
const PRICE = /^([0-9]+)(?:\.([0-9]+))?$/;

/**
 * What `sats` are worth at `price` (the price of one bitcoin), as a decimal string with two places, rounded half up.
 * Exact: the price is taken as the decimal number it is stored as, and no step uses floating-point arithmetic.
 * Undefined when the price is no plain decimal number.
 */
export function satsToFiat(sats: number, price: number): string | undefined {
  const parts = PRICE.exec(String(price));
  if (!parts) {
    return undefined;
  }
  const fraction = parts[2] ?? '';
  // price = mantissa / scale, so cents = sats / 10^8 * price * 100 = sats * mantissa * 100 / (scale * 10^8).
  const divisor = 10n ** BigInt(fraction.length) * SATS_PER_BTC;
  const cents = (BigInt(sats) * BigInt(`${parts[1]}${fraction}`) * CENTS + divisor / 2n) / divisor;
  return `${cents / CENTS}.${String(cents % CENTS).padStart(2, '0')}`;
}

/** The value of `balanceSats` in every currency of the price routes, with the time of the prices used. */
export function balanceFiat(balanceSats: number, quotes: readonly BalanceQuote[], now: number): BalanceFiat {
  const values = {} as Record<PriceCurrency, string | null>;
  const used: BalanceQuote[] = [];
  for (const currency of PRICE_CURRENCIES) {
    const quote = quotes.find((entry) => entry.currency === currency);
    const value =
      quote && !priceFreshness(quote.syncedAt, QUOTE_FRESH_MS, now).stale
        ? satsToFiat(balanceSats, quote.price)
        : undefined;
    values[currency] = value ?? null;
    if (quote && value !== undefined) {
      used.push(quote);
    }
  }
  return {
    ...values,
    priceTime:
      used.length > 0 ? new Date(Math.min(...used.map((quote) => quote.sourceTime.getTime()))).toISOString() : null,
    stale: used.length < PRICE_CURRENCIES.length,
  };
}
