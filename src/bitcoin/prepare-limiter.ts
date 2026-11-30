import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import { PREPARE_LIMITER_MAX_ACCOUNTS, PREPARE_REQUESTS_PER_WINDOW, PREPARE_WINDOW_MS } from './bitcoin-limits';

/**
 * The per-account budget of `POST /v1/wallet/bitcoin/:blockchain/prepare` in this instance. It applies before any
 * Esplora read, also to prepares that end in an error and store nothing.
 */
@Injectable()
export class PrepareLimiter {
  readonly limiter = new SlidingWindowLimiter(
    PREPARE_REQUESTS_PER_WINDOW,
    PREPARE_WINDOW_MS,
    PREPARE_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `PrepareRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'PrepareRateLimited');
    }
  }
}
