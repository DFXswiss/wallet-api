import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';

/**
 * Requests of the portfolio routes per wallet account and minute, together, in each running instance. Each one reads a
 * few stored rows of one account (at most 120 points); the app reads them when the wallet opens and when the period
 * changes, so one per second serves a person and bounds the database work one account can cause.
 */
export const PORTFOLIO_REQUESTS_PER_WINDOW = 60;
export const PORTFOLIO_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the limiter of one instance; the least recently used one is dropped beyond. */
export const PORTFOLIO_LIMITER_MAX_ACCOUNTS = 100_000;

/** The per-account budget of `GET /v1/wallet/portfolio` and `GET /v1/wallet/portfolio/history` in this instance. */
@Injectable()
export class PortfolioLimiter {
  readonly limiter = new SlidingWindowLimiter(
    PORTFOLIO_REQUESTS_PER_WINDOW,
    PORTFOLIO_WINDOW_MS,
    PORTFOLIO_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `PortfolioRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'PortfolioRateLimited');
    }
  }
}
