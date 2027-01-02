import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** Requests one wallet account may send per hour: two per DFX login, on all of its devices together. */
export const DFX_PROOF_REQUESTS_PER_HOUR = 240;
export const DFX_PROOF_WINDOW_MS = 60 * 60 * 1000;
/** Accounts the window keeps in memory; beyond that the least recently used one is dropped. */
export const DFX_PROOF_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of the two routes `POST /v1/wallet/dfx-proof` and `/challenge` together in this instance: after
 * the session and the validation, before any other database access, also for requests that end in an error.
 */
@Injectable()
export class DfxProofLimiter {
  private readonly window = new SlidingWindowLimiter(
    DFX_PROOF_REQUESTS_PER_HOUR,
    DFX_PROOF_WINDOW_MS,
    DFX_PROOF_LIMITER_MAX_ACCOUNTS,
  );

  /** Seconds to wait when the account used its budget, or undefined when the request may go on (and is counted). */
  take(walletAccountId: string): number | undefined {
    if (this.window.take(walletAccountId)) {
      return undefined;
    }
    return Math.max(1, Math.ceil(this.window.retryAfterMs(walletAccountId) / 1000));
  }
}
