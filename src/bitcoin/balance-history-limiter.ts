import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import {
  BALANCE_HISTORY_LIMITER_MAX_ACCOUNTS,
  BALANCE_HISTORY_REQUESTS_PER_WINDOW,
  BALANCE_HISTORY_WINDOW_MS,
} from './bitcoin-limits';

/** The per-account budget of `POST /v1/wallet/bitcoin/:blockchain/balance-history` in this instance. */
@Injectable()
export class BalanceHistoryLimiter {
  readonly limiter = new SlidingWindowLimiter(
    BALANCE_HISTORY_REQUESTS_PER_WINDOW,
    BALANCE_HISTORY_WINDOW_MS,
    BALANCE_HISTORY_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `BalanceHistoryRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'BalanceHistoryRateLimited');
    }
  }
}
