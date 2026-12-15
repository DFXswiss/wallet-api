/**
 * A budget of requests to one route of the DFX API: at most `limit` requests within any `windowMs` (a sliding window in
 * the memory of the sync service). The link job takes one unit before every request, so it stays below the limit the
 * DFX API keeps for the route, which all links share because every request of the sync service comes from one address
 * (README.md, "DFX history").
 *
 * `startUsed` counts the whole budget as used at the start: the DFX API may still count the requests of a process that
 * stopped just before, so a new process sends nothing in its first window.
 */
export class RequestBudget {
  private readonly sent: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    startUsed = false,
  ) {
    if (startUsed) {
      this.useUp();
    }
  }

  /** Requests that may be sent now. */
  available(): number {
    const since = this.now() - this.windowMs;
    while (this.sent.length > 0 && this.sent[0] <= since) {
      this.sent.shift();
    }
    return Math.max(0, this.limit - this.sent.length);
  }

  /** Takes one request; false (nothing taken) when the budget is used up. */
  take(): boolean {
    if (this.available() === 0) {
      return false;
    }
    this.sent.push(this.now());
    return true;
  }

  /** Counts the rest of the budget as used now, after the DFX API answered 429: the route waits a whole window. */
  useUp(): void {
    const at = this.now();
    this.sent.splice(0, this.sent.length, ...new Array<number>(this.limit).fill(at));
  }
}
