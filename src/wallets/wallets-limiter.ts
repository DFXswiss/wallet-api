import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** Writes (add a wallet, add or delete a slot, delete a wallet) of one wallet account per hour. */
export const WALLETS_WRITES_PER_HOUR = 60;
/** Lists of one wallet account per hour (a client polls the sync state). */
export const WALLETS_READS_PER_HOUR = 600;
export const WALLETS_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const WALLETS_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of the wallet routes in this instance (README, "Wallets"). It applies after the guards and
 * the validation and before any database access, also to requests that end in an error. A refused request answers 429
 * `WalletsRateLimited` with `Retry-After` (seconds until the oldest counted request leaves the window).
 */
@Injectable()
export class WalletsLimiter {
  readonly writes = new SlidingWindowLimiter(WALLETS_WRITES_PER_HOUR, WALLETS_WINDOW_MS, WALLETS_LIMITER_MAX_ACCOUNTS);
  readonly reads = new SlidingWindowLimiter(WALLETS_READS_PER_HOUR, WALLETS_WINDOW_MS, WALLETS_LIMITER_MAX_ACCOUNTS);

  /** Seconds to wait when the account used its budget, or undefined when the request may go on (and is counted). */
  take(kind: 'read' | 'write', walletAccountId: string): number | undefined {
    const limiter = kind === 'read' ? this.reads : this.writes;
    if (limiter.take(walletAccountId)) {
      return undefined;
    }
    return Math.max(1, Math.ceil(limiter.retryAfterMs(walletAccountId) / 1000));
  }
}
