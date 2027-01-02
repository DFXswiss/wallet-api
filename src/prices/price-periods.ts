// The prices of the wallet: which currencies and chart periods exist, and how fresh each must be. Shared by the
// endpoints (which read `price_quote`, `price_tick`, and `price_point`) and the sync service (which writes them); no
// imports, so both sides can use it. The assets are listed in the database (`price_source`, docs/asset-prices.md).

/** The key of Bitcoin in the price tables. */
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

/** The same for a price that a contract gives, which changes with the block and not with every trade. */
export const CONTRACT_QUOTE_FRESH_MS = 15 * 60 * 1000;

/** Age of the source time up to which a price counts as current: a coin with little trade has no newer price sooner. */
export const SOURCE_FRESH_MS = 60 * 60 * 1000;

/**
 * Age of the source time from which on a price is no current price any more: the source still answers the last price of
 * a coin it no longer follows.
 */
export const SOURCE_OUTDATED_MS = 24 * 60 * 60 * 1000;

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

/**
 * Whether a number is a price, or a value computed from prices that may be shown: finite and above zero. Finite factors
 * can multiply to infinity, the database stores an infinite number and JSON turns it into null, so every place that
 * computes or stores a price asks here. What fails is no price: it is never stored and never answered as known.
 */
export function isPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function isPriceCurrency(value: unknown): value is PriceCurrency {
  return typeof value === 'string' && (PRICE_CURRENCIES as readonly string[]).includes(value);
}
