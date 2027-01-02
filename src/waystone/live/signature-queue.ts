import { walletError } from '../../common/wallet-error';

/**
 * The most inputs whose signatures wait for their check at once in this process: two payments of the largest size. A
 * payment is checked as a whole in the order of arrival, so none ever waits for more than these checks, its own
 * included, whatever arrives after it. The response time of `submit` (docs/response-times.csv) is measured at this bound.
 */
export const MAX_QUEUED_INPUTS = 16;

/**
 * Checks the signatures of the submitted payments without holding up the other requests of the process: one input per
 * turn of the event loop, one payment after the other. The endpoint code starts no thread and no process
 * (docs/architecture-rule.md), so the check stays in this one and gives way between two inputs.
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
    const result = this.last.then(() => this.run(checks));
    this.last = result.catch(() => undefined);
    return result;
  }

  /** The checks of one payment, each in a turn of its own; the room of each is free again once it is done or dropped. */
  private async run(checks: readonly (() => boolean)[]): Promise<boolean> {
    let left = checks.length;
    try {
      for (const check of checks) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const valid = check();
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
}
