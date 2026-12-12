import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import { SUBMIT_LIMITER_MAX_ACCOUNTS, SUBMIT_REQUESTS_PER_WINDOW, SUBMIT_WINDOW_MS } from './bitcoin-limits';

/**
 * The per-account budget of `POST /v1/wallet/bitcoin/:blockchain/submit` in this instance. It applies before any
 * database read, also to submits that end in an error: a submit may wait for the spend lock of its blockchain, which
 * the prepares and submits of every account share.
 */
@Injectable()
export class SubmitLimiter {
  readonly limiter = new SlidingWindowLimiter(
    SUBMIT_REQUESTS_PER_WINDOW,
    SUBMIT_WINDOW_MS,
    SUBMIT_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `SubmitRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'SubmitRateLimited');
    }
  }
}
