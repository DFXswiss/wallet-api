import { walletError } from '../../common/wallet-error';

/**
 * The most inputs whose signatures wait for their check at once in this process: three payments of the largest size.
 * The check of one input takes a few milliseconds, so a submit that waits behind a full queue still answers well within
 * the maximum of its endpoint (docs/response-times.csv).
 */
export const MAX_QUEUED_INPUTS = 24;

/**
 * Checks the signatures of the submitted payments without holding up the other requests of the process: one input per
 * turn of the event loop, whatever number of payments is submitted at once. The endpoint code starts no thread and no
 * process (docs/architecture-rule.md), so the check stays in this one and gives way between two inputs.
 */
export class SignatureQueue {
  private queued = 0;
  private last: Promise<unknown> = Promise.resolve();

  /**
   * Whether every check of a payment, one per input, holds; the first one that does not ends them. A payment that does
   * not fit into the queue is refused before any work with 429 `WaystoneRateLimited` and `retryAfter` 1.
   */
  async everyValid(checks: readonly (() => boolean)[]): Promise<boolean> {
    if (this.queued + checks.length > MAX_QUEUED_INPUTS) {
      throw walletError(429, 'WaystoneRateLimited', { retryAfter: 1 });
    }
    this.queued += checks.length;
    let left = checks.length;
    try {
      for (const check of checks) {
        const valid = await this.next(check);
        left -= 1;
        this.queued -= 1;
        if (!valid) {
          return false;
        }
      }
      return true;
    } finally {
      this.queued -= left;
    }
  }

  /** Runs a check in a turn of the event loop of its own, after every check queued before it. */
  private next(check: () => boolean): Promise<boolean> {
    const result = this.last.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(check);
    this.last = result.catch(() => undefined);
    return result;
  }
}
