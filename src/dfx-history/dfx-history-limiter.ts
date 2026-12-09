import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** Link writes (link, unlink) of one wallet account per hour. */
export const DFX_LINK_WRITES_PER_HOUR = 20;
/** Reads (link state, history pages, entries) of one wallet account per hour. */
export const DFX_HISTORY_READS_PER_HOUR = 1200;
export const DFX_HISTORY_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const DFX_HISTORY_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of the DFX history routes in this instance. It applies after the feature and session checks
 * and before any database access, also to requests that end in an error. A refused request answers 429
 * `DfxHistoryRateLimited` with `Retry-After` (seconds until the oldest counted request leaves the window).
 */
@Injectable()
export class DfxHistoryLimiter {
  readonly writes = new SlidingWindowLimiter(
    DFX_LINK_WRITES_PER_HOUR,
    DFX_HISTORY_WINDOW_MS,
    DFX_HISTORY_LIMITER_MAX_ACCOUNTS,
  );
  readonly reads = new SlidingWindowLimiter(
    DFX_HISTORY_READS_PER_HOUR,
    DFX_HISTORY_WINDOW_MS,
    DFX_HISTORY_LIMITER_MAX_ACCOUNTS,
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
