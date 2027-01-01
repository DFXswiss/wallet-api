import type { SyncLogger } from '../logger';

/** What a run that got through tells `WaystoneGrantWake` about the welcome grants. */
export type GrantRun = {
  /** When the newest grant the run found pending was created (Unix milliseconds), or null without one. */
  newestPending: number | null;
  /** The grants the run signed; only a later run may hand them to the producer. */
  signed: number;
};

/**
 * The event path of a welcome grant into the shared job (docs/sync-service.md, "Welcome grant", "Event path"): the
 * `NOTIFY` of the registration that creates a grant wakes the job, and a run that signed grants wakes the run that hands
 * them out. The interval of the job is only the safety net beside it, so a grant that only the interval finds is logged
 * as a defect of the event path.
 *
 * A wake never signs more than the limits of the job allow, and many of them cause one run (`JobRunner.trigger`), or one
 * more right after the run that is under way.
 */
export class WaystoneGrantWake {
  /** The events so far; the start of the service is the first one. */
  private events = 1;
  /** The events before the last run that got through. */
  private handled = 0;
  /** The newest pending grant a run has seen. */
  private known = -Infinity;

  /** Without a trigger and a log (a job run by hand) nothing is woken and nothing is judged. */
  constructor(
    private readonly trigger: () => void = () => undefined,
    private readonly log?: SyncLogger,
  ) {}

  wake(): void {
    this.events += 1;
    this.trigger();
  }

  /**
   * One run of the job; `work` answers null when it did not get through (the node is away, another process holds the
   * lock). After that, or an error, the events before it still count for the next run.
   */
  async run(work: () => Promise<GrantRun | null>): Promise<void> {
    const before = this.events;
    const result = await work();
    if (!result) {
      return;
    }
    const newest = result.newestPending ?? -Infinity;
    // An event that came while the run was under way announced what the run found.
    if (this.events === this.handled && newest > this.known) {
      this.log?.warn('waystone grant event path failed: the interval found a grant no event announced');
    }
    this.handled = before;
    this.known = Math.max(this.known, newest);
    if (result.signed > 0) {
      this.wake();
    }
  }
}
