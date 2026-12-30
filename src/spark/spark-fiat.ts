import { PriceCurrency, isPriceCurrency } from '../prices/price-periods';

/**
 * A send amount in fiat (`amountFiat` of `POST /v1/wallet/spark/send`) and its conversion to sats with a price of
 * `price_quote`. Pure, and exact: the amount is counted in cents and the price is taken as the decimal number it is
 * stored as, so no step goes through floating-point arithmetic.
 */
export type FiatAmount = { amount: string; currency: PriceCurrency };

/** 21 million BTC in sats. */
const MAX_SATS = 2_100_000_000_000_000n;
const SATS_PER_BTC = 100_000_000n;
const CENTS = 100n;

/** A positive decimal number with at most nine digits before the point and at most two after it, without a sign. */
const FIAT_AMOUNT = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,2}))?$/;
/** A price as JavaScript writes a plain decimal number (no exponent). */
const PRICE = /^([0-9]+)(?:\.([0-9]+))?$/;

/** The amount in cents, or undefined when the text is no amount of `FIAT_AMOUNT` or is zero. */
export function fiatCents(amount: unknown): bigint | undefined {
  const match = typeof amount === 'string' ? FIAT_AMOUNT.exec(amount) : null;
  if (!match) {
    return undefined;
  }
  const cents = BigInt(match[1]) * CENTS + BigInt((match[2] ?? '').padEnd(2, '0'));
  return cents > 0n ? cents : undefined;
}

/** Reads `amountFiat` of a request: `{ amount, currency }` with a currency of `price_quote`; undefined otherwise. */
export function readFiatAmount(value: unknown): FiatAmount | undefined {
  const given = (value ?? {}) as { amount?: unknown; currency?: unknown };
  return fiatCents(given.amount) !== undefined && isPriceCurrency(given.currency)
    ? { amount: given.amount as string, currency: given.currency }
    : undefined;
}

/** True when both texts are the same amount (`10.5` and `10.50`). */
export function sameFiatAmount(a: string, b: string): boolean {
  return fiatCents(a) === fiatCents(b);
}

/**
 * The sats that `amount` of a currency buys at `price` (the price of one bitcoin in that currency), rounded up to the
 * next sat, so the send never falls short of the amount the user entered. Undefined when the price is no positive
 * plain decimal number or the result is more than all bitcoin.
 */
export function fiatToSats(amount: string, price: number): number | undefined {
  const cents = fiatCents(amount);
  const parts = PRICE.exec(String(price));
  if (cents === undefined || !parts) {
    return undefined;
  }
  const fraction = parts[2] ?? '';
  // price = mantissa / scale, so sats = (cents / 100) / price * 10^8 = cents * scale * 10^8 / (100 * mantissa).
  const mantissa = BigInt(`${parts[1]}${fraction}`);
  if (mantissa === 0n) {
    return undefined;
  }
  const numerator = cents * 10n ** BigInt(fraction.length) * (SATS_PER_BTC / CENTS);
  const sats = (numerator + mantissa - 1n) / mantissa;
  return sats <= MAX_SATS ? Number(sats) : undefined;
}
