import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import {
  PREPARE_CHECK_LIMITER_MAX_ACCOUNTS,
  PREPARE_CHECK_REQUESTS_PER_WINDOW,
  PREPARE_CHECK_WINDOW_MS,
} from './bitcoin-limits';

/**
 * The per-account budget of `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/check` in this instance, separate
 * from the budgets of `prepare` and `submit`. It applies after the guards and before any database read, also to checks
 * that end in an error.
 */
@Injectable()
export class PrepareCheckLimiter {
  readonly limiter = new SlidingWindowLimiter(
    PREPARE_CHECK_REQUESTS_PER_WINDOW,
    PREPARE_CHECK_WINDOW_MS,
    PREPARE_CHECK_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `SubmitRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'SubmitRateLimited');
    }
  }
}
