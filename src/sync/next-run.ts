/** The longest time a timer of Node.js takes; a later run is planned again when it ends. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The pause after a first failed run; it doubles with each further one in a row up to {@link RETRY_MAX_MS}. */
export const RETRY_MIN_MS = 500;

/** The longest pause after a failed run, below the 60 s of the safety net. */
export const RETRY_MAX_MS = 30_000;

/**
 * The runs of a job that no event brings and that do not wait for its interval either, which is only a safety net
 * (CONTRIBUTING.md, "Hard rule", point 6): the one at a time known before ({@link at}), and the repetition of a run that
 * failed or left work ({@link failed}). The repetition starts from the failure itself, with a pause that grows and is
 * bounded. It has no last attempt: work that waits would depend on the interval after it.
 */
export class NextRun {
  private planned?: NodeJS.Timeout;
  private repetition?: NodeJS.Timeout;
  /** The failed runs in a row. */
  private failures = 0;

  constructor(private readonly trigger: () => void) {}

  /** Starts the job in `ms` milliseconds, in place of the time planned before; null for no time. */
  at(ms: number | null): void {
    clearTimeout(this.planned);
    this.planned = ms === null ? undefined : this.start(ms);
  }

  /** The run failed or left work: it is repeated. `first` for work that failed for the first time: the pause is short again. */
  failed(first = false): void {
    clearTimeout(this.repetition);
    this.failures = first ? 0 : this.failures;
    this.repetition = this.start(Math.min(RETRY_MIN_MS * 2 ** Math.min(this.failures, 30), RETRY_MAX_MS));
    this.failures += 1;
  }

  /** The run left nothing. */
  succeeded(): void {
    clearTimeout(this.repetition);
    this.failures = 0;
  }

  /** Ends with the service: starts nothing more that was planned. */
  stop(): void {
    this.at(null);
    this.succeeded();
  }

  private start(ms: number): NodeJS.Timeout {
    return setTimeout(() => this.trigger(), Math.min(ms, MAX_TIMER_MS)).unref();
  }
}
