import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { EVERY_ACCOUNT, LiveEventKind, parseLiveNotification } from './live-events.channel';
import { LiveConnectionSource, LiveEventsListener } from './live-events.listener';
import type { LiveSink } from './live-events.stream';

export type LiveEventsLimits = {
  /** Open streams of one account; a further one closes the oldest. */
  perAccount: number;
  /** Open streams of the process; a further one is refused with 503 `LiveEventsBusy`. */
  perProcess: number;
  /** Notifications of one account within this window go out as one `changed` (`LiveEventsHub`). */
  coalesceMs: number;
};

/**
 * 5 streams per account (a few devices and tabs); 2000 per process, far below what the heartbeat's session checks (one
 * query per stream every 15 s, about 133 per second at the cap) and the file descriptors of one process carry.
 */
export const LIVE_EVENTS_LIMITS: LiveEventsLimits = { perAccount: 5, perProcess: 2_000, coalesceMs: 100 };

/** Injection token of the limits; the tests set smaller ones. */
export const LIVE_EVENTS_LIMITS_TOKEN = 'LIVE_EVENTS_LIMITS';

/** The kinds that wait for the end of an account's window; `afterSpark`: the window follows a `changed` with `spark`. */
type PendingChange = { kinds: Set<LiveEventKind>; timer: NodeJS.Timeout; afterSpark: boolean };

/**
 * The open streams of this process by account, and the one `LISTEN` connection that feeds them (only while the
 * feature `liveUpdates` is on). A notification of an account reaches only that account's streams, one of `EVERY_ACCOUNT`
 * all of them. Those of one account within `coalesceMs` are merged into one `changed` with the union of their kinds. One
 * that names `spark` does not wait: it goes out at once with what waits already, and what follows within `coalesceMs` is
 * merged in the same way, so a burst sends at most one `changed` per window after it. An account without a Spark change
 * gets the same events as without this rule.
 */
@Injectable()
export class LiveEventsHub implements OnModuleInit, OnModuleDestroy {
  private readonly streams = new Map<string, LiveSink[]>();
  private readonly pending = new Map<string, PendingChange>();
  private total = 0;
  private listener: LiveEventsListener | undefined;

  constructor(
    private readonly features: WalletFeatures,
    private readonly connections: LiveConnectionSource,
    @Optional() @Inject(LIVE_EVENTS_LIMITS_TOKEN) private readonly limits: LiveEventsLimits = LIVE_EVENTS_LIMITS,
  ) {}

  /** The number of open streams of the process. */
  get open(): number {
    return this.total;
  }

  get listening(): boolean {
    return this.listener?.listening ?? false;
  }

  onModuleInit(): void {
    if (!this.features.isEnabled('liveUpdates')) {
      return;
    }
    this.listener = new LiveEventsListener(
      this.connections,
      (payload) => this.notify(payload),
      () => this.resync(),
    );
    this.listener.start();
  }

  /**
   * Ends every stream and the listener when the application closes. Here, not in a shutdown hook: Nest closes the HTTP
   * server before those, and it waits for the open streams.
   */
  onModuleDestroy(): void {
    this.listener?.stop();
    this.pending.forEach((entry) => clearTimeout(entry.timer));
    this.pending.clear();
    [...this.streams.values()].flat().forEach((sink) => sink.close());
  }

  /**
   * Checks whether a stream of the account may open: 503 `LiveEventsBusy` when the process is full, unless the account
   * is at its own limit, whose oldest stream then gives its place. Call before the stream writes anything.
   */
  assertRoom(accountId: string): void {
    const own = this.streams.get(accountId)?.length ?? 0;
    if (this.total >= this.limits.perProcess && own < this.limits.perAccount) {
      throw walletError(503, 'LiveEventsBusy');
    }
  }

  /** Adds an open stream; closes the oldest of the account beyond its limit. Returns the removal. */
  add(accountId: string, sink: LiveSink): () => void {
    const list = this.streams.get(accountId) ?? [];
    this.streams.set(accountId, [...list, sink]);
    this.total += 1;
    const excess = list.length + 1 - this.limits.perAccount;
    list.slice(0, Math.max(0, excess)).forEach((oldest) => oldest.close());
    return () => this.remove(accountId, sink);
  }

  /** Takes one payload of the channel. */
  notify(payload: string | undefined): void {
    const notification = parseLiveNotification(payload);
    if (notification?.accountId === EVERY_ACCOUNT) {
      [...this.streams.keys()].forEach((accountId) => this.queue(accountId, notification.kinds));
    } else if (notification && this.streams.has(notification.accountId)) {
      this.queue(notification.accountId, notification.kinds);
    }
  }

  private queue(accountId: string, kinds: readonly LiveEventKind[]): void {
    const entry = this.pending.get(accountId);
    const joined = new Set([...(entry?.kinds ?? []), ...kinds]);
    if (kinds.includes('spark') && !entry?.afterSpark) {
      clearTimeout(entry?.timer);
      this.send(accountId, joined);
    } else if (entry) {
      entry.kinds = joined;
    } else {
      this.openWindow(accountId, joined, false);
    }
  }

  /** Joins what comes within the window to `kinds` and sends it at the end, if there is anything. */
  private openWindow(accountId: string, kinds: Set<LiveEventKind>, afterSpark: boolean): void {
    const timer = setTimeout(() => {
      const joined = (this.pending.get(accountId) as PendingChange).kinds;
      this.pending.delete(accountId);
      if (joined.size > 0) {
        this.send(accountId, joined);
      }
    }, this.limits.coalesceMs);
    this.pending.set(accountId, { kinds, timer, afterSpark });
  }

  /** Sends `changed` now; one that names `spark` opens the window that joins what follows. */
  private send(accountId: string, changed: ReadonlySet<LiveEventKind>): void {
    const kinds = [...changed].sort();
    if (changed.has('spark')) {
      this.openWindow(accountId, new Set(), true);
    }
    // A window exists only while the account has a stream: the removal of its last stream ends it. A sink that closes
    // while it is written to changes the list, so a copy is walked.
    [...(this.streams.get(accountId) as LiveSink[])].forEach((sink) => sink.changed(kinds));
  }

  /** After the listener was reconnected: notifications may be lost, so every stream tells its client to reload. */
  private resync(): void {
    [...this.streams.values()].flat().forEach((sink) => sink.ready());
  }

  private remove(accountId: string, sink: LiveSink): void {
    const list = this.streams.get(accountId) ?? [];
    const rest = list.filter((entry) => entry !== sink);
    if (rest.length === list.length) {
      return;
    }
    this.total -= 1;
    if (rest.length === 0) {
      this.streams.delete(accountId);
      const entry = this.pending.get(accountId);
      clearTimeout(entry?.timer);
      this.pending.delete(accountId);
    } else {
      this.streams.set(accountId, rest);
    }
  }
}
