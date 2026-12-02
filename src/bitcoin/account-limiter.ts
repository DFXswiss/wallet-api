import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import { ACCOUNT_LIMITER_MAX_ACCOUNTS, ACCOUNT_REQUESTS_PER_WINDOW, ACCOUNT_WINDOW_MS } from './bitcoin-limits';

/** The per-account budget of `POST /v1/wallet/bitcoin/:blockchain/account` in this instance. */
@Injectable()
export class AccountLimiter {
  readonly limiter = new SlidingWindowLimiter(
    ACCOUNT_REQUESTS_PER_WINDOW,
    ACCOUNT_WINDOW_MS,
    ACCOUNT_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `AccountRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'AccountRateLimited');
    }
  }
}
