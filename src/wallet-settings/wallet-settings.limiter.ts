import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** Changes of the settings of one wallet account per hour. */
export const SETTINGS_WRITES_PER_HOUR = 60;
/** Reads of the settings of one wallet account per hour. */
export const SETTINGS_READS_PER_HOUR = 600;
export const SETTINGS_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const SETTINGS_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of `/v1/wallet/settings` in this instance (README.md, "Wallet settings"), as for the wallet
 * routes: after the guards and the validation, before any database access, also for requests that end in an error.
 * A refused request answers 429 `WalletSettingsRateLimited` with `Retry-After`.
 */
@Injectable()
export class WalletSettingsLimiter {
  readonly writes = new SlidingWindowLimiter(
    SETTINGS_WRITES_PER_HOUR,
    SETTINGS_WINDOW_MS,
    SETTINGS_LIMITER_MAX_ACCOUNTS,
  );
  readonly reads = new SlidingWindowLimiter(SETTINGS_READS_PER_HOUR, SETTINGS_WINDOW_MS, SETTINGS_LIMITER_MAX_ACCOUNTS);

  /** Seconds to wait when the account used its budget, or undefined when the request may go on (and is counted). */
  take(kind: 'read' | 'write', walletAccountId: string): number | undefined {
    const limiter = kind === 'read' ? this.reads : this.writes;
    if (limiter.take(walletAccountId)) {
      return undefined;
    }
    return Math.max(1, Math.ceil(limiter.retryAfterMs(walletAccountId) / 1000));
  }
}
