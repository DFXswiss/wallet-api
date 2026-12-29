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
  /** The time the wait ends unchanged (`waitSeconds` after the request began). */
  deadline: number;
  signal: { aborted: boolean };
};

type Entry = SparkSendWatcher & { end: (at: number) => void };

/**
 * The one poll of all waiting `GET send/:id` of the process (`SparkService.awaitSend`). Every `intervalMs` it reads the
 * status and version of every watched send in one statement (`SparkStore.sendVersions`) and checks the session of every
 * watched request in one more (`SparkLiveSessions`), and ends the wait of each request whose send changed or is gone or
 * whose session is no longer live. A wait also ends at its deadline (a pause is shortened to the earliest one, so no
 * wait outlasts it) and once its client has gone (seen at the next poll). The request itself does nothing while it
 * waits: the polls serve all waiting requests at once, so none of them is the work of one request, and two statements
 * per interval stand for all of them instead of three per request.
 *
 * The watch only tells a request that its wait has ended; the request then reads and checks on its own, in the order of
 * a request without a wait. An error of a poll ends every wait of that poll, so each request meets the error in its own
 * read. The loop runs only while a request waits.
 */
export class SparkSendWatch {
  private readonly entries = new Set<Entry>();
  private running = false;
  /** Ends the running pause early, for a request whose deadline comes before the pause would end. */
  private interrupt?: () => void;
  private pauseEndsAt = Infinity;

  constructor(
    private readonly store: Pick<SparkStore, 'sendVersions'>,
    private readonly liveSessions: SparkLiveSessions,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly intervalMs: number,
  ) {}

  /**
   * Waits until the wait of `watcher` ends and answers when it ended: its deadline, the time its client was seen gone,
   * or the time the poll that saw the change (or the ended session) had its answer.
   */
  until(watcher: SparkSendWatcher): Promise<number> {
    return new Promise((resolve) => {
      const entry: Entry = {
        ...watcher,
        end: (at) => {
          this.entries.delete(entry);
          resolve(at);
        },
      };
      this.entries.add(entry);
      if (!this.running) {
        void this.run();
      } else if (watcher.deadline < this.pauseEndsAt) {
        this.interrupt?.();
      }
    });
  }

  private async run(): Promise<void> {
    this.running = true;
    while (this.entries.size > 0) {
      const earliest = Math.min(...[...this.entries].map((entry) => entry.deadline));
      const pause = Math.max(0, Math.min(this.intervalMs, earliest - this.now()));
      this.pauseEndsAt = this.now() + pause;
      await Promise.race([this.sleep(pause), new Promise<void>((resolve) => (this.interrupt = resolve))]);
      this.interrupt = undefined;
      this.pauseEndsAt = Infinity;
      const now = this.now();
      for (const entry of [...this.entries]) {
        if (entry.deadline <= now) {
          // The scheduled end: a timer that fired late leaves its delay in the request's logged time.
          entry.end(entry.deadline);
        } else if (entry.signal.aborted) {
          entry.end(now);
        }
      }
      if (this.entries.size > 0) {
        await this.poll([...this.entries]);
      }
    }
    this.running = false;
  }

  private async poll(polled: Entry[]): Promise<void> {
    let versions: Map<string, { status: string; version: string }>;
    let live: ReadonlySet<string>;
    try {
      [versions, live] = await Promise.all([this.store.sendVersions(polled), this.liveSessions(polled)]);
    } catch {
      const at = this.now();
      polled.forEach((entry) => entry.end(at));
      return;
    }
    const at = this.now();
    for (const entry of polled) {
      const current = versions.get(entry.id);
      if (
        !current ||
        current.status !== entry.knownStatus ||
        current.version !== entry.version ||
        !live.has(entry.sessionId)
      ) {
        entry.end(at);
      }
    }
  }
}
