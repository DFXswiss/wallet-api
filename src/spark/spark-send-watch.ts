import type { SparkStore } from './spark.store';

/** Which of the given sessions are live (`SessionAccountService.liveSessionIds`): one statement for all of them. */
export type SparkLiveSessions = (
  sessions: readonly { sessionId: string; accountId: string }[],
) => Promise<ReadonlySet<string>>;

/** One waiting `GET send/:id` as the watch keeps it. */
export type SparkSendWatcher = {
  accountId: string;
  id: string;
  /** The session of the request (`jti`), checked with every poll. */
  sessionId: string;
  knownStatus: string;
  /** The version of the row the request read before its wait (`SparkStore.sendVersion`). */
  version: string;
  /** The time the wait ends unchanged: `waitSeconds` after the request began, or the expiry of its token if earlier. */
  deadline: number;
  /** Aborts when the client has gone. */
  signal: AbortSignal;
};

type Entry = SparkSendWatcher & { end: (at: number) => void };

/**
 * The one poll of all waiting `GET send/:id` of the process (`SparkService.awaitSend`). Every `intervalMs` it reads the
 * status and version of every watched send in one statement (`SparkStore.sendVersions`), then checks the session of
 * every watched request in one more (`SparkLiveSessions`), and ends the wait of each request whose send changed or is
 * gone or whose session is no longer live. The sessions are read after the sends, so a change committed after a session
 * ended finds the session ended. The polls keep their beat whatever the deadlines: two statements per interval stand
 * for all waiting requests instead of three per request, and none of them is the work of one request.
 *
 * Each wait also ends at its deadline and as soon as its client has gone, each by its own timer or signal, also while a
 * poll runs. The end a wait gets is a scheduled time where there is one: its deadline, or for a change the time its
 * poll was due; so a timer or a poll that ran late leaves its delay in the request's logged time.
 *
 * The watch only tells a request that its wait has ended; the request then reads and checks on its own, in the order of
 * a request without a wait. A poll that fails ends no wait: the next poll tries again, and a wait whose deadline comes
 * first meets the error in the request's own read. The loop runs only while a request waits.
 */
export class SparkSendWatch {
  private readonly entries = new Set<Entry>();
  private running = false;

  constructor(
    private readonly store: Pick<SparkStore, 'sendVersions'>,
    private readonly liveSessions: SparkLiveSessions,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly intervalMs: number,
  ) {}

  /**
   * Waits until the wait of `watcher` ends and answers when it ended: its deadline, the time its client was seen gone,
   * or the time the poll that saw the change (or the ended session) was due.
   */
  until(watcher: SparkSendWatcher): Promise<number> {
    return new Promise((resolve) => {
      const onAbort = () => entry.end(this.now());
      const entry: Entry = {
        ...watcher,
        // PostgreSQL answers ids in lower case; the route accepts them in either.
        id: watcher.id.toLowerCase(),
        sessionId: watcher.sessionId.toLowerCase(),
        end: (at) => {
          if (this.entries.delete(entry)) {
            watcher.signal.removeEventListener('abort', onAbort);
            resolve(at);
          }
        },
      };
      this.entries.add(entry);
      if (watcher.signal.aborted) {
        entry.end(this.now());
        return;
      }
      watcher.signal.addEventListener('abort', onAbort);
      // A timer of a wait that ended earlier runs out without effect.
      void this.sleep(Math.max(0, watcher.deadline - this.now())).then(() => entry.end(watcher.deadline));
      if (!this.running) {
        void this.run();
      }
    });
  }

  private async run(): Promise<void> {
    this.running = true;
    while (this.entries.size > 0) {
      const due = this.now() + this.intervalMs;
      await this.sleep(this.intervalMs);
      if (this.entries.size > 0) {
        await this.poll([...this.entries], due);
      }
    }
    this.running = false;
  }

  private async poll(polled: Entry[], due: number): Promise<void> {
    let versions: Map<string, { status: string; version: string }>;
    let live: ReadonlySet<string>;
    try {
      versions = await this.store.sendVersions(polled);
      live = await this.liveSessions(polled);
    } catch {
      return;
    }
    for (const entry of polled) {
      const current = versions.get(entry.id);
      if (
        !current ||
        current.status !== entry.knownStatus ||
        current.version !== entry.version ||
        !live.has(entry.sessionId)
      ) {
        // Never past the deadline: what follows it is the request's own work.
        entry.end(Math.min(due, entry.deadline));
      }
    }
  }
}
