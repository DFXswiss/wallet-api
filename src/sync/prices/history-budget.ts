import type { PriceWriter } from './price-writer';

/**
 * History requests to the price source for the assets other than Bitcoin, over all periods, in any minute and per UTC
 * day. The requests for Bitcoin are neither counted nor refused: the interval of its own jobs bounds them, so no other
 * asset can keep a hole of Bitcoin open.
 *
 * The provider counts each request against a monthly quota that this service shares (docs/asset-prices.md, "Request
 * budget"), so the limit of a day is what the series need. The current prices extend every series; the source is asked
 * only for what they left out. A stop of the service for up to two days leaves a hole in the series of three periods
 * (`1d`, `1w`, `1m`): 36 assets in 3 currencies are 324 requests, and 36 are the margin of a tenth. The first fill is
 * another matter: all 5 periods, 540 requests, once. It has a limit of its own, so that it still takes about an hour.
 */
export const HISTORY_REQUESTS_PER_MINUTE = 10;
export const HISTORY_REQUESTS_PER_DAY: Readonly<Record<HistoryRequestKind, number>> = Object.freeze({
  fill: 600,
  repair: 360,
});

/** `fill`: for a series without a point; `repair`: for the holes of a stored one. */
export type HistoryRequestKind = 'fill' | 'repair';

/** Whether a request may be sent, or which limit it would break. */
export type BudgetAnswer = 'granted' | 'minute' | 'day';

/** Grants the history requests of the assets other than Bitcoin. */
export type RequestBudget = { take(kind: HistoryRequestKind): Promise<BudgetAnswer> };

/** For the price simulator, which sends no request. */
export const UNLIMITED: RequestBudget = { take: async () => 'granted' };

/**
 * The request budget of the price source, counted in the database (docs/asset-prices.md, "Request budget"). Both kinds
 * share one count of the day, so a day never has more than the larger limit.
 */
export const historyBudget = (writer: Pick<PriceWriter, 'takeRequest'>): RequestBudget => ({
  take: (kind) => writer.takeRequest(HISTORY_REQUESTS_PER_DAY[kind], HISTORY_REQUESTS_PER_MINUTE),
});
