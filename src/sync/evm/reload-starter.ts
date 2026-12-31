/** The least time between two runs that reloads start. */
export const RELOAD_GAP_MS = 1_000;

/**
 * Starts a run for the reloads the accounts ask for: at once, then at most one per `RELOAD_GAP_MS` for all requests that
 * come meanwhile. A request waits `RELOAD_GAP_MS` at the longest, however many follow it. So many accounts together cannot use up the request budget the head job lives on.
 */
export class ReloadStarter {
  private gap: NodeJS.Timeout | undefined;
  private again = false;

  constructor(private readonly start: () => void) {}

  request(): void {
    if (this.gap) {
      this.again = true;
      return;
    }
    this.start();
    this.gap = setTimeout(() => {
      this.gap = undefined;
      if (this.again) {
        this.again = false;
        this.request();
      }
    }, RELOAD_GAP_MS).unref();
  }

  stop(): void {
    clearTimeout(this.gap);
  }
}
