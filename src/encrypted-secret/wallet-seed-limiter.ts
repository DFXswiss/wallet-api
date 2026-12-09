import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** Reads of the wallet seed (the ciphertext and its wrapped key) of one wallet account per hour. */
export const WALLET_SEED_READS_PER_HOUR = 30;
/** Writes (store, step-up begin, password change; one change takes two) of one wallet account per hour. */
export const WALLET_SEED_WRITES_PER_HOUR = 10;
export const WALLET_SEED_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const WALLET_SEED_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of the wallet-seed routes in this instance. It applies after the feature and session checks and
 * before any database access, also to requests that end in an error. A refused request answers 429
 * `WalletSeedRateLimited` with `Retry-After` (seconds until the oldest counted request leaves the window). It bounds how
 * often a session can fetch the wrapped key; a guess at the password happens on the device that holds the ciphertext,
 * so this budget does not replace the cost of Argon2id.
 */
@Injectable()
export class WalletSeedLimiter {
  readonly reads = new SlidingWindowLimiter(
    WALLET_SEED_READS_PER_HOUR,
    WALLET_SEED_WINDOW_MS,
    WALLET_SEED_LIMITER_MAX_ACCOUNTS,
  );
  readonly writes = new SlidingWindowLimiter(
    WALLET_SEED_WRITES_PER_HOUR,
    WALLET_SEED_WINDOW_MS,
    WALLET_SEED_LIMITER_MAX_ACCOUNTS,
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
