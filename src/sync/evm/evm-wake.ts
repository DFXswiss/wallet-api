/**
 * Wakes a job once at the moment its next work becomes due. No interval: there is one timer, for the earliest moment
 * named, and the run it starts names the next one.
 */
export class EvmWake {
  private timer: NodeJS.Timeout | undefined;
  private at = Infinity;

  constructor(
    private readonly wake: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  in(ms: number): void {
    const at = this.now() + ms;
    if (at >= this.at) {
      return;
    }
    this.stop();
    this.at = at;
    this.timer = setTimeout(
      () => {
        this.at = Infinity;
        this.wake();
      },
      Math.max(0, ms),
    ).unref();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.at = Infinity;
  }
}
