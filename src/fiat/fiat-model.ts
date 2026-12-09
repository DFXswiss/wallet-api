// The fiat balances of the linked DFX account (README.md, "Fiat balances"). Shared by the endpoint (which reads the
// `fiat_*` tables) and the sync service (which writes them); it imports nothing, so both sides can use it.

/** The currencies of a DFX fiat balance the wallet shows, in the order of the answer. */
export const FIAT_CURRENCIES = ['EUR', 'CHF'] as const;
export type FiatCurrency = (typeof FIAT_CURRENCIES)[number];

/**
 * The movements of a DFX fiat balance, as the DFX API names them. Each moves `available` and `reserved` by its deltas;
 * the value of a balance is `available + reserved`, so a movement between the two (a reservation and its release) does
 * not change it.
 */
export const FIAT_MOVEMENT_TYPES = [
  'DepositCredited',
  'BuyReserved',
  'BuyReservationReleased',
  'BuySettled',
  'SaleProceedsCredited',
  'PayoutReserved',
  'PayoutSent',
  'PayoutReturned',
] as const;
export type FiatMovementType = (typeof FIAT_MOVEMENT_TYPES)[number];

/**
 * The state of the answer and of each balance:
 * - `ok`: synced within {@link FIAT_STALE_AFTER_MS};
 * - `stale`: synced before, but not within that time (the last synced amounts are answered);
 * - `notLinked`: the wallet account has no linked DFX account;
 * - `notSynced`: linked, but the sync service has not synced it yet (no amounts).
 */
export const FIAT_STATES = ['ok', 'stale', 'notLinked', 'notSynced'] as const;
export type FiatState = (typeof FIAT_STATES)[number];

/** A balance counts as stale once its last sync is older than this: five runs of the default interval of 60 s. */
export const FIAT_STALE_AFTER_MS = 5 * 60 * 1000;

/** The source of the fiat holdings in the pre-computed portfolio. */
export const FIAT_SOURCE = 'fiat';

/** The portfolio asset of a fiat currency, `fiat:EUR` or `fiat:CHF`. */
export const fiatAssetId = (currency: FiatCurrency): string => `fiat:${currency}`;

/**
 * The asset of the price rows (`price_quote`, `price_point`) of a fiat currency: its value in `chf`, `eur`, and `usd`,
 * which the sync service derives from the stored BTC prices (docs/sync-service.md, "Fiat balances").
 */
export const fiatPriceAsset = (currency: FiatCurrency): string => currency.toLowerCase();

/** Decimal places of a fiat amount. */
export const FIAT_DECIMALS = 2;

export function isFiatCurrency(value: unknown): value is FiatCurrency {
  return typeof value === 'string' && (FIAT_CURRENCIES as readonly string[]).includes(value);
}

export function isFiatMovementType(value: unknown): value is FiatMovementType {
  return typeof value === 'string' && (FIAT_MOVEMENT_TYPES as readonly string[]).includes(value);
}

/** Largest amount in cents that a balance or movement may hold: 18 integer digits, the range of `numeric(20, 2)`. */
export const MAX_FIAT_CENTS = 10n ** 20n - 1n;

const DECIMAL = /^(-?)([0-9]{1,18})(?:\.([0-9]+))?$/;

/**
 * An amount of the DFX API in cents: a decimal string or a JSON number with at most two decimal places (further
 * decimals must be zeros), at most 18 integer digits. A JSON number is read through its shortest decimal form, so
 * `12.3` is 1230 cents; a number that has more than two decimals there (`0.30000000000000004`) is refused, never
 * rounded. Answers null for anything else.
 */
export function toCents(value: unknown): bigint | null {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return null;
    }
    // Shortest decimal form; exponent forms (1e21, 1e-7) do not match the pattern and are refused.
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return null;
  }
  const match = DECIMAL.exec(text);
  if (!match) {
    return null;
  }
  const [, sign, whole, fraction = ''] = match;
  if (fraction.length > 2 && !/^0+$/.test(fraction.slice(2))) {
    return null;
  }
  // At most 18 integer digits (the pattern), so the amount is never above MAX_FIAT_CENTS.
  const cents = BigInt(whole) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, '0'));
  return sign === '-' ? -cents : cents;
}

/** Cents as a decimal string with exactly two places, for example `-12.05`. */
export function formatCents(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  const whole = absolute / 100n;
  const fraction = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}
