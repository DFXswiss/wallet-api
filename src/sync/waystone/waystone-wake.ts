import type { SyncLogger } from '../logger';

/** What one run tells `WaystoneWake` about its work. */
export type WaystoneRun = {
  /** The open work of a kind the run found at its start, by id; an id the run before did not have is news. */
  open(kind: string, ids: Iterable<string>): void;
  /** Work the run itself opened: no news for the next run. */
  opened(kind: string, ids: Iterable<string>): void;
  /** News that has no id. */
  found(kind: string): void;
  /** Work is left that waits for nothing: the next run starts right after this one. */
  again(): void;
};

/**
 * The event path into a Waystone job (docs/sync-service.md, "Events of the Waystone jobs"): a `NOTIFY` of wallet-api
 * and a new block of the node wake the job, which then runs at once. The interval of the job is only the safety net
 * beside it, so news that a run finds without having been woken is logged as a defect of the event path.
 */
export class WaystoneWake {
  /** Whether an event came that no finished run has worked off; the first run counts as woken. */
  private woken = true;
  /** The open work the last finished run knew, by kind. */
  private known = new Map<string, Set<string>>();

  /** Without a trigger and a log (a job run by hand) nothing is woken and nothing is judged. */
  constructor(
    private readonly trigger: () => void = () => undefined,
    private readonly log?: SyncLogger,
  ) {}

  wake(): void {
    this.woken = true;
    this.trigger();
  }

  /**
   * One run of the job; `work` answers whether it got through. Otherwise (the node is away, another process holds the
   * lock, an error) the work stays open for a known reason, so the run that gets through later counts as woken.
   */
  async run(work: (run: WaystoneRun) => Promise<boolean>): Promise<void> {
    const { woken } = this;
    this.woken = false;
    const known = new Map<string, Set<string>>();
    const news = new Set<string>();
    let again = false;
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
        found: (kind) => news.add(kind),
        again: () => (again = true),
      });
    } finally {
      this.woken ||= !done;
    }
    if (!done) {
      return;
    }
    this.known = known;
    // An event that arrived while the run was under way announced what the run found.
    if (!woken && !this.woken && news.size > 0) {
      this.log?.warn('waystone event path failed: the interval found what no event announced', {
        found: [...news].sort(),
      });
    }
    if (again) {
      this.wake();
    }
  }
}
