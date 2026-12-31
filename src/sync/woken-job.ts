import type { SyncLogger } from './logger';

/** The longest time a timer of Node.js takes; a later run is planned again when it ends. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A job a notification of the database wakes (`DatabaseListener`), whose interval is only a safety net: a comparison that
 * finds what no event announced. Such a finding is a defect of the event path and is logged as one (CONTRIBUTING.md,
 * "Hard rule", point 6).
 *
 * A run counts as woken when a notification came since the last run began, or during it: the notification of a change can
 * arrive a moment after a run that already saw the change. So does the first run, which finds what was left while no
 * process listened, and the run after a failed one, which finds the same work again.
 *
 * Work that begins at a time known before, without a transaction that could announce it, is planned ({@link wakeIn}): the
 * job is woken at that very time.
 */
export class WokenJob {
  private woken = true;
  private planned?: NodeJS.Timeout;
  private plannedAt = Infinity;

  constructor(
    private readonly name: string,
    private readonly log: SyncLogger,
    /** Does the work and answers how much of it there was. */
    private readonly work: () => Promise<number>,
    /** Has the job runner start the job. */
    private readonly trigger: () => void = () => undefined,
  ) {}

  /** A notification arrived, or the listener connected again. */
  wake(): void {
    this.woken = true;
    this.trigger();
  }

  /** Wakes the job in `ms` milliseconds, in place of the time planned before; null for no time. */
  wakeIn(ms: number | null): void {
    clearTimeout(this.planned);
    this.planned = undefined;
    this.plannedAt = Infinity;
    if (ms !== null) {
      const delay = Math.min(ms, MAX_TIMER_MS);
      this.plannedAt = Date.now() + delay;
      this.planned = setTimeout(() => this.wake(), delay);
      this.planned.unref();
    }
  }

  async run(): Promise<void> {
    // The interval can end at the planned time, a moment before the timer does.
    const woken = this.woken || Date.now() >= this.plannedAt;
    this.woken = false;
    let found: number;
    try {
      found = await this.work();
    } catch (error) {
      this.woken = true;
      throw error;
    }
    if (found > 0 && !woken && !this.woken) {
      this.log.warn('work found without an event: a defect of the event path', { job: this.name, found });
    }
  }
}
