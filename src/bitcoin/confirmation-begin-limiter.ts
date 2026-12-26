import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import {
  CONFIRM_BEGIN_LIMITER_MAX_ACCOUNTS,
  CONFIRM_BEGIN_REQUESTS_PER_WINDOW,
  CONFIRM_BEGIN_WINDOW_MS,
} from './bitcoin-limits';

/**
 * The per-account budget of the begins of a transaction confirmation (feature `transactionPasskeyConfirmation`) in this
 * instance: `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin` and the Spark send's
 * `POST /v1/wallet/spark/send/:id/confirm/begin` share it, separate from the budget of `prepare` (`PrepareLimiter`). It
 * applies after the guards and before any database read, also to begins that end in an error.
 */
@Injectable()
export class ConfirmationBeginLimiter {
  readonly limiter = new SlidingWindowLimiter(
    CONFIRM_BEGIN_REQUESTS_PER_WINDOW,
    CONFIRM_BEGIN_WINDOW_MS,
    CONFIRM_BEGIN_LIMITER_MAX_ACCOUNTS,
  );

  /**
   * Throws 429 `PrepareRateLimited` once the account used its budget of the current window: the code of the catalog
   * for too many payments started, which clients already show.
   */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'PrepareRateLimited');
    }
  }
}
