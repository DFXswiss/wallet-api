import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';

/** Reloads asked for per wallet account and minute, in each running instance: each one may cost a request to the node. */
export const RELOADS_PER_WINDOW = 10;
export const RELOAD_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the limiter of one instance; the least recently used one is dropped beyond. */
export const RELOAD_LIMITER_MAX_ACCOUNTS = 100_000;

/** The per-account budget of `POST /v1/wallet/deuro-frankencoin/reload` in this instance. */
@Injectable()
export class ReloadLimiter {
  readonly limiter = new SlidingWindowLimiter(RELOADS_PER_WINDOW, RELOAD_WINDOW_MS, RELOAD_LIMITER_MAX_ACCOUNTS);

  /** Throws 429 `ContractReloadRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'ContractReloadRateLimited');
    }
  }
}
