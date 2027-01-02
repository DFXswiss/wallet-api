import type { SyncLogger } from './logger';
import { NextDue, NextRun } from './next-run';

/** How a run of a {@link WokenJob} reads its work and says what it followed. */
export type Work = {
  /**
   * Reads rows of work and answers them. `ids` names each row as the notification of its transaction does; none for a row
   * that came due at a time known before, without a transaction that could announce it.
   */
  read<T>(read: () => Promise<T[]>, ids: (row: T) => readonly string[]): Promise<T[]>;
  /** The run followed this work: found again, it needs an event of its own. */
  done(ids: readonly string[]): void;
  /** The run has read all the work there is: what it did not find is gone. */
  readAll(): void;
  /** The run ends without a failure but left work it could not do now: it is repeated like one that failed. */
  unfinished(): void;
};

/** Judges nothing: for work that runs outside of a {@link WokenJob}. */
export const unjudged: Work = {
  read: (read) => read(),
  done: () => undefined,
  readAll: () => undefined,
  unfinished: () => undefined,
};

/** What a {@link WokenJob} needs of the service around it. */
export type WokenJobHooks = {
  /** The ids of all work there is at the moment. */
  present: () => Promise<readonly string[]>;
  /** Has the job runner start the job. */
  trigger: () => void;
  /** Ends once every notification of what is committed by now has arrived (`DatabaseListener.caughtUp`). */
  arrived: () => Promise<void>;
};

/**
 * A job a notification of the database wakes (`DatabaseListener`), whose interval is only a safety net: a comparison that
 * finds what no event announced. Such a finding is a defect of the event path and is logged as one (CONTRIBUTING.md,
 * "Hard rule", point 6).
 *
 * Each row of work is judged by its own id, which its notification names, whatever started the run and whatever else
 * arrived. A row is expected only when
 *
 * - its notification arrived ({@link wake}), or
 * - it was there when the job started or the listener connected: no connection listened before ({@link connected}), or
 * - an earlier run read it and did not follow it, because it failed: it was judged then.
 *
 * Every other row lost its event. A change can be visible a moment before its notification is here, so a read that finds
 * such a row first has the notifications of everything committed until then arrive (`arrived`).
 *
 * Work that begins at a time known before, without a transaction, is planned ({@link wakeIn}, {@link wakeDue}). The time
 * starts the job and excuses no row: the read itself says which rows came due that way ({@link Work.read}).
 *
 * A run that fails, or that says it left work ({@link Work.unfinished}), is repeated from there on with a growing, bounded
 * pause ({@link NextRun}), so what an event announced never waits for the interval. Work that fails for the first time
 * starts with the short pause again, whatever has been failing for long beside it.
 */
export class WokenJob {
  /** The ids that are announced and not read yet, each with the number of runs begun when it came. */
  private readonly announced = new Map<string, number>();
  /** The ids a run read and did not follow yet, each with the number of the run that read it last. */
  private readonly open = new Map<string, number>();
  private runs = 0;
  /** The rows the run under way found without an event. */
  private lost = 0;
  /** The look at the work there was at the start, or at the last connect; none before it, and after one that failed. */
  private listing?: Promise<void>;
  /** The ids the run under way read for the first time. */
  private readonly fresh = new Set<string>();
  private readonly next: NextRun;

  constructor(
    private readonly name: string,
    private readonly log: SyncLogger,
    private readonly work: (work: Work) => Promise<unknown>,
    private readonly hooks: WokenJobHooks,
  ) {
    this.next = new NextRun(() => this.hooks.trigger());
  }

  /** The notification of this work arrived. */
  wake(id: string): void {
    this.announced.set(id, this.runs);
    this.hooks.trigger();
  }

  /** The listener connected: what is there now may have been announced while none listened. */
  connected(): void {
    this.listing = this.list();
    this.hooks.trigger();
  }

  /** Starts the job in `ms` milliseconds, in place of the time planned before; null for no time. */
  wakeIn(ms: number | null): void {
    this.next.at(ms);
  }

  /** Starts the job when the work its run left comes due, at once for work that is due already ({@link NextRun.due}). */
  wakeDue(next: NextDue): void {
    this.next.due(next);
  }

  /** Ends with the service: starts no planned and no repeated run any more. */
  stop(): void {
    this.next.stop();
  }

  async run(): Promise<void> {
    this.runs += 1;
    this.lost = 0;
    this.fresh.clear();
    let left = false;
    try {
      await this.listed();
      await this.work({
        read: (read, ids) => this.read(read, ids),
        done: (ids) => ids.forEach((id) => this.open.delete(id)),
        readAll: () => this.forgetGone(),
        unfinished: () => {
          left = true;
        },
      });
    } catch (error) {
      this.next.failed([...this.fresh].some((id) => this.open.has(id)));
      throw error;
    } finally {
      // Also of a run that fails: the next one finds the same rows and does not judge them again.
      if (this.lost > 0) {
        this.log.warn('work found without an event: a defect of the event path', { job: this.name, found: this.lost });
      }
    }
    if (left) {
      // Which of its work is left it does not say.
      this.next.failed(this.fresh.size > 0);
    } else {
      this.next.succeeded();
    }
  }

  private async read<T>(read: () => Promise<T[]>, ids: (row: T) => readonly string[]): Promise<T[]> {
    const rows = await read();
    const found = rows.flatMap((row) => [...ids(row)]);
    if (found.some((id) => !this.expected(id))) {
      await this.hooks.arrived();
      // The listener may have connected meanwhile.
      await this.listed();
    }
    for (const id of found) {
      if (!this.expected(id)) {
        this.lost += 1;
      }
      if (!this.open.has(id)) {
        this.fresh.add(id);
      }
      // What arrives for this id from now on announces a later change.
      this.announced.delete(id);
      this.open.set(id, this.runs);
    }
    return rows;
  }

  private expected(id: string): boolean {
    return this.announced.has(id) || this.open.has(id);
  }

  /** Ends once the work there was at the start or at the last connect counts as announced. */
  private listed(): Promise<void> {
    this.listing ??= this.list();
    return this.listing;
  }

  private list(): Promise<void> {
    const listing = this.hooks.present().then((ids) => ids.forEach((id) => this.announced.set(id, this.runs)));
    listing.catch(() => {
      // The run that waits for it fails, and the next one looks again.
      if (this.listing === listing) {
        this.listing = undefined;
      }
    });
    return listing;
  }

  /**
   * Work that was announced before this run began, or read by an earlier one, and that this run did not find: a newer mark
   * took its place, or it went with its address or wallet.
   */
  private forgetGone(): void {
    for (const ids of [this.announced, this.open]) {
      for (const [id, run] of ids) {
        if (run < this.runs) {
          ids.delete(id);
        }
      }
    }
  }
}
