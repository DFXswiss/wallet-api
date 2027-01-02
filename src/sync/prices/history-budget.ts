import type { PriceWriter } from './price-writer';

/**
 * History requests to the price source for the assets other than Bitcoin, over all periods, in any minute and per UTC
 * day. The requests for Bitcoin are neither counted nor refused: the interval of its own jobs bounds them, so no other
 * asset can keep a hole of Bitcoin open.
 *
 * The provider counts each request against a monthly quota that this service shares (docs/asset-prices.md, "Request
 * budget"), so the limit of a day is what the series need. The current prices extend every series; the source is asked
 * only for what they left out. A stop of the service for up to two days leaves a hole in the series of three periods
 * (`1d`, `1w`, `1m`): 36 assets in 3 currencies are 324 requests, and 36 are the margin.
 *
 * There is no larger limit for the first fill (540 requests), which therefore ends on the second UTC day: a series stays
 * empty while its requests fail, so such a limit would hold on every day of a failing provider.
 */
export const HISTORY_REQUESTS_PER_MINUTE = 10;
export const HISTORY_REQUESTS_PER_DAY = 360;

/**
 * Requests per UTC day that the reloads of all accounts together may send on top, and up to how many of them one may be
 * for the current prices: the quote job asks for those every 30 s anyway, so the rest is kept for the histories. They are
 * counted with the history requests, under the same lock, and take none of theirs.
 */
export const RELOAD_REQUESTS_PER_DAY = 240;
export const RELOAD_QUOTE_REQUESTS_PER_DAY = 120;

/** Whether a request may be sent, or which limit it would break. */
export type BudgetAnswer = 'granted' | 'minute' | 'day';

/** Grants the history requests of the assets other than Bitcoin. */
export type RequestBudget = { take(): Promise<BudgetAnswer> };

/** For the price simulator, which sends no request. */
export const UNLIMITED: RequestBudget = { take: async () => 'granted' };

/** The request budget of the price source, counted in the database (docs/asset-prices.md, "Request budget"). */
export const historyBudget = (writer: Pick<PriceWriter, 'takeRequest'>): RequestBudget => ({
  take: () => writer.takeRequest(HISTORY_REQUESTS_PER_DAY, HISTORY_REQUESTS_PER_MINUTE),
});

/** Grants the requests a reload needs: one for the current prices, one for a history. */
export type ReloadBudget = { quotes(): Promise<boolean>; history(): Promise<boolean> };

/** For the price simulator, which sends no request. */
export const UNLIMITED_RELOADS: ReloadBudget = { quotes: async () => true, history: async () => true };

export const reloadBudget = (writer: Pick<PriceWriter, 'takeReloadRequest'>): ReloadBudget => ({
  quotes: () => writer.takeReloadRequest(RELOAD_QUOTE_REQUESTS_PER_DAY),
  history: () => writer.takeReloadRequest(RELOAD_REQUESTS_PER_DAY),
});
