import type { SyncLogger } from './logger';

/**
 * A job a notification of the database wakes (`DatabaseListener`), whose interval is only a safety net: a comparison that
 * finds what no event announced. Such a finding is a defect of the event path and is logged as one (CONTRIBUTING.md,
 * "Hard rule", point 6).
 *
 * A run counts as woken when a notification came since the last run began, or during it: the notification of a change can
 * arrive a moment after a run that already saw the change. So does the first run, which finds what was left while no
 * process listened, and the run after a failed one, which finds the same work again.
 */
export class WokenJob {
  private woken = true;

  constructor(
    private readonly name: string,
    private readonly log: SyncLogger,
    /** Does the work and answers how much of it there was. */
    private readonly work: () => Promise<number>,
  ) {}

  /** A notification arrived (or the listener connected again); the caller triggers the job. */
  wake(): void {
    this.woken = true;
  }

  async run(): Promise<void> {
    const woken = this.woken;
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
