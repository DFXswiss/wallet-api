import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../../common/sliding-window-limiter';
import { walletError } from '../../common/wallet-error';

/**
 * `combine` and `submit` requests of the DFX Ultra routes per wallet account and minute, together, in each running
 * instance. Each one decodes up to 3 PSBTs of up to 750,000 bytes and verifies up to 3 signatures against 3 keys per
 * input; a payment needs a few of them (one combine per device, one submit).
 */
export const ULTRA_SIGNATURE_REQUESTS_PER_WINDOW = 20;
export const ULTRA_SIGNATURE_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the limiter of one instance; the least recently used one is dropped beyond. */
export const ULTRA_SIGNATURE_LIMITER_MAX_ACCOUNTS = 100_000;

/** The per-account budget of `combine` and `submit` of the DFX Ultra routes, taken before any decoding. */
@Injectable()
export class UltraSignatureLimiter {
  readonly limiter = new SlidingWindowLimiter(
    ULTRA_SIGNATURE_REQUESTS_PER_WINDOW,
    ULTRA_SIGNATURE_WINDOW_MS,
    ULTRA_SIGNATURE_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `SignatureRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'SignatureRateLimited');
    }
  }
}
