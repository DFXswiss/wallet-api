import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { SPARK_WALLET_SHARED, WalletNetworks } from '../config/wallet-networks';
import { EVM_NETWORK_IDS } from '../evm/evm-networks';
import { AssetStateStore } from '../prices/asset-states';
import { AssetStateWatch } from './asset-state-watch';
import {
  EVERY_ACCOUNT,
  LiveAssetChange,
  LiveEventKind,
  parseAssetNotification,
  parseLiveNotification,
  parseSyncedAssets,
} from './live-events.channel';
import { LiveConnectionSource, LiveEventsListener } from './live-events.listener';
import { LiveSink, assetsEvent } from './live-events.stream';

export type LiveEventsLimits = {
  /** Open streams of one account; a further one closes the oldest. */
  perAccount: number;
  /** Open streams of the process; a further one is refused with 503 `LiveEventsBusy`. */
  perProcess: number;
  /**
   * Notifications of one account within this window go out as one `changed` (`LiveEventsHub`), those of all assets as
   * one `assets`.
   */
  coalesceMs: number;
};

/**
 * 5 streams per account (a few devices and tabs); 2000 per process, far below what the heartbeat's session checks (one
 * query per stream every 15 s, about 133 per second at the cap) and the file descriptors of one process carry.
 */
export const LIVE_EVENTS_LIMITS: LiveEventsLimits = { perAccount: 5, perProcess: 2_000, coalesceMs: 100 };

/** Injection token of the limits; the tests set smaller ones. */
export const LIVE_EVENTS_LIMITS_TOKEN = 'LIVE_EVENTS_LIMITS';

/** The kinds that wait for the end of an account's window. */
type PendingChange = { kinds: Set<LiveEventKind>; timer: NodeJS.Timeout };

/**
 * The open streams of this process by account, and the one `LISTEN` connection that feeds them (only while the
 * feature `liveUpdates` is on). A notification of an account reaches only that account's streams, one of `EVERY_ACCOUNT`
 * all of them, and a kind whose routes are switched off here reaches none (`serves`: `deuroFrankencoin`, `evmHead` and
 * `spark` have such switches). Those of one account within `coalesceMs` are merged into one `changed` with the union of
 * their kinds. A notification of an asset reaches every open stream, because prices are the same for all: those within
 * `coalesceMs` are merged into one `assets` that names each asset once per change, built once for all streams. The same
 * event tells of an answer that time alone changes (`AssetStateWatch`), whose reads are per process, never per account
 * or stream.
 *
 * The kind `spark` never waits: each of its notifications is a `changed` of its own, at once, and leaves the window of
 * the other kinds as it is. What bounds their number is the database: a transaction sends one however many rows it
 * changed, and a write that changes nothing the wallet shows sends none (migration `1799573400000-SparkLiveEvents`).
 */
@Injectable()
export class LiveEventsHub implements OnModuleInit, OnModuleDestroy {
  private readonly streams = new Map<string, LiveSink[]>();
  private readonly pending = new Map<string, PendingChange>();
  private pendingAssets: { changes: Record<LiveAssetChange, Set<string>>; timer: NodeJS.Timeout } | undefined;
  private total = 0;
  private listener: LiveEventsListener | undefined;
  /** Tells what time alone changes in the prices, only while a stream is open. */
  private readonly states: AssetStateWatch;

  constructor(
    private readonly features: WalletFeatures,
    private readonly networks: WalletNetworks,
    private readonly connections: LiveConnectionSource,
    states: AssetStateStore,
    @Optional() @Inject(LIVE_EVENTS_LIMITS_TOKEN) private readonly limits: LiveEventsLimits = LIVE_EVENTS_LIMITS,
  ) {
    this.states = new AssetStateWatch(states, ({ price, history }) => {
      price.forEach((asset) => this.notifyAsset('price', asset));
      history.forEach((asset) => this.notifyAsset('history', asset));
    });
  }

  /** The number of open streams of the process. */
  get open(): number {
    return this.total;
  }

  /** The accounts with an open stream. */
  accountIds(): string[] {
    return [...this.streams.keys()];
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
    this.states.close();
    this.pending.forEach((entry) => clearTimeout(entry.timer));
    this.pending.clear();
    clearTimeout(this.pendingAssets?.timer);
    this.pendingAssets = undefined;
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
    if (this.total === 1) {
      this.states.start();
    }
    const excess = list.length + 1 - this.limits.perAccount;
    list.slice(0, Math.max(0, excess)).forEach((oldest) => oldest.close());
    return () => this.remove(accountId, sink);
  }

  /** Takes one payload of the channel. */
  notify(payload: string | undefined): void {
    const synced = parseSyncedAssets(payload);
    if (synced) {
      this.states.announced(synced);
      this.states.refresh();
      return;
    }
    const changed = parseAssetNotification(payload);
    if (changed) {
      this.states.announced([changed.asset]);
      this.notifyAsset(changed.change, changed.asset);
      return;
    }
    const notification = parseLiveNotification(payload);
    if (!notification) {
      return;
    }
    const { accountId } = notification;
    const kinds = notification.kinds.filter((kind) => this.serves(kind, accountId));
    if (kinds.length === 0) {
      return;
    }
    if (accountId === EVERY_ACCOUNT) {
      [...this.streams.keys()].forEach((id) => this.queue(id, kinds));
    } else if (this.streams.has(accountId)) {
      this.queue(accountId, kinds);
    }
  }

  /**
   * Whether this service has routes that answer the kind. The sync service has switches of its own, so a kind may be
   * notified while its routes answer 403 here. `chain` for every account is the node of the Waystone network, gone or
   * back; for one account it is any chain of that account.
   */
  private serves(kind: LiveEventKind, accountId: string): boolean {
    switch (kind) {
      case 'deuroFrankencoin':
        return this.features.isEnabled('dEUROFrankencoin') && this.networks.isEffective('Ethereum');
      case 'evmHead':
        return this.networks.anyEffective(EVM_NETWORK_IDS);
      case 'spark':
        // The Spark routes answer while the family is on and one of the two networks on the Spark wallet is.
        return this.networks.anyEffective(SPARK_WALLET_SHARED);
      case 'chain':
        return accountId !== EVERY_ACCOUNT || this.networks.isEffective('Waystone');
      default:
        return true;
    }
  }

  private queue(accountId: string, kinds: readonly LiveEventKind[]): void {
    if (kinds.includes('spark')) {
      this.send(accountId, ['spark']);
    }
    const waits = kinds.filter((kind) => kind !== 'spark');
    const entry = this.pending.get(accountId);
    if (entry) {
      waits.forEach((kind) => entry.kinds.add(kind));
    } else if (waits.length > 0) {
      const joined = new Set(waits);
      const timer = setTimeout(() => {
        this.pending.delete(accountId);
        this.send(accountId, [...joined].sort());
      }, this.limits.coalesceMs);
      this.pending.set(accountId, { kinds: joined, timer });
    }
  }

  /** Queues a change for the event `assets`: one the database told of, or one `AssetStateWatch` found. */
  private notifyAsset(change: LiveAssetChange, asset: string): void {
    if (this.total === 0) {
      return;
    }
    if (!this.pendingAssets) {
      const changes = { price: new Set<string>(), history: new Set<string>() };
      const timer = setTimeout(() => {
        this.pendingAssets = undefined;
        const event = assetsEvent({ price: [...changes.price].sort(), history: [...changes.history].sort() });
        [...this.streams.values()].flat().forEach((sink) => sink.assets(event));
        this.states.refresh();
      }, this.limits.coalesceMs);
      this.pendingAssets = { changes, timer };
    }
    this.pendingAssets.changes[change].add(asset);
  }

  private send(accountId: string, kinds: LiveEventKind[]): void {
    // A sink that closes while it is written to changes the list, so a copy is walked. The last one of the account may
    // have closed that way: then nobody is left to tell.
    [...(this.streams.get(accountId) ?? [])].forEach((sink) => sink.changed(kinds));
  }

  /** After the listener was reconnected: notifications may be lost, so every stream tells its client to reload. */
  private resync(): void {
    [...this.streams.values()].flat().forEach((sink) => sink.ready());
    this.states.announced();
    this.states.refresh();
  }

  private remove(accountId: string, sink: LiveSink): void {
    const list = this.streams.get(accountId) ?? [];
    const rest = list.filter((entry) => entry !== sink);
    if (rest.length === list.length) {
      return;
    }
    this.total -= 1;
    if (this.total === 0) {
      this.states.stop();
    }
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
