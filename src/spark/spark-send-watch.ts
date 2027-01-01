import { Logger } from '@nestjs/common';
import { sendWaitPayload, sessionWaitPayload } from './spark-send-wait.channel';
import type { SparkStore } from './spark.store';

/** Which of the given sessions are live (`SessionAccountService.liveSessionIds`): one statement for all of them. */
export type SparkLiveSessions = (
  sessions: readonly { sessionId: string; accountId: string }[],
) => Promise<ReadonlySet<string>>;

/** A pause that ends early, without an error, when its `signal` aborts. */
export type SparkSleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const sparkSleep: SparkSleep = (ms, signal) =>
  new Promise((resolve) => {
    // An aborted pause ends at once and leaves no timer behind.
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** The `GET send/:id` that is watched: its send, and the session of the request (`jti`). */
export type SparkSendWatched = { accountId: string; id: string; sessionId: string };

/** What a wait compares with and when it ends unchanged. */
export type SparkSendPause = {
  /** The status and the version of the row the request read (`SparkStore.sendVersion`). */
  seen: { status: string; version: string };
  /** The time the wait ends unchanged: `waitSeconds` after the request began, or the expiry of its token if earlier. */
  deadline: number;
  /** Aborts when the client has gone. */
  signal: AbortSignal;
};

/** One registration of the watch, made before the first read of its request. */
export type SparkSendRegistration = {
  /**
   * Waits for an event of the send or the session, at once over when one came since the registration or since the last
   * wait. Answers when it ended: the time the event was taken or the client was seen gone, at the latest the deadline.
   */
  until(pause: SparkSendPause): Promise<number>;
  /**
   * The request read a change of its send, or the end of its session, after its last wait. Ran that wait to its deadline
   * and comes the event not within `LATE_EVENT_MS` either, only the read at the deadline found the change: that is logged
   * as a defect of the event path. The request does not wait for it.
   */
  foundChange(): void;
  /** Ends the registration. */
  close(): void;
};

/** How long after the read at a deadline its event may still come: it may be on its way while the request reads. */
export const LATE_EVENT_MS = 1_000;

/** A wait that runs; `end` answers false when it had ended already. */
type Wait = { seen: SparkSendPause['seen']; end: (at: number) => boolean };

type Entry = SparkSendWatched & {
  /** An event came that no wait has taken yet. */
  woken: boolean;
  /** The last wait ran to its deadline, and no event came since. */
  overdue: boolean;
  /** The wait that runs now. */
  wait?: Wait;
};

/**
 * The waiting `GET send/:id` of the process (`SparkService.awaitSend`). A wait ends by an event: the triggers of the
 * migration `1799573280000-SparkSendWait` notify every change of a send and every end of a session in the transaction
 * that makes it, and the `LISTEN` connection of the process hands each payload to `notify` (`SparkSendEvents`). While
 * requests wait, no statement runs for them, neither per request nor per process.
 *
 * A request registers before its first read, so an event that arrives between that read and the start of its wait is
 * kept and ends the wait at once. An event only wakes the request, which then reads and checks on its own and waits
 * again when nothing changed for it: an event may be older than what the request read.
 *
 * Notifications sent while nobody listened are lost. After every connect of the listener `resync` compares all waiting
 * requests once, with one statement for the sends and one for the sessions, wakes those that missed a change, and logs
 * them as a defect of the event path.
 *
 * Each wait also ends at its deadline and as soon as its client has gone, by its own timer or signal; an early end stops
 * the timer. A change that only the read after the deadline finds is logged as a defect of the event path too
 * (`foundChange`). The end at a deadline is the scheduled time, so a timer that ran late leaves its delay in the request's
 * logged time.
 */
export class SparkSendWatch {
  /** The registrations by the payloads that wake them. */
  private readonly entries = new Map<string, Set<Entry>>();

  constructor(
    private readonly store: Pick<SparkStore, 'sendVersions'>,
    private readonly liveSessions: SparkLiveSessions,
    private readonly now: () => number = Date.now,
    private readonly sleep: SparkSleep = sparkSleep,
    private readonly log: Pick<Logger, 'warn'> = new Logger('SparkSendWatch'),
  ) {}

  register(watched: SparkSendWatched): SparkSendRegistration {
    const entry: Entry = {
      accountId: watched.accountId,
      // PostgreSQL writes ids in lower case, in its payloads as well; the route accepts them in either.
      id: watched.id.toLowerCase(),
      sessionId: watched.sessionId.toLowerCase(),
      woken: false,
      overdue: false,
    };
    const payloads = [sendWaitPayload(entry.id), sessionWaitPayload(entry.sessionId)];
    for (const payload of payloads) {
      const set = this.entries.get(payload) ?? new Set();
      this.entries.set(payload, set.add(entry));
    }
    const remove = () => {
      for (const payload of payloads) {
        const set = this.entries.get(payload);
        if (set?.delete(entry) && set.size === 0) {
          this.entries.delete(payload);
        }
      }
    };
    let judged: Promise<void> | undefined;
    return {
      until: (pause) => this.until(entry, pause),
      foundChange: () => {
        if (entry.overdue) {
          judged ??= this.judge(entry);
        }
      },
      // While the event may still come the registration stays, to take it.
      close: () => (judged ? void judged.then(remove) : remove()),
    };
  }

  /** Takes one payload of the channel: wakes every registration of the send or the session it names. */
  notify(payload: string | undefined): void {
    this.entries.get(payload ?? '')?.forEach((entry) => {
      entry.woken = true;
      entry.overdue = false;
      entry.wait?.end(this.now());
    });
  }

  private async judge(entry: Entry): Promise<void> {
    await this.sleep(LATE_EVENT_MS);
    if (entry.overdue) {
      this.log.warn(
        `event path defect: a waiting send request had missed an event, found by the read at its deadline (send ${entry.id})`,
      );
    }
  }

  /**
   * The one comparison after a connect of the listener. It fails when a statement does; the listener then connects
   * again, so the gap is not left open.
   */
  async resync(): Promise<void> {
    const entries = new Set([...this.entries.values()].flatMap((set) => [...set]));
    const waiting: { entry: Entry; wait: Wait }[] = [];
    for (const entry of entries) {
      if (entry.wait) {
        waiting.push({ entry, wait: entry.wait });
      } else {
        // Its request reads now: what it read may be older than this connection, so its next wait ends at once.
        entry.woken = true;
      }
    }
    if (waiting.length === 0) {
      return;
    }
    const compared = waiting.map(({ entry }) => entry);
    const versions = await this.store.sendVersions(compared);
    // Read after the sends, so a change committed after a session ended finds the session ended.
    const live = await this.liveSessions(compared);
    // A wait that ended during the comparison needs nothing: its request reads again, after this connect.
    const missed = waiting.filter(({ entry, wait: { seen, end } }) => {
      const current = versions.get(entry.id);
      const same = current?.status === seen.status && current.version === seen.version && live.has(entry.sessionId);
      return !same && end(this.now());
    });
    if (missed.length > 0) {
      this.log.warn(
        `event path defect: ${missed.length} of ${waiting.length} waiting send requests had missed an event, found by the comparison after a connect`,
      );
    }
  }

  private until(entry: Entry, { seen, deadline, signal }: SparkSendPause): Promise<number> {
    return new Promise((resolve) => {
      const timer = new AbortController();
      const onAbort = () => end(this.now());
      const end = (at: number): boolean => {
        if (entry.wait !== wait) {
          return false;
        }
        entry.wait = undefined;
        entry.woken = false;
        signal.removeEventListener('abort', onAbort);
        timer.abort();
        // Never past the deadline: what follows it is the request's own work.
        resolve(Math.min(at, deadline));
        return true;
      };
      const wait: Wait = { seen, end };
      entry.wait = wait;
      entry.overdue = false;
      if (entry.woken || signal.aborted) {
        end(this.now());
        return;
      }
      signal.addEventListener('abort', onAbort);
      void this.sleep(Math.max(0, deadline - this.now()), timer.signal).then(() => {
        entry.overdue = end(deadline);
      });
    });
  }
}
