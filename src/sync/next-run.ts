/** The longest time a timer of Node.js takes; a later run is planned again when it ends. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The pause after a first failed run; it doubles with each further one in a row up to {@link RETRY_MAX_MS}. */
export const RETRY_MIN_MS = 500;

/** The longest pause after a failed run, below the 60 s of the safety net. */
export const RETRY_MAX_MS = 30_000;

/** The work with a time of its own that a run leaves, read after it ({@link NextRun.due}). */
export type NextDue = {
  /** The milliseconds until the next work comes due that is not due yet; null without one. */
  ms: number | null;
  /** Names the work that came due last and that a run would take, with its time; null without any. */
  overdue: string | null;
};

/** The pause before the repetition `n`, counted from 0. */
const pauseOf = (n: number): number => Math.min(RETRY_MIN_MS * 2 ** Math.min(n, 30), RETRY_MAX_MS);

/**
 * The runs of a job that no event brings and that do not wait for its interval either, which is only a safety net
 * (CONTRIBUTING.md, "Hard rule", point 6): the one at a time known before ({@link at}, {@link due}), and the repetition of
 * a run that failed or left work ({@link failed}). The repetition starts from the failure itself, with a pause that grows
 * and is bounded. It has no last attempt: work that waits would depend on the interval after it.
 */
export class NextRun {
  private planned?: NodeJS.Timeout;
  private repetition?: NodeJS.Timeout;
  /** The failed runs in a row. */
  private failures = 0;
  /** The overdue work the last run left, and how many runs in a row left that very work. */
  private overdue: string | null = null;
  private stuck = 0;

  constructor(private readonly trigger: () => void) {}

  /**
   * Starts the job when the work a run left comes due. Work that came due after the run had selected its own, and before
   * it looked for the next time, starts the job at once: no later look would find a time for it. The same overdue work left
   * again, such as a row another instance holds, is tried with a growing, bounded pause instead.
   */
  due({ ms, overdue }: NextDue): void {
    this.stuck = overdue !== null && overdue === this.overdue ? this.stuck + 1 : 0;
    this.overdue = overdue;
    if (overdue === null) {
      this.at(ms);
      return;
    }
    const pause = this.stuck === 0 ? 0 : pauseOf(this.stuck - 1);
    this.at(ms === null ? pause : Math.min(pause, ms));
  }

  /** Starts the job in `ms` milliseconds, in place of the time planned before; null for no time. */
  at(ms: number | null): void {
    clearTimeout(this.planned);
    this.planned = ms === null ? undefined : this.start(ms);
  }

  /** The run failed or left work: it is repeated. `first` for work that failed for the first time: the pause is short again. */
  failed(first = false): void {
    clearTimeout(this.repetition);
    this.failures = first ? 0 : this.failures;
    this.repetition = this.start(pauseOf(this.failures));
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
