import type { SyncLogger } from './logger';

/** The longest time a timer of Node.js takes; a later run is planned again when it ends. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Every read of work a {@link WokenJob} does goes through it: it answers the rows, and judges whether an event announced them. */
export type Look = <T>(read: () => Promise<T[]>) => Promise<T[]>;

/** Judges nothing: for work that runs outside of a {@link WokenJob}. */
export const justRead: Look = (read) => read();

/**
 * A job a notification of the database wakes (`DatabaseListener`), whose interval is only a safety net: a comparison that
 * finds what no event announced. Such a finding is a defect of the event path and is logged as one (CONTRIBUTING.md,
 * "Hard rule", point 6).
 *
 * Judged is each read of work ({@link Look}), at the moment of the read: its rows are announced when a notification came
 * since the last run began and before them. What arrives once the job works on them announces other work, also when this
 * very work sent it, and only wakes the next run. A change can be visible a moment before its notification is here, so a
 * read that finds unannounced rows first has the notifications of everything committed until then arrive (`arrived`);
 * without one of them the event of the rows is lost.
 *
 * The first run counts as woken, because it finds what was left while no process listened, and so does the run after a
 * failed one, which finds the same work again.
 *
 * Work that begins at a time known before, without a transaction that could announce it, is planned ({@link wakeIn}): the
 * job is woken at that very time.
 */
export class WokenJob {
  /** A notification came that no run counts for itself yet. */
  private woken = true;
  /** The run under way was woken before it began. */
  private announced = false;
  /** The rows the run under way found without an event. */
  private lost = 0;
  private planned?: NodeJS.Timeout;
  private plannedAt = Infinity;

  constructor(
    private readonly name: string,
    private readonly log: SyncLogger,
    /** Does the work, and reads it with the given look. */
    private readonly work: (look: Look) => Promise<unknown>,
    /** Has the job runner start the job. */
    private readonly trigger: () => void = () => undefined,
    /** Ends once every notification of what is committed by now has arrived (`DatabaseListener.caughtUp`). */
    private readonly arrived: () => Promise<void> = async () => undefined,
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
    this.announced = this.expected();
    this.woken = false;
    this.lost = 0;
    try {
      await this.work((read) => this.look(read));
    } catch (error) {
      this.woken = true;
      throw error;
    } finally {
      // Also of a run that fails: the next one counts as woken and logs nothing.
      if (this.lost > 0) {
        this.log.warn('work found without an event: a defect of the event path', { job: this.name, found: this.lost });
      }
    }
  }

  private async look<T>(read: () => Promise<T[]>): Promise<T[]> {
    const rows = await read();
    if (rows.length > 0 && !this.announced && !this.expected()) {
      await this.arrived();
      if (!this.expected()) {
        this.lost += rows.length;
      }
    }
    return rows;
  }

  /** The interval can end at the planned time, a moment before the timer does. */
  private expected(): boolean {
    return this.woken || Date.now() >= this.plannedAt;
  }
}
