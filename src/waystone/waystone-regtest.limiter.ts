import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** `POST prepare` of one wallet account per hour. */
export const WAYSTONE_PREPARES_PER_HOUR = 60;
/** `POST verify` of one wallet account per hour. */
export const WAYSTONE_VERIFIES_PER_HOUR = 600;
export const WAYSTONE_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const WAYSTONE_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of `/v1/wallet/waystone/regtest/*` in this instance (README.md, "Waystone regtest
 * experiment"): after the guards and the JSON type check, before the regtest check and the computation, also for
 * requests that end in an error. A refused request answers 429 `WaystoneRateLimited` with `Retry-After`.
 */
@Injectable()
export class WaystoneRegtestLimiter {
  readonly prepares = new SlidingWindowLimiter(
    WAYSTONE_PREPARES_PER_HOUR,
    WAYSTONE_WINDOW_MS,
    WAYSTONE_LIMITER_MAX_ACCOUNTS,
  );
  readonly verifies = new SlidingWindowLimiter(
    WAYSTONE_VERIFIES_PER_HOUR,
    WAYSTONE_WINDOW_MS,
    WAYSTONE_LIMITER_MAX_ACCOUNTS,
  );

  /** Seconds to wait when the account used its budget, or undefined when the request may go on (and is counted). */
  take(kind: 'prepare' | 'verify', walletAccountId: string): number | undefined {
    const limiter = kind === 'prepare' ? this.prepares : this.verifies;
    if (limiter.take(walletAccountId)) {
      return undefined;
    }
    return Math.max(1, Math.ceil(limiter.retryAfterMs(walletAccountId) / 1000));
  }
}
