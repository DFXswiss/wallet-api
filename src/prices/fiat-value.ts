import { walletError } from '../common/wallet-error';

// The fiat value of an amount of sats at a stored BTC price (feature `fiatValues`, README.md, "BTC value"). Exact
// decimal arithmetic on integers: the price is taken as the shortest decimal that is the stored number (what
// `GET /v1/wallet/prices` shows), multiplied with the sats, and rounded half-up once, to 2 decimals.

/** 21 million BTC in sats: the most an amount of sats may be. */
export const MAX_SATS = 2_100_000_000_000_000n;

const SATS_PATTERN = /^(0|[1-9][0-9]{0,15})$/;

const SATS_PER_BTC = 100_000_000n;

/** An integer from 0 to 21 million BTC in sats as a decimal string without leading zeros. Throws 400 `SatsInvalid`. */
export function parseSats(raw: unknown): bigint {
  if (typeof raw !== 'string' || !SATS_PATTERN.test(raw)) {
    throw walletError(400, 'SatsInvalid');
  }
  const sats = BigInt(raw);
  if (sats > MAX_SATS) {
    throw walletError(400, 'SatsInvalid');
  }
  return sats;
}

/**
 * A positive finite number as an integer and a power of ten (`value = digits / 10^scale`), from its shortest decimal
 * form, so `72514.31` is exactly 7251431 / 10^2 and never its binary neighbour.
 */
export function decimalOf(value: number): { digits: bigint; scale: number } {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Not a price: ${value}`);
  }
  const [mantissa, exponentText] = value.toString().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const digits = BigInt(whole + fraction);
  const scale = fraction.length - exponent;
  return scale >= 0 ? { digits, scale } : { digits: digits * 10n ** BigInt(-scale), scale: 0 };
}

/** The value of `sats` at `price` (of 1 BTC) as a decimal string with 2 decimals, rounded half-up. */
export function fiatValue(sats: bigint, price: number): string {
  const { digits, scale } = decimalOf(price);
  // cents = sats * price * 100 / 10^8, with price = digits / 10^scale.
  const numerator = sats * digits * 100n;
  const denominator = SATS_PER_BTC * 10n ** BigInt(scale);
  const cents = (numerator * 2n + denominator) / (denominator * 2n);
  const units = cents / 100n;
  const rest = (cents % 100n).toString().padStart(2, '0');
  return `${units}.${rest}`;
}
