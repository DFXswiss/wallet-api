import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';

/**
 * Requests of `POST /v1/wallet/destination` per wallet account and minute, in each running instance. One scan or paste
 * is one request, and a manual entry may ask again as the text changes; one per second serves a person and bounds the
 * decoding work one account can cause.
 */
export const DESTINATION_REQUESTS_PER_WINDOW = 60;
export const DESTINATION_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the limiter of one instance; the least recently used one is dropped beyond. */
export const DESTINATION_LIMITER_MAX_ACCOUNTS = 100_000;

/** The per-account budget of `POST /v1/wallet/destination` in this instance. */
@Injectable()
export class DestinationLimiter {
  readonly limiter = new SlidingWindowLimiter(
    DESTINATION_REQUESTS_PER_WINDOW,
    DESTINATION_WINDOW_MS,
    DESTINATION_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `DestinationRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'DestinationRateLimited');
    }
  }
}
