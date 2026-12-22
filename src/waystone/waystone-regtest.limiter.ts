import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** `POST prepare` of one wallet account per hour. */
export const WAYSTONE_PREPARES_PER_HOUR = 60;
/** `POST verify` of one wallet account per hour. */
export const WAYSTONE_VERIFIES_PER_HOUR = 600;
/** `GET live/account` of one wallet account per hour. */
export const WAYSTONE_LIVE_READS_PER_HOUR = 600;
/** The writes of the live path (`live/address`, `live/faucet`, `live/prepare`, `live/submit`) of one account per hour. */
export const WAYSTONE_LIVE_WRITES_PER_HOUR = 120;
export const WAYSTONE_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const WAYSTONE_LIMITER_MAX_ACCOUNTS = 100_000;

export type WaystoneBudget = 'prepare' | 'verify' | 'liveRead' | 'liveWrite';

const PER_HOUR: Record<WaystoneBudget, number> = {
  prepare: WAYSTONE_PREPARES_PER_HOUR,
  verify: WAYSTONE_VERIFIES_PER_HOUR,
  liveRead: WAYSTONE_LIVE_READS_PER_HOUR,
  liveWrite: WAYSTONE_LIVE_WRITES_PER_HOUR,
};

/**
 * The per-account budgets of `/v1/wallet/waystone/regtest/*` in this instance (README.md, "Waystone regtest
 * experiment"): after the guards and the JSON type check, before the regtest check and the work, also for requests
 * that end in an error. A refused request answers 429 `WaystoneRateLimited` with `retryAfter` (body and `Retry-After`
 * header).
 */
@Injectable()
export class WaystoneRegtestLimiter {
  readonly limiters = Object.fromEntries(
    Object.entries(PER_HOUR).map(([kind, limit]) => [
      kind,
      new SlidingWindowLimiter(limit, WAYSTONE_WINDOW_MS, WAYSTONE_LIMITER_MAX_ACCOUNTS),
    ]),
  ) as Record<WaystoneBudget, SlidingWindowLimiter>;

  /** Seconds to wait when the account used its budget, or undefined when the request may go on (and is counted). */
  take(kind: WaystoneBudget, walletAccountId: string): number | undefined {
    const limiter = this.limiters[kind];
    if (limiter.take(walletAccountId)) {
      return undefined;
    }
    return Math.max(1, Math.ceil(limiter.retryAfterMs(walletAccountId) / 1000));
  }
}
