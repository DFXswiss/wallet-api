import type { SyncLogger } from '../logger';
import { WaystoneStopped } from './waystone-http';

/** What one run tells `WaystoneWake` about its work. */
export type WaystoneRun = {
  /** The open work of a kind the run found at its start, by id; an id the run before did not have is news. */
  open(kind: string, ids: Iterable<string>): void;
  /** Work the run itself opened: no news for the next run. */
  opened(kind: string, ids: Iterable<string>): void;
  /** What the run left of a kind, instead of what it found and opened: anything else is news for the next run. */
  left(kind: string, ids: Iterable<string>): void;
  /** News that has no id. */
  found(kind: string): void;
  /** Work is left that waits for nothing: the next run starts right after this one. */
  again(): void;
  /** Work is left that may go on in `ms` milliseconds: a run starts then, not only with the next interval. */
  after(ms: number): void;
  /** Work is left that something refused which may be back any moment: the next run starts after the backoff. */
  retry(): void;
};

/** The pause before the run after one that did not get through or asked for a retry; doubled up to the maximum. */
export const RETRY_MIN_MS = 500;
export const RETRY_MAX_MS = 5_000;

/**
 * The event path into a Waystone job (docs/sync-service.md, "Events of the Waystone jobs"): a `NOTIFY` of wallet-api
 * and a new block of the node wake the job, which then runs at once. The interval of the job is only the safety net
 * beside it, so news that a run finds without having been woken is logged as a defect of the event path, also when that
 * run does not get through. A run that does not get through is tried again after a backoff.
 */
export class WaystoneWake {
  /** Whether an event came that no finished run has worked off; the first run counts as woken. */
  private woken = true;
  /** The open work the last finished run knew, by kind. */
  private known = new Map<string, Set<string>>();
  /** The one run planned for the end of a wait. */
  private timer: NodeJS.Timeout | undefined;
  /** The next try of a run that left its work open, and the pause before the one after it. */
  private retry: NodeJS.Timeout | undefined;
  private retryMs = RETRY_MIN_MS;
  private stopped = false;

  /** Without a trigger and a log (a job run by hand) nothing is woken and nothing is judged. */
  constructor(
    private readonly trigger: () => void = () => undefined,
    private readonly log?: SyncLogger,
  ) {}

  wake(): void {
    this.woken = true;
    this.trigger();
  }

  /** Forgets the planned runs and plans no other. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.retry);
  }

  /** Plans the run for `at` instead of an earlier plan: a run names every wait it still finds. */
  private plan(at: number | undefined): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (at !== undefined && !this.stopped) {
      this.timer = setTimeout(() => this.wake(), Math.max(1, at - Date.now()));
      this.timer.unref();
    }
  }

  /** Plans the next try while work is open; it is no event, so it wakes nothing. */
  private tryAgain(open: boolean): void {
    clearTimeout(this.retry);
    if (!open) {
      this.retryMs = RETRY_MIN_MS;
    } else if (!this.stopped) {
      this.retry = setTimeout(() => this.trigger(), this.retryMs);
      this.retry.unref();
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    }
  }

  /** Logs the news of a run that no event started; answers whether it did. */
  private judge(woken: boolean, news: ReadonlySet<string>): boolean {
    // An event that arrived while the run was under way announced what the run found.
    if (woken || this.woken || news.size === 0) {
      return false;
    }
    this.log?.warn('waystone event path failed: the interval found what no event announced', {
      found: [...news].sort(),
    });
    return true;
  }

  /**
   * One run of the job; `work` answers whether it got through. Otherwise (the node is away, another process holds the
   * lock, an error), and when the run asks for a retry, the work stays open: the event that announced it, or the log that
   * none did, holds for the run that works it off. A run the stop of the service ended is no failure of the job.
   */
  async run(work: (run: WaystoneRun) => Promise<boolean>): Promise<void> {
    const { woken } = this;
    this.woken = false;
    const known = new Map<string, Set<string>>();
    const news = new Set<string>();
    let again = false;
    let later = false;
    let at: number | undefined;
    let done = false;
    try {
      done = await work({
        open: (kind, ids) => {
          const now = new Set(ids);
          const before = this.known.get(kind);
          if ([...now].some((id) => !before?.has(id))) {
            news.add(kind);
          }
          known.set(kind, now);
        },
        opened: (kind, ids) => {
          known.set(kind, new Set([...(known.get(kind) ?? []), ...ids]));
        },
        left: (kind, ids) => known.set(kind, new Set(ids)),
        found: (kind) => news.add(kind),
        again: () => (again = true),
        after: (ms) => (at = Math.min(at ?? Infinity, Date.now() + ms)),
        retry: () => (later = true),
      });
    } catch (error) {
      if (!(error instanceof WaystoneStopped)) {
        throw error;
      }
      this.log?.info('waystone run ended by the stop of the service');
    } finally {
      const logged = this.judge(woken, news);
      const open = !done || later;
      this.woken ||= open && (woken || logged);
      this.tryAgain(open);
    }
    if (!done) {
      return;
    }
    this.known = known;
    this.plan(at);
    if (again) {
      this.wake();
    }
  }
}
