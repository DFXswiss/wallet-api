import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { WalletNetworks } from '../config/wallet-networks';
import { EVM_NETWORK_IDS } from '../evm/evm-networks';
import type { Hex } from '../evm/evm-hex';
import { AssetStateStore } from '../prices/asset-states';
import { AssetStateWatch } from './asset-state-watch';
import { LiveEventAccounts } from './live-event-accounts';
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
  /** Notifications of one account within this window go out as one `changed`, those of all assets as one `assets`. */
  coalesceMs: number;
};

/**
 * 5 streams per account (a few devices and tabs); 2000 per process, far below what the heartbeat's session checks (one
 * query per stream every 15 s, about 133 per second at the cap) and the file descriptors of one process carry.
 */
export const LIVE_EVENTS_LIMITS: LiveEventsLimits = { perAccount: 5, perProcess: 2_000, coalesceMs: 100 };

/** Changed addresses one statement looks up the accounts of (`LiveEventAccounts`). */
export const ADDRESSES_PER_LOOK = 1_000;

/** Injection token of the limits; the tests set smaller ones. */
export const LIVE_EVENTS_LIMITS_TOKEN = 'LIVE_EVENTS_LIMITS';

/**
 * The open streams of this process by account, and the one `LISTEN` connection that feeds them (only while the
 * feature `liveUpdates` is on). A notification of an account reaches only that account's streams, one of an address those
 * of the accounts that have it, one of `EVERY_ACCOUNT` all of them, and a kind whose routes are switched off here reaches
 * none; the notifications of one account within `coalesceMs` are merged into one `changed` with the union of their kinds.
 * A notification of an asset reaches every open stream, because prices are the same for all: those within `coalesceMs`
 * are merged into one `assets` that names each asset once per change, built once for all streams. The same event tells
 * of an answer that time alone changes (`AssetStateWatch`), whose reads are per process, never per account or stream.
 */
@Injectable()
export class LiveEventsHub implements OnModuleInit, OnModuleDestroy {
  private readonly streams = new Map<string, LiveSink[]>();
  private readonly pending = new Map<string, { kinds: Set<LiveEventKind>; timer: NodeJS.Timeout }>();
  private pendingAssets: { changes: Record<LiveAssetChange, Set<string>>; timer: NodeJS.Timeout } | undefined;
  private total = 0;
  private readonly log = new Logger(LiveEventsHub.name);
  /** The addresses that changed and whose accounts are still to be looked up, each with its kinds. */
  private readonly changedAddresses = new Map<Hex, readonly LiveEventKind[]>();
  private lookingUp = false;
  private listener: LiveEventsListener | undefined;
  /** Tells what time alone changes in the prices, only while a stream is open. */
  private readonly states: AssetStateWatch;

  constructor(
    private readonly features: WalletFeatures,
    private readonly networks: WalletNetworks,
    private readonly connections: LiveConnectionSource,
    private readonly accounts: LiveEventAccounts,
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
    if ('address' in notification) {
      const { address, kinds } = notification;
      // Without a stream there is nobody to tell: a stream that opens now reads what is stored already.
      if (this.total > 0 && kinds.every((kind) => this.serves(kind, address))) {
        this.changedAddresses.set(address, kinds);
        void this.lookUp();
      }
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
   * Tells the accounts of the changed addresses, one look at the database at a time for up to `ADDRESSES_PER_LOOK` of those
   * that came meanwhile. Each look begins after the notification, so after the commit of the change: an account it does not
   * find registers the address later, and its registration tells it.
   */
  private async lookUp(): Promise<void> {
    if (this.lookingUp) {
      return;
    }
    this.lookingUp = true;
    while (this.changedAddresses.size > 0) {
      const changed = [...this.changedAddresses].slice(0, ADDRESSES_PER_LOOK);
      changed.forEach(([address]) => this.changedAddresses.delete(address));
      const accountIds = await this.accountsOf(changed.map(([address]) => address));
      const kinds = [...new Set(changed.flatMap(([, kinds]) => kinds))];
      accountIds.filter((id) => this.streams.has(id)).forEach((id) => this.queue(id, kinds));
    }
    this.lookingUp = false;
  }

  /**
   * The accounts with an open stream that have one of these addresses. A look that fails is made once more; when that fails
   * too, each of them can be meant: they all hear the kinds, as of a change that belongs to no account, and no more.
   */
  private async accountsOf(addresses: readonly Hex[]): Promise<string[]> {
    for (let look = 1; look <= 2; look += 1) {
      try {
        return await this.accounts.having(addresses, this.accountIds());
      } catch (error) {
        this.log.warn(`accounts of changed addresses not found, look ${look} of 2: ${(error as Error).message}`);
      }
    }
    return this.accountIds();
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
      case 'chain':
        return accountId !== EVERY_ACCOUNT || this.networks.isEffective('Waystone');
      default:
        return true;
    }
  }

  private queue(accountId: string, kinds: readonly LiveEventKind[]): void {
    const entry = this.pending.get(accountId);
    if (entry) {
      kinds.forEach((kind) => entry.kinds.add(kind));
      return;
    }
    const pending = new Set(kinds);
    const timer = setTimeout(() => this.flush(accountId, pending), this.limits.coalesceMs);
    this.pending.set(accountId, { kinds: pending, timer });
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

  private flush(accountId: string, pending: Set<LiveEventKind>): void {
    this.pending.delete(accountId);
    const kinds = [...pending].sort();
    // A pending change exists only while the account has a stream: the removal of its last stream drops it.
    (this.streams.get(accountId) as LiveSink[]).forEach((sink) => sink.changed(kinds));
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
