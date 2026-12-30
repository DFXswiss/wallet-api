import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { LiveEventKind, parseLiveNotification } from './live-events.channel';
import { LiveConnectionSource, LiveEventsListener } from './live-events.listener';
import type { LiveSink } from './live-events.stream';

export type LiveEventsLimits = {
  /** Open streams of one account; a further one closes the oldest. */
  perAccount: number;
  /** Open streams of the process; a further one is refused with 503 `LiveEventsBusy`. */
  perProcess: number;
  /** After a `changed` of an account, its notifications within this window go out as one further `changed`. */
  coalesceMs: number;
};

/**
 * 5 streams per account (a few devices and tabs); 2000 per process, far below what the heartbeat's session checks (one
 * query per stream every 15 s, about 133 per second at the cap) and the file descriptors of one process carry.
 */
export const LIVE_EVENTS_LIMITS: LiveEventsLimits = { perAccount: 5, perProcess: 2_000, coalesceMs: 100 };

/** Injection token of the limits; the tests set smaller ones. */
export const LIVE_EVENTS_LIMITS_TOKEN = 'LIVE_EVENTS_LIMITS';

/**
 * The open streams of this process by account, and the one `LISTEN` connection that feeds them (only while the
 * feature `liveUpdates` is on). A notification of an account reaches only that account's streams. The first one goes out
 * at once; those that follow within `coalesceMs` are merged into one `changed` with the union of their kinds at the end
 * of that window, so a single change waits for no timer and a burst sends at most one `changed` per window.
 */
@Injectable()
export class LiveEventsHub implements OnModuleInit, OnModuleDestroy {
  private readonly streams = new Map<string, LiveSink[]>();
  private readonly pending = new Map<string, { kinds: Set<LiveEventKind>; timer: NodeJS.Timeout }>();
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
    if (!notification || !this.streams.has(notification.accountId)) {
      return;
    }
    const { accountId, kinds } = notification;
    const entry = this.pending.get(accountId);
    if (entry) {
      kinds.forEach((kind) => entry.kinds.add(kind));
      return;
    }
    this.send(accountId, kinds);
  }

  /** Sends `changed` now and opens the window that joins what follows. */
  private send(accountId: string, changed: readonly LiveEventKind[]): void {
    const kinds = [...changed].sort();
    const following = new Set<LiveEventKind>();
    const timer = setTimeout(() => {
      this.pending.delete(accountId);
      if (following.size > 0) {
        this.send(accountId, [...following]);
      }
    }, this.limits.coalesceMs);
    this.pending.set(accountId, { kinds: following, timer });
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
