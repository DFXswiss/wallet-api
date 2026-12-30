import type { PriceWriter } from './price-writer';

/** History requests to the price source over all periods and assets, per rolling minute and per UTC day. */
export const HISTORY_REQUESTS_PER_MINUTE = 10;
export const HISTORY_REQUESTS_PER_DAY = 1000;

/** The part of the day's budget that only Bitcoin may use, so the other assets never keep a hole of it open. */
export const HISTORY_REQUESTS_KEPT_FOR_BITCOIN = 100;

/** Whether a request may be sent, or which limit it would break. */
export type BudgetAnswer = 'granted' | 'minute' | 'day';

/** Grants the history requests of the price jobs. */
export type RequestBudget = { take(bitcoin: boolean): Promise<BudgetAnswer> };

/** For the price simulator, which sends no request. */
export const UNLIMITED: RequestBudget = { take: async () => 'granted' };

/**
 * The request budget of the price source (docs/asset-prices.md, "Request budget"). The minute is counted in this
 * process, the only one that asks the source; the day is counted in `price_request_day`, so a restart does not start
 * it again.
 */
export class HistoryBudget implements RequestBudget {
  private granted: number[] = [];

  constructor(
    private readonly writer: Pick<PriceWriter, 'countRequest'>,
    private readonly now: () => number = Date.now,
  ) {}

  async take(bitcoin: boolean): Promise<BudgetAnswer> {
    const now = this.now();
    this.granted = this.granted.filter((time) => now - time < 60_000);
    if (this.granted.length >= HISTORY_REQUESTS_PER_MINUTE) {
      return 'minute';
    }
    // Counted before the database answers: the jobs of the periods ask at the same time.
    this.granted.push(now);
    const limit = HISTORY_REQUESTS_PER_DAY - (bitcoin ? 0 : HISTORY_REQUESTS_KEPT_FOR_BITCOIN);
    return (await this.writer.countRequest(limit)) ? 'granted' : 'day';
  }
}
