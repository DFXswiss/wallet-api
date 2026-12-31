import { Timers, realTimers } from '../job-runner';
import type { SyncLogger } from '../logger';

/**
 * The least time between the end of a run and the next one an event starts. An event after a quiet time starts its run at
 * once; under steady events each one still starts its run well within a second.
 */
export const WAKE_DISTANCE_MS = 500;

/** What a run that got through tells `WaystoneGrantWake` about the welcome grants. */
export type GrantRun = {
  /** When the newest grant the run found pending was created (Unix milliseconds), or null without one. */
  newestPending: number | null;
  /** The grants the run signed; only a later run may hand them to the producer. */
  signed: number;
  /** Why the run could not even try to sign the grants it found pending, or null when it did or found none. */
  waits: string | null;
};

/** The pace of the wakes; tests pass their own. `now` is a monotonic time in milliseconds. */
export type GrantWakePace = { distanceMs?: number; now?: () => number; timers?: Timers };

/**
 * The event path of a welcome grant into the shared job (docs/sync-service.md, "Welcome grant", "Event path"): the
 * `NOTIFY` of the registration that creates a grant wakes the job, and a run that signed grants wakes the run that hands
 * them out. The interval of the job is only the safety net beside it, so what it has to do for an event is logged: a
 * grant that no event announced, and a run that an event started and that left its grants to the interval.
 *
 * A wake never signs more than the limits of the job allow. Any number of events cause one run, at least `distanceMs`
 * after the end of the last one, so steady registrations never run the job back to back.
 */
export class WaystoneGrantWake {
  /** The events so far; the start of the service is the first one. */
  private events = 1;
  /** The events before the last run that got through. */
  private handled = 0;
  /** The events before the last run logged for leaving its grants to the interval; the start is never logged. */
  private reported = 1;
  /** The newest pending grant a run has seen. */
  private known = -Infinity;
  private running = false;
  /** The end of the last run (`now`). */
  private endedAt = -Infinity;
  /** The wake that waits for the distance to the last run. */
  private timer: unknown;
  /** The job was triggered and its run has not begun: another trigger would only add a second run behind it. */
  private asked = false;
  private readonly distanceMs: number;
  private readonly now: () => number;
  private readonly timers: Timers;

  /** Without a trigger and a log (a job run by hand) nothing is woken and nothing is judged. */
  constructor(
    private readonly trigger?: () => void,
    private readonly log?: SyncLogger,
    { distanceMs = WAKE_DISTANCE_MS, now = () => performance.now(), timers = realTimers }: GrantWakePace = {},
  ) {
    this.distanceMs = distanceMs;
    this.now = now;
    this.timers = timers;
  }

  /** Whether events start runs of the job, so a run may leave work to a later one; false for a job run by hand. */
  get paced(): boolean {
    return this.trigger !== undefined;
  }

  wake(): void {
    this.events += 1;
    // An event during a run is taken up at its end.
    if (!this.running) {
      this.arrange();
    }
  }

  /** Forgets a wake that still waits. */
  stop(): void {
    this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * One run of the job; `work` answers null when it did not get through (the node is away, another process holds the
   * lock). After that, or an error, the events before it still count for the next run.
   */
  async run(work: () => Promise<GrantRun | null>): Promise<void> {
    // This run takes up every event so far, whoever started it.
    this.stop();
    this.asked = false;
    this.running = true;
    const before = this.events;
    try {
      const result = await work();
      if (!result) {
        this.leftToInterval(before, 'the run did not get through');
        return;
      }
      if (result.waits !== null) {
        this.leftToInterval(before, result.waits);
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
    } catch (error) {
      this.leftToInterval(before, (error as Error).message);
      throw error;
    } finally {
      this.running = false;
      this.endedAt = this.now();
      if (this.events > before) {
        this.arrange();
      }
    }
  }

  /**
   * Logs, once per event, that a run with events before it leaves their grants to the interval. Not when an event came
   * during the run: that one starts the next run.
   */
  private leftToInterval(before: number, reason: string): void {
    if (this.paced && this.events === before && before > Math.max(this.handled, this.reported)) {
      this.reported = before;
      this.log?.warn('waystone grant event path: a woken run left its grants to the interval', { reason });
    }
  }

  /** Starts a run for the events so far: now, or once the distance to the last run has passed. */
  private arrange(): void {
    const { trigger } = this;
    if (!trigger || this.asked || this.timer !== undefined) {
      return;
    }
    const start = () => {
      this.timer = undefined;
      this.asked = true;
      trigger();
    };
    const wait = this.endedAt + this.distanceMs - this.now();
    if (wait <= 0) {
      start();
    } else {
      this.timer = this.timers.setTimeout(start, wait);
    }
  }
}
