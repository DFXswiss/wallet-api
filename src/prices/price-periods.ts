// The prices of the wallet: which asset, currencies, and chart periods exist, and how fresh each must be. Shared by the
// endpoints (which read `price_quote`, `price_tick`, and `price_point`) and the sync service (which writes them); no
// imports, so both sides can use it.

/** The asset whose price the wallet shows. */
export const PRICE_ASSET = 'btc';

/** Fiat currencies, lower case as in the query string. */
export const PRICE_CURRENCIES = ['chf', 'eur', 'usd'] as const;
export type PriceCurrency = (typeof PRICE_CURRENCIES)[number];

/** Chart periods. `all` is the whole series the source has. They are the `resolution` of `price_point`. */
export const PRICE_PERIODS = ['1d', '1w', '1m', '1y', 'all'] as const;
export type PricePeriod = (typeof PRICE_PERIODS)[number];

/** Length of a period in seconds; `all` has no fixed length. */
export const PRICE_PERIOD_SECONDS: Readonly<Record<PricePeriod, number | null>> = Object.freeze({
  '1d': 24 * 60 * 60,
  '1w': 7 * 24 * 60 * 60,
  '1m': 30 * 24 * 60 * 60,
  '1y': 365 * 24 * 60 * 60,
  all: null,
});

/** Age up to which the current price (`price_quote`) counts as fresh (docs/sync-migration-plan.md, E10). */
export const QUOTE_FRESH_MS = 60 * 1000;

/**
 * Age up to which a price series (`price_point`) counts as fresh, per period (docs/sync-migration-plan.md, E11). Short
 * periods move visibly within minutes; from one month on, the source's points are hours or days apart.
 */
export const PERIOD_FRESH_MS: Readonly<Record<PricePeriod, number>> = Object.freeze({
  '1d': 5 * 60 * 1000,
  '1w': 15 * 60 * 1000,
  '1m': 60 * 60 * 1000,
  '1y': 60 * 60 * 1000,
  all: 60 * 60 * 1000,
});

export function isPriceCurrency(value: unknown): value is PriceCurrency {
  return typeof value === 'string' && (PRICE_CURRENCIES as readonly string[]).includes(value);
}
