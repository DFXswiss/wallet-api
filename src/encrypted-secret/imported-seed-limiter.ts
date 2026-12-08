import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** Writes (store, add slot, delete, delete slot) of one wallet account per hour. */
export const IMPORTED_SEED_WRITES_PER_HOUR = 30;
/** Lists of one wallet account per hour. */
export const IMPORTED_SEED_READS_PER_HOUR = 120;
export const IMPORTED_SEED_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const IMPORTED_SEED_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of the imported-seed routes in this instance (M-03 part B). It applies after the session
 * check and before any database access, also to requests that end in an error. A refused request answers 429
 * `ImportedSeedRateLimited` with `Retry-After` (seconds until the oldest counted request leaves the window).
 */
@Injectable()
export class ImportedSeedLimiter {
  readonly writes = new SlidingWindowLimiter(
    IMPORTED_SEED_WRITES_PER_HOUR,
    IMPORTED_SEED_WINDOW_MS,
    IMPORTED_SEED_LIMITER_MAX_ACCOUNTS,
  );
  readonly reads = new SlidingWindowLimiter(
    IMPORTED_SEED_READS_PER_HOUR,
    IMPORTED_SEED_WINDOW_MS,
    IMPORTED_SEED_LIMITER_MAX_ACCOUNTS,
  );

  /** Seconds to wait when the account used its budget, or undefined when the request may go on (and is counted). */
  take(kind: 'read' | 'write', walletAccountId: string): number | undefined {
    const limiter = kind === 'read' ? this.reads : this.writes;
    if (limiter.take(walletAccountId)) {
      return undefined;
    }
    return Math.max(1, Math.ceil(limiter.retryAfterMs(walletAccountId) / 1000));
  }
}
