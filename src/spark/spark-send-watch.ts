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
 * ended finds the session ended; waits that ended during the first statement are left out of the second. The polls are
 * due at a fixed beat of the process from the creation of the watch, whatever the deadlines, the other waits and however
 * long a poll takes (a beat polls the waits in no running poll, so a wait whose poll still runs skips it, and a new wait
 * is polled at its first beat whatever the polls of other waits do): two statements per interval stand for all waiting requests instead of three per request, and
 * none of them is the work of one request.
 *
 * Each wait also ends at its deadline and as soon as its client has gone, each by its own timer or signal, also while a
 * poll runs; an early end stops the timer of its deadline, and the last wait stops the pause of the loop. The end a wait gets is a scheduled time where there is one: its deadline, or for a change the time its
 * poll was due; so a timer or a poll that ran late leaves its delay in the request's logged time.
 *
 * The watch only tells a request that its wait has ended; the request then reads and checks on its own, in the order of
 * a request without a wait. A poll that fails ends no wait: the next poll tries again, and a wait whose deadline comes
 * first meets the error in the request's own read. The loop runs only while a request waits.
 */
export class SparkSendWatch {
  private readonly entries = new Set<Entry>();
  /** The waits in a poll that still runs. */
  private readonly polling = new Set<Entry>();
  /** Wakes the loop from a running poll when a new wait comes. */
  private joined?: () => void;
  private running = false;
  /** Ends the running pause of the loop once no wait is left. */
  private pause?: AbortController;
  /** The start of the beat of the polls: so the first poll of a wait tells nothing about other waits of the process. */
  private readonly origin: number;

  /** `sleep` ends early, without an error, when its `signal` aborts. */
  constructor(
    private readonly store: Pick<SparkStore, 'sendVersions'>,
    private readonly liveSessions: SparkLiveSessions,
    private readonly now: () => number,
    private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
    private readonly intervalMs: number,
  ) {
    this.origin = now();
  }

  /**
   * Waits until the wait of `watcher` ends and answers when it ended: its deadline, the time its client was seen gone,
   * or the time the poll that saw the change (or the ended session) was due.
   */
  until(watcher: SparkSendWatcher): Promise<number> {
    return new Promise((resolve) => {
      const onAbort = () => entry.end(this.now());
      const timer = new AbortController();
      const entry: Entry = {
        ...watcher,
        // PostgreSQL answers ids in lower case; the route accepts them in either.
        id: watcher.id.toLowerCase(),
        sessionId: watcher.sessionId.toLowerCase(),
        end: (at) => {
          if (this.entries.delete(entry)) {
            watcher.signal.removeEventListener('abort', onAbort);
            // An early end stops the timer of the deadline, and the last wait stops the pause of the loop.
            timer.abort();
            if (this.entries.size === 0) {
              this.pause?.abort();
            }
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
      void this.sleep(Math.max(0, watcher.deadline - this.now()), timer.signal).then(() => entry.end(watcher.deadline));
      if (!this.running) {
        void this.run();
      }
      this.joined?.();
    });
  }

  private async run(): Promise<void> {
    this.running = true;
    while (this.entries.size > 0) {
      // The polls are due at the fixed beat of the process, counted from the creation of the watch, whether other waits
      // run or not; a beat that has passed is skipped.
      const due = this.origin + (Math.floor((this.now() - this.origin) / this.intervalMs) + 1) * this.intervalMs;
      const pause = new AbortController();
      this.pause = pause;
      await this.sleep(Math.max(0, due - this.now()), pause.signal);
      this.pause = undefined;
      // A pause the last wait ended takes no poll. The beat polls every wait that is in no poll still running, and the
      // loop waits for that poll unless a new wait comes: so a slow poll of other waits never holds back the first poll
      // of a new one, and each wait is in at most one poll at a time.
      if (!pause.signal.aborted) {
        const batch = [...this.entries].filter((entry) => !this.polling.has(entry));
        if (batch.length > 0) {
          const joined = new Promise<void>((resolve) => {
            this.joined = resolve;
          });
          await Promise.race([this.poll(batch, due), joined]);
          this.joined = undefined;
        }
      }
    }
    this.running = false;
  }

  private async poll(polled: Entry[], due: number): Promise<void> {
    let versions: Map<string, { status: string; version: string }>;
    let live: ReadonlySet<string>;
    const batch = polled;
    batch.forEach((entry) => this.polling.add(entry));
    try {
      versions = await this.store.sendVersions(polled);
      // Waits that ended during the read of the versions are not checked; without any, no session is read.
      polled = polled.filter((entry) => this.entries.has(entry));
      if (polled.length === 0) {
        return;
      }
      live = await this.liveSessions(polled);
    } catch {
      return;
    } finally {
      batch.forEach((entry) => this.polling.delete(entry));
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
