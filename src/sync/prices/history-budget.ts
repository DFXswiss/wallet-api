import type { PriceWriter } from './price-writer';

/**
 * History requests to the price source for the assets other than Bitcoin, over all periods, in any minute and per UTC
 * day. The requests for Bitcoin are neither counted nor refused: their own cadence bounds them (`prices.module.ts`), so
 * no other asset can keep a hole of Bitcoin open.
 */
export const HISTORY_REQUESTS_PER_MINUTE = 10;
export const HISTORY_REQUESTS_PER_DAY = 1000;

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
