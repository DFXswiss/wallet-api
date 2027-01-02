import type { BalanceReloadSource } from '../balances/balance-reloads';
import type { JobResult } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import { AddressReloads } from './address-reloads';
import type { BitcoinChainConfig } from './bitcoin-config';
import {
  AddressSync,
  BitcoinStore,
  DescriptorRow,
  ProbationAddress,
  StoredBlock,
  WatchedAddress,
} from './bitcoin-store';
import {
  AnalysedTransaction,
  HistoryItem,
  addressFlows,
  addressScript,
  analyseTransaction,
  electrumStatus,
  parseHeader,
  scripthash,
} from './chain-data';
import { AddressChain } from '../../bitcoin/chain/wallet-descriptor';
import {
  RegisteredDescriptor,
  deriveRegisteredAddress,
  parseRegisteredDescriptor,
} from '../../bitcoin/chain/registered-descriptor';
import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../bitcoin/bitcoin-limits';
import { FeeHistogram, isFeeHistogram } from '../../bitcoin/fee-estimates';
import type { HealthCheck } from '../health-server';
import { ElectrumDisconnectedError, ElectrumError, ElectrumTimeoutError } from './electrum-client';
import { ElectrumRole, GROUPS_PER_STAGE, SUBSCRIPTIONS_AT_ONCE } from './electrum-connection';
import { SubscriptionProgress } from './subscription-progress';

/** The JSON-RPC error code of a method the server does not know: an Electrum server without the fee histogram. */
const JSON_RPC_METHOD_NOT_FOUND = -32601;

/** The part of the Electrum connection the sync uses. */
export type ElectrumApi = {
  readonly connected: boolean;
  /** The number of the current connection; a new one starts with nothing subscribed. */
  readonly connects: number;
  /** How many scripthashes the server confirmed on the current connection. */
  readonly subscribed: number;
  /** Whether a connect is still subscribing its stage of the wanted scripthashes again. */
  readonly resubscribing: boolean;
  readonly tip: { height: number; hex: string } | undefined;
  request<T>(method: string, params?: readonly unknown[]): Promise<T>;
  /**
   * In groups, one after the other; none is sent once `stop` (asked before each group) answers true, and the rest stays
   * wanted but not subscribed.
   */
  subscribe(scripthashes: readonly string[], stop?: () => boolean): Promise<Map<string, string | null>>;
  /** One at a time; none is sent once `stop` answers true, and the rest is unwatched all the same. */
  unsubscribe(scripthashes: readonly string[], stop?: () => boolean): Promise<void>;
  isSubscribed(scripthash: string): boolean;
  unwatch(scripthash: string): void;
  /** Every scripthash the connection keeps (subscribed now, or to be subscribed again). */
  watched(): string[];
};

/** What the reads of one address use of a connection. */
type ElectrumReads = Pick<ElectrumApi, 'tip' | 'request'>;

const SUBSCRIBE = 'blockchain.scripthash.subscribe';
const GET_HISTORY = 'blockchain.scripthash.get_history';

/** Names one request (method and parameters), to tell which request was the first timeout of a run. */
function timeoutKey(method: string, params: readonly unknown[]): string {
  return `${method} ${JSON.stringify(params)}`;
}

/**
 * Names every timeout on the connection of the relay minimum, its handshake included, in place of `timeoutKey`: that
 * handshake can ask for the same block header as the read of an address (the checkpoint of Mutinynet), and its timeout
 * must never pass for one of the address. No `timeoutKey` equals it: each of them has a space.
 */
const RELAY_FEE_TIMEOUT = 'relayFee';

/**
 * Longest history (entries of `blockchain.scripthash.get_history`) of a requested address without descriptor that the
 * sync follows. Anyone can ask to watch any address, and every status change of an address reads and writes its whole
 * history under the lock of the blockchain; a longer one is marked `HISTORY_TOO_LONG`, unsubscribed, and not read
 * again. electrs builds a whole history in memory before it answers, so a history far too long for this bound never
 * arrives: the first own timeout of its lookup, read after the server proved idle, marks such an address the same way
 * (`bookReadTimeout`). The addresses of registered descriptors are always followed.
 */
export const MAX_REQUESTED_ADDRESS_HISTORY = 5_000;

/** How often the address job stops watching requested addresses nobody asked for within the request window. */
export const EXPIRE_INTERVAL_MS = 60 * 60 * 1000;

/** How far back each address run looks again for requests newer than the last sync of their address. */
export const REQUEST_CURSOR_MARGIN_MS = 5 * 60 * 1000;

/** A requested address whose history is longer than {@link MAX_REQUESTED_ADDRESS_HISTORY}. */
class HistoryTooLong extends Error {}

/**
 * A read whose timeout would be booked at once (on probation, in a decision), refused while a connection of this sync
 * is still resubscribing after a reconnect: it is not sent, nothing is booked, and the address waits for a later run.
 */
class WaitForResubscription extends Error {}

/** A request of the control request, refused after a timeout of this run. */
class SentNothingAfterTimeout extends Error {}

/**
 * An address read that timed out: the timeout closed its connection, which may be open again by the time the failure
 * is booked, so the pass ends on the timeout itself.
 */
const TIMED_OUT = Symbol('timed out');

/**
 * An address read held while a connection resubscribes (`WaitForResubscription`): nothing booked, no timeout of the
 * run, and no turn taken on probation (`BitcoinStore.takeTurn`); the pass ends, and the address waits for a later run.
 */
const HELD = Symbol('held');

export type ChainSyncSettings = { gapLimit: number; reorgDepth: number; maxIndexLag: number };

/**
 * The Electrum methods the sync service calls. All of them are answered by electrs; fees, verbose transactions, and
 * the broadcast (step 6) electrs passes on to its node with its own credentials. The sync service has no RPC access to
 * Bitcoin Core.
 */
export const ELECTRUM_METHODS = [
  'server.version',
  'server.ping',
  'blockchain.headers.subscribe',
  'blockchain.block.header',
  'blockchain.block.headers',
  'blockchain.estimatefee',
  'blockchain.relayfee',
  'mempool.get_fee_histogram',
  'blockchain.scripthash.subscribe',
  'blockchain.scripthash.unsubscribe',
  'blockchain.scripthash.get_history',
  'blockchain.scripthash.listunspent',
  'blockchain.transaction.get',
  'blockchain.transaction.id_from_pos',
  'blockchain.transaction.broadcast',
] as const;

/** Confirmation targets asked at `blockchain.estimatefee`; they cover today's fee choices (1, 6, 144) and Esplora's. */
export const FEE_TARGETS = [1, 2, 3, 6, 12, 24, 144, 504, 1008];

/** The part of the mempool fee histogram that is stored: the highest rates down to this much vsize (four blocks). */
export const STORED_HISTOGRAM_VB = 4_000_000;

/**
 * The pairs of the histogram from the highest rate down to the first pair at which {@link STORED_HISTOGRAM_VB} is
 * reached, that pair included; the next-block rate reads only the top, and the stored row stays small.
 */
export function topOfHistogram(histogram: FeeHistogram): FeeHistogram {
  let ahead = 0;
  for (let index = 0; index < histogram.length; index += 1) {
    ahead += histogram[index][1];
    if (ahead >= STORED_HISTOGRAM_VB) {
      return histogram.slice(0, index + 1);
    }
  }
  return histogram;
}

/** Rounds of gap extension per address run; more continue in the next run. */
export const MAX_GAP_ROUNDS = 10;

/** Transactions fetched at the same time. */
export const FETCH_CONCURRENCY = 8;

/**
 * Addresses on probation (never synced, or failed before) read per round, one after the other on the probe
 * connection; a timeout ends the round, so a run costs at most one timeout per round, whatever the number of addresses.
 */
export const PROBE_BATCH = 20;

/** A script nobody pays to (OP_RETURN "wallet-sync control"): its subscription is part of the control request. */
export const CONTROL_SCRIPTHASH = scripthash(
  Buffer.concat([Buffer.from([0x6a, 19]), Buffer.from('wallet-sync control', 'ascii')]),
);

type Unspent = { tx_hash: string; tx_pos: number; height: number; value: number };

/** A database failure during the sync of one address: a failure of the run, never of the address. */
export class AddressStoreError extends Error {
  constructor(readonly failure: unknown) {
    super(`database failed: ${String(failure)}`);
  }
}

/** Runs one task at a time, in order. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * The Bitcoin sync of one blockchain (docs/sync-migration-plan.md, 2.2), over Electrum only: the tip, the lag of the
 * index behind its node, fees, every watched address (subscription, history, unspent outputs, raw transactions), block
 * headers per height for times and reorg detection, and the gap limit of the registered descriptors. The tip and an
 * address write never run at the same time, so a rollback never interleaves with an address write; the tip runs between
 * two addresses. Address work goes over Electrum connections of its own, so a timeout of an address never closes the
 * connection of the tip, the fees, and the broadcasts, and their requests never queue behind it in this client. That
 * does not isolate the server's work: electrs 0.12 serves all its connections one request after the other, so a slow
 * address lookup delays the requests of the other connections as well and can make them time out. Only a separate
 * Electrum server for the addresses on probation would isolate it. An address that fails is put into quarantine and
 * does not fail the run.
 */
export class BitcoinChainSync {
  private readonly notified = new Map<string, string | null>();
  /**
   * Scripthashes whose subscription failed: one the server refused in the stage of an address run goes back to
   * probation in that same run, without counting a failure, and one that timed out alone there becomes a suspect
   * (`demoteSubscribeFailures` in the `finally` of `subscribeStage`); one that failed at a (re)connect waits for
   * the next address run. The subscription that confirms an address after its read on probation, and the one of a
   * decision on a suspect, book the failure instead (`confirmAddress`, `judgeSuspects`).
   */
  private readonly subscribeFailures = new Map<string, Error>();
  /**
   * Confirmed addresses whose read or subscription timed out on the address connection; nothing is booked on them yet.
   * electrs serves all its connections one request after the other, so the timeout may belong to another address's slow
   * lookup ahead of it. The next run decides once the control request shows the server idle (`judgeSuspects`). A
   * suspect stays here until it is read, booked (`quarantine`), or no confirmed address any more, so a decision that a
   * timeout or a failure cut short is taken again by a later run.
   */
  private readonly suspects = new Map<string, Error>();
  /**
   * Whether any request to the server timed out during the current run, on any connection but the one of the relay
   * minimum (`onTimeout`: a read, a subscription, also of a reconnect that resubscribes while the run goes on, an
   * unsubscribe, a ping, the handshake of a connect, the control request, the tip, the fees, a broadcast), or a
   * subscription timed out before it (`subscribeFailures`). electrs finishes the lookup that timed out, so from then on the run sends no further request
   * to the server: no expiry, no control request (`serverWorks`), no decision, no subscription, no read (`guarded`), no
   * probe, no gap round. The subscriptions of a stage go out group by group and the unsubscribes of the expiry one at a
   * time, and both stop before the next one (`stop` of the connection); what is already sent cannot be withdrawn.
   */
  private runTimedOut = false;
  /**
   * The request (`timeoutKey`) that was the first timeout of this run, or `RELAY_FEE_TIMEOUT`, which is no request of an
   * address. Only that timeout can be its address's own; a later one may have waited behind the first lookup and books
   * nothing.
   */
  private firstTimeout: string | undefined;
  private readonly descriptors = new Map<string, RegisteredDescriptor>();
  /**
   * Whether `unsubscribed` holds every confirmed address that is not subscribed on the connection `loadedFor` (its
   * number). False after a start and after everything that can leave an address confirmed but not subscribed; the next
   * pass then loads every confirmed address again.
   */
  private loadedAll = false;
  private loadedFor = 0;
  /** The scripthashes of confirmed addresses still to subscribe, one stage per pass (`subscribeStage`). */
  private unsubscribed: string[] = [];
  /** Whether the last pass ended its stage with the server working and no timeout or reconnect in the way. */
  private stageDone = false;
  /** Whether the last pass read a whole `PROBE_BATCH` on probation, so more addresses may wait. */
  private probesLeft = false;
  /** Whether a pass of the run left addresses it was to read (`syncRows`). */
  private rowsLeft = false;
  private readonly progress = new SubscriptionProgress();
  /** Unix milliseconds of the next expiry of requested addresses (`expireRequested`); the first run expires. */
  private nextExpiry = 0;
  /** Requests made after this time are checked for a sync since (`requestedSinceSync`); null: all of them. */
  private requestCursor: Date | null = null;
  /** Whether a rollback left addresses to be read again that no address pass has looked for yet. */
  private rolledBack = false;
  private index: { indexHeight: number; nodeHeight: number | null; lagBlocks: number | null } | undefined;
  private readonly lock = new Mutex();
  /** The reloads of the balances accounts asked for, and which of their addresses are still to be read. */
  private readonly reloads: AddressReloads;

  constructor(
    private readonly chain: BitcoinChainConfig,
    private readonly settings: ChainSyncSettings,
    private readonly store: BitcoinStore,
    /** The Electrum connection; a function, since the connection is built with this sync as its handler. */
    private readonly electrumOf: () => ElectrumApi,
    private readonly metrics: SyncMetrics,
    private readonly log: SyncLogger,
    private readonly trigger: (job: 'tip' | 'addresses') => void,
    /** The connection of the confirmed addresses; the same as `electrumOf` when there is only one. */
    private readonly addressElectrumOf: () => ElectrumApi = electrumOf,
    /** The connection of the addresses on probation; the same as `addressElectrumOf` when there is no own one. */
    private readonly probeElectrumOf: () => ElectrumApi = addressElectrumOf,
    balanceReloads?: BalanceReloadSource,
    /** The connection of the relay minimum; the same as `electrumOf` when there is no own one. */
    private readonly relayFeeElectrumOf: () => ElectrumApi = electrumOf,
  ) {
    this.reloads = new AddressReloads(store, balanceReloads);
  }

  get blockchain(): string {
    return this.chain.network.blockchain;
  }

  /** The connection of the tip, the fees, and the broadcasts. */
  private get electrum(): ElectrumApi {
    return this.electrumOf();
  }

  private get addressElectrum(): ElectrumApi {
    return this.addressElectrumOf();
  }

  private get probeElectrum(): ElectrumApi {
    return this.probeElectrumOf();
  }

  private get labels() {
    return { blockchain: this.blockchain };
  }

  /** A status hash from Electrum; the address job compares it with the stored one. */
  onStatus(scripthash: string, status: string | null): void {
    this.notified.set(scripthash, status);
    this.trigger('addresses');
  }

  onHeader(): void {
    this.trigger('tip');
  }

  /**
   * A subscription the server refused or did not answer in time. In the batch of an address run, that run sends the
   * address back to probation (refused) or makes it a suspect (timed out); at a (re)connect, the next address run does.
   * When it was the subscription that confirms an address after its read on probation, or the one of a decision on a
   * suspect, the failure is booked instead.
   */
  onSubscribeFailed(scripthash: string, error: Error): void {
    this.subscribeFailures.set(scripthash, error);
    this.progress.decided();
    if (error instanceof ElectrumTimeoutError) {
      // Also reported by `onTimeout`, before this; the run sends nothing more from now on.
      this.noteTimeout(timeoutKey(SUBSCRIBE, [scripthash]));
    }
    this.trigger('addresses');
  }

  /**
   * A request that timed out on any connection of this blockchain, reported by the connection before its caller learns
   * of it, also when nobody waits for its answer (an unsubscribe, a ping, the handshake of a connect). One on the
   * connection of the relay minimum (`relayFee`) ends no address run: no address work goes over it, and what it asks
   * costs the server no lookup, so nothing says that the next address request fails as well. It still counts as the first
   * timeout of the run, under a name no request of an address has (`RELAY_FEE_TIMEOUT`): the server was slow before a
   * later one, which is then not booked on its address.
   */
  onTimeout(method: string, params: readonly unknown[], role?: ElectrumRole): void {
    if (role === 'relayFee') {
      this.noteTimeout(RELAY_FEE_TIMEOUT, false);
      return;
    }
    this.noteTimeout(timeoutKey(method, params));
  }

  /**
   * Further subscriptions on the address connection, the only one with subscriptions. More to come after a group: the
   * subscriptions are open (again), from the first group of a reconnect on.
   */
  onSubscribed(connects: number, subscribed: number): void {
    if (subscribed < this.addressElectrum.watched().length) {
      this.progress.begin();
    }
    this.progress.subscribed(connects, subscribed);
  }

  /** While subscriptions are open: when they last advanced (`SubscriptionProgress`); null otherwise. */
  get subscriptionsAdvancedAt(): number | null {
    return this.progress.advancedAt;
  }

  /**
   * The subscriptions for `/health`: `subscribed` of `total` confirmed addresses, degraded while some are not subscribed,
   * with `advancedAt`, the time of the last advance, while a start or a reconnect with more than one group subscribes
   * them (null otherwise). `total` is null before the first pass has read the addresses. Reads the memory only.
   */
  subscriptionHealth(): HealthCheck {
    const name = `bitcoin.${this.blockchain}.subscriptions`;
    const { subscribed } = this.addressElectrum;
    const { advancedAt, total } = this.progress;
    const wanted = this.addressElectrum.watched().length;
    if (advancedAt === null && subscribed >= wanted) {
      return { name, status: 'ok', subscribed, total: subscribed };
    }
    return {
      name,
      status: 'degraded',
      reason: 'subscribing the addresses',
      subscribed,
      total: total === null ? null : Math.max(total, wanted, subscribed),
      advancedAt: advancedAt === null ? null : new Date(advancedAt).toISOString(),
    };
  }

  /**
   * Records a timeout: the first one of a run is the only one that can be its address's own. With `endsRun` the run
   * sends nothing more.
   */
  private noteTimeout(key: string, endsRun = true): void {
    if (!this.runTimedOut) {
      this.firstTimeout ??= key;
    }
    this.runTimedOut ||= endsRun;
  }

  /**
   * Books a timeout that is the address's failure (on probation, a confirming subscription, a decision) when the first
   * timeout of this run was one of the address's own requests (`requests`, as `timeoutKey`); a later one may have
   * waited behind the first lookup, so nothing is booked and the address is tried again by a later run.
   */
  private async bookTimeout(scripthash: string, error: Error, requests: ReadonlySet<string>): Promise<void> {
    if (this.firstTimeout !== undefined && requests.has(this.firstTimeout)) {
      await this.quarantine(scripthash, error);
      return;
    }
    this.log.warn('address timed out behind an earlier timeout of this run, nothing booked', {
      blockchain: this.blockchain,
      error,
    });
  }

  /**
   * Books a timed-out read on probation or in a decision (`bookTimeout`). When the server proved idle before the read
   * (`serverIdle`: in a decision, or on probation after the control request passed, `syncRows`), the first timeout of
   * this run was its history lookup, and it is a requested address (no descriptor), it is refused like a history over
   * {@link MAX_REQUESTED_ADDRESS_HISTORY} at once: marked `HISTORY_TOO_LONG`, its rows deleted, and no longer watched
   * (no unsubscribe is sent after a timeout of the run; the timeout closed the connection, which does not subscribe it
   * again). electrs 0.12 builds a whole history in memory, has no limit, and goes on with a lookup after the client gave
   * up, so a history far too long never arrives and every lookup of it can cost the server a restart; quarantine and a
   * retry would only repeat that. A read without the proof could have waited behind a lookup an earlier run abandoned,
   * so it is booked as before.
   */
  private async bookReadTimeout(
    row: WatchedAddress,
    error: Error,
    sent: ReadonlySet<string>,
    serverIdle: boolean,
  ): Promise<void> {
    const hash = row.scripthash as string;
    const lookup = timeoutKey(GET_HISTORY, [hash]);
    if (!serverIdle || row.descriptorId !== null || this.firstTimeout !== lookup || !sent.has(lookup)) {
      await this.bookTimeout(hash, error, sent);
      return;
    }
    // Under the chain lock, like every write of address rows, so it never interleaves with a rollback.
    if (!(await this.lock.run(() => this.store.refuseAfterHistoryTimeout(row.address)))) {
      await this.quarantine(hash, error);
      return;
    }
    this.log.warn('address refused', { blockchain: this.blockchain, reason: 'history lookup timed out' });
    this.progress.decided();
    this.addressElectrum.unwatch(hash);
    this.suspects.delete(hash);
    this.metrics.inc('wallet_sync_bitcoin_address_syncs_total', 'Address syncs by result.', {
      ...this.labels,
      result: 'history_timed_out',
    });
  }

  /**
   * Whether a connection of this sync is still resubscribing after a reconnect. electrs serves all its connections in
   * one queue and the timer of each request starts at its turn on its own connection, so none of these subscriptions
   * times out, while a request of another connection sent now waits behind them with its timer running.
   */
  private get resubscribing(): boolean {
    return this.electrum.resubscribing || this.addressElectrum.resubscribing || this.probeElectrum.resubscribing;
  }

  /**
   * The reads of one address on this connection, recorded in `sent` (as `timeoutKey`); after a timeout of this run they
   * send nothing and fail at once like a timeout, because the server may still be busy with that lookup. With
   * `timeoutIsOwn` (on probation, in a decision: a timeout would be booked at once) they also send nothing while a
   * connection resubscribes (`WaitForResubscription`): the timeout could then belong to those subscriptions.
   */
  private guarded(electrum: ElectrumReads, sent: Set<string>, timeoutIsOwn: boolean): ElectrumReads {
    return {
      get tip() {
        return electrum.tip;
      },
      // The reads of an address always name their parameters.
      request: <T>(method: string, params: readonly unknown[]) => {
        if (this.runTimedOut) {
          return Promise.reject<T>(new ElectrumTimeoutError(method));
        }
        if (timeoutIsOwn && this.resubscribing) {
          return Promise.reject<T>(new WaitForResubscription());
        }
        sent.add(timeoutKey(method, params));
        return electrum.request<T>(method, params);
      },
    };
  }

  // ---- tip and reorgs ----------------------------------------------------------------------------------------------

  /**
   * The tip of the Electrum index (`blockchain.headers.subscribe`), reorg detection and new headers, and the height of
   * the node behind the index, measured through the index: the coinbase of the index tip
   * (`blockchain.transaction.id_from_pos`) has `confirmations` in electrs' verbose `blockchain.transaction.get`, which
   * is the node's `getrawtransaction`; the node is `confirmations - 1` blocks ahead of the index. Last, once the tip is
   * stored, it starts the refresh of the lowest fee rate the node relays and does not wait for it
   * ({@link refreshRelayFee}): this job runs at the start, after every (re)connect and with every new block header.
   */
  async syncTip(): Promise<JobResult> {
    const tip = this.electrum.connected ? this.electrum.tip : undefined;
    if (!tip) {
      this.index = undefined;
      throw new Error(`${this.blockchain} Electrum not connected`);
    }
    const tipHash = parseHeader(tip.hex).hash;
    const nodeHeight = await this.nodeHeight(tip.height);
    await this.lock.run(async () => {
      await this.detectReorg(tip.height);
      await this.addNewBlocks(tip.height);
    });
    await this.store.saveTip(tip.height, tipHash, nodeHeight);
    const lagBlocks = nodeHeight === null ? null : Math.max(0, nodeHeight - tip.height);
    this.index = { indexHeight: tip.height, nodeHeight, lagBlocks };
    this.metrics.set(
      'wallet_sync_bitcoin_tip_height',
      'Newest block height by source.',
      { ...this.labels, source: 'electrum' },
      tip.height,
    );
    if (nodeHeight !== null) {
      this.metrics.set(
        'wallet_sync_bitcoin_tip_height',
        'Newest block height by source.',
        { ...this.labels, source: 'node' },
        nodeHeight,
      );
      this.metrics.set(
        'wallet_sync_bitcoin_index_lag_blocks',
        'Blocks the Electrum index is behind its node.',
        this.labels,
        lagBlocks as number,
      );
    }
    this.refreshRelayFee();
  }

  /** The index state for `/health`: degraded while the index is more than `maxIndexLag` blocks behind, or unknown. */
  indexHealth(): HealthCheck {
    const name = `bitcoin.${this.blockchain}.index`;
    if (!this.electrum.connected) {
      return { name, status: 'degraded', reason: 'Electrum not connected' };
    }
    if (!this.index) {
      return { name, status: 'degraded', reason: 'index not reached yet' };
    }
    const { indexHeight, nodeHeight, lagBlocks } = this.index;
    if (lagBlocks === null) {
      return { name, status: 'degraded', reason: 'node height unknown', indexHeight, nodeHeight, lagBlocks };
    }
    return lagBlocks > this.settings.maxIndexLag
      ? { name, status: 'degraded', reason: 'index behind node', indexHeight, nodeHeight, lagBlocks }
      : { name, status: 'ok', indexHeight, nodeHeight, lagBlocks };
  }

  private async nodeHeight(indexHeight: number): Promise<number | null> {
    try {
      const coinbase = await this.electrum.request<string>('blockchain.transaction.id_from_pos', [indexHeight, 0]);
      const tx = await this.electrum.request<{ confirmations?: unknown }>('blockchain.transaction.get', [
        coinbase,
        true,
      ]);
      if (typeof tx.confirmations === 'number' && tx.confirmations > 0) {
        return indexHeight + tx.confirmations - 1;
      }
      this.log.warn('node height unknown', { blockchain: this.blockchain, reason: 'no confirmations' });
    } catch (error) {
      this.log.warn('node height unknown', { blockchain: this.blockchain, error });
    }
    return null;
  }

  private async header(height: number, electrum: ElectrumReads = this.electrum): Promise<StoredBlock> {
    const hex = await electrum.request<string>('blockchain.block.header', [height]);
    const header = parseHeader(hex);
    return { height, hash: header.hash, time: header.time };
  }

  /** Compares the stored hashes of the newest blocks with the server's headers; rolls back above the fork point. */
  private async detectReorg(electrumHeight: number): Promise<void> {
    const stored = await this.store.recentBlocks(this.settings.reorgDepth);
    const comparable = stored.filter((block) => block.height <= electrumHeight);
    if (comparable.length === 0) {
      return;
    }
    let fork: number | undefined;
    for (const block of comparable) {
      if ((await this.header(block.height)).hash === block.hash) {
        fork = block.height;
        break;
      }
    }
    const top = stored[0].height;
    const forkHeight = fork ?? comparable[comparable.length - 1].height - 1;
    if (forkHeight >= top) {
      return;
    }
    const addresses = await this.store.rollback(forkHeight);
    this.rolledBack = true;
    this.metrics.inc('wallet_sync_bitcoin_reorgs_total', 'Reorgs detected and rolled back.', this.labels);
    this.log.warn('reorg rolled back', {
      blockchain: this.blockchain,
      forkHeight,
      previousTip: top,
      depth: top - forkHeight,
      addresses,
    });
    this.trigger('addresses');
  }

  /** Stores the headers from the newest stored block (at most `reorgDepth` back) to the server's tip. */
  private async addNewBlocks(electrumHeight: number): Promise<void> {
    const [newest] = await this.store.recentBlocks(1);
    const start = Math.max(newest ? newest.height + 1 : 0, electrumHeight - this.settings.reorgDepth + 1, 0);
    if (start > electrumHeight) {
      return;
    }
    const answer = await this.electrum.request<{ count: number; hex: string }>('blockchain.block.headers', [
      start,
      electrumHeight - start + 1,
    ]);
    const blocks: StoredBlock[] = [];
    let previous = newest && newest.height === start - 1 ? newest.hash : undefined;
    for (let index = 0; index < answer.count; index++) {
      const header = parseHeader(answer.hex.slice(index * 160, (index + 1) * 160));
      if (previous !== undefined && header.previousHash !== previous) {
        // The chain changed under us; the next run detects the reorg.
        break;
      }
      blocks.push({ height: start + index, hash: header.hash, time: header.time });
      previous = header.hash;
    }
    await this.store.saveBlocks(blocks);
  }

  /** A database call of an address sync: its failure is the run's, never the address's. */
  private async stored<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw new AddressStoreError(error);
    }
  }

  /** The headers of the heights the cache lacks, read from the server before the chain lock is taken. */
  private async missingBlocks(heights: readonly number[], electrum: ElectrumReads): Promise<Map<number, StoredBlock>> {
    const known = await this.stored(() => this.store.blocksAt(heights));
    const fetched = await mapLimit(
      heights.filter((height) => !known.has(height)),
      FETCH_CONCURRENCY,
      (height) => this.header(height, electrum),
    );
    return new Map(fetched.map((block) => [block.height, block]));
  }

  /**
   * Hash and time of each height, under the chain lock: a stored block wins over one read before (a reorg may have
   * replaced it meanwhile), the others are cached; a height that a rollback removed meanwhile is read again.
   */
  private async blocks(
    heights: readonly number[],
    read: Map<number, StoredBlock>,
    electrum: ElectrumReads,
  ): Promise<Map<number, StoredBlock>> {
    const known = await this.stored(() => this.store.blocksAt(heights));
    const missing = heights.filter((height) => !known.has(height) && !read.has(height));
    const fetched = await mapLimit(missing, FETCH_CONCURRENCY, (height) => this.header(height, electrum));
    const added = [...[...read.values()].filter((block) => !known.has(block.height)), ...fetched];
    await this.stored(() => this.store.saveBlocks(added));
    added.forEach((block) => known.set(block.height, block));
    return known;
  }

  // ---- fees --------------------------------------------------------------------------------------------------------

  /**
   * `blockchain.estimatefee` per target (electrs asks its node's `estimatesmartfee`), stored in sat/vB; targets the
   * node cannot estimate yet (answer -1) are left out. With them the mempool fee histogram of
   * `mempool.get_fee_histogram` (the next-block rate of feature `nextBlockFee`, `nextBlockFeeRate`), stored whatever
   * that switch says: its top {@link STORED_HISTOGRAM_VB}, or null when the server refuses it or answers something
   * else, so a server without it never stops the estimates.
   */
  async syncFees(): Promise<void> {
    if (!this.electrum.connected) {
      throw new Error(`${this.blockchain} Electrum not connected`);
    }
    const estimates: Record<string, number> = {};
    for (const target of FEE_TARGETS) {
      const answer = await this.electrum.request<number | null>('blockchain.estimatefee', [target]);
      if (typeof answer === 'number' && answer > 0) {
        // BTC/kvB to sat/vB.
        estimates[String(target)] = Math.round(answer * 1e8) / 1000;
      }
    }
    await this.store.saveFees(estimates, await this.feeHistogram());
  }

  /** Whether the last refresh of the relay minimum failed: a failure is logged when it starts, not with every run. */
  private relayFeeFailed = false;
  /** The refresh of the relay minimum under way; it never rejects. */
  private relayFeeRefresh: Promise<void> | undefined;

  /**
   * Starts a refresh of the relay minimum and waits for nothing: neither its answer nor its write may hold back the tip
   * job, whose next run a new block header waits for. At most one is under way; a run that finds one starts none. While
   * its connection is down there is nothing to read: the connection logs that itself, and its connect triggers the tip
   * job again (`onHeader`).
   */
  private refreshRelayFee(): void {
    if (this.relayFeeRefresh || !this.relayFeeElectrumOf().connected) {
      return;
    }
    this.relayFeeRefresh = this.syncRelayFee().finally(() => {
      this.relayFeeRefresh = undefined;
    });
  }

  /** Resolves once no refresh of the relay minimum is under way; a stopped connection ends the read of one at once. */
  async relayFeeSettled(): Promise<void> {
    await this.relayFeeRefresh;
  }

  /**
   * Stores the lowest rate the node relays, by which wallet-api judges the fee of a prepared payment
   * (`blockchain.relayfee`, which electrs reads with its node's `getnetworkinfo`), in sat/vB; null when the server answers
   * without a positive number. When it refuses the method or does not answer, or when the write fails, nothing is stored:
   * the rate of before stands with its own read time, and wallet-api stops judging by it once that is too old. It is the
   * fixed minimum (`-minrelaytxfee`); the higher one of a full mempool is in no method of Electrum protocol 1.4. Electrum
   * sends no event when it changes, so the tip job refreshes it (docs/sync-service.md, "Process"). Never throws.
   */
  private async syncRelayFee(): Promise<void> {
    const method = 'blockchain.relayfee';
    let failure = 'relay fee not read';
    try {
      const answer = await this.relayFeeElectrumOf().request<unknown>(method, []);
      const answeredAt = performance.now();
      failure = 'relay fee not stored';
      // BTC/kvB to sat/vB, as the estimates.
      const rate = typeof answer === 'number' && Number.isFinite(answer) ? Math.round(answer * 1e8) / 1000 : 0;
      await this.store.saveRelayFee(rate > 0 ? rate : null, answeredAt);
      this.relayFeeFailed = false;
    } catch (error) {
      if (!this.relayFeeFailed) {
        this.relayFeeFailed = true;
        // The Electrum client and the database reject with errors only.
        this.log.warn(failure, { blockchain: this.blockchain, method, error: (error as Error).name });
      }
    }
  }

  /**
   * The top of the mempool fee histogram, or null (see `syncFees`). A server that does not know the method (JSON-RPC
   * "method not found") is expected and logs nothing; every other failure (another error answer, a timeout, a lost
   * connection) is logged as a warning with the method and the error's name, and still stores null.
   */
  private async feeHistogram(): Promise<FeeHistogram | null> {
    const method = 'mempool.get_fee_histogram';
    let answer: unknown;
    try {
      answer = await this.electrum.request<unknown>(method, []);
    } catch (error) {
      if (!(error instanceof ElectrumError && error.code === JSON_RPC_METHOD_NOT_FOUND)) {
        this.log.warn('mempool fee histogram not read', {
          blockchain: this.blockchain,
          method,
          // The Electrum client rejects with errors only.
          error: (error as Error).name,
        });
      }
      return null;
    }
    return isFeeHistogram(answer) ? topOfHistogram(answer) : null;
  }

  // ---- addresses ---------------------------------------------------------------------------------------------------

  /**
   * One run of the address work: first the confirmed addresses (synced before, not failed since) on the address
   * connection, then at most `PROBE_BATCH` addresses on probation per round on the probe connection; a full batch
   * triggers the next run for the rest. A round subscribes
   * at most one stage of the confirmed addresses (`subscribeStage`); while some are left, the run triggers the next one,
   * so after a start with many addresses a newly requested one is read after a stage, not after all of them. An address on
   * probation whose read or confirming subscription times out, and an address that fails otherwise while the server
   * answers the control request, is quarantined and counted, not a failure of the run. A confirmed address whose read or
   * subscription times out on the address connection becomes a suspect instead, with nothing booked: electrs serves its
   * connections one request after the other, so the timeout may belong to another address's slow lookup; the next run
   * first decides on the suspects (`judgeSuspects`). After any timeout of a run (`runTimedOut`: every request that a
   * connection reports to `onTimeout`, on any but the one of the relay minimum: a read, a subscription of the batch,
   * confirming or in a decision, of a reconnect, an unsubscribe of the expiry or of an address over the history bound, a
   * ping, a handshake, a control request, the tip or the fees; and a subscription that timed out at a reconnect before the run), the run
   * sends no further request to the server, which may still be busy with that lookup: no expiry,
   * no control request (`serverWorks` refuses it, so a refusal of the same batch is not booked), no decision, no
   * subscription, no read (`guarded`), no probe, no further gap round (a used descriptor address triggers the next run,
   * so it extends its gap); the subscriptions of a stage and the unsubscribes of the expiry stop before the next group
   * or the next one. The
   * status hashes the run took go back to the next run (`endAfterTimeout`), and a suspect whose decision was cut short
   * stays a suspect. While a connection resubscribes after a reconnect, no read whose timeout would be booked at once
   * (on probation, in a decision) is sent: the pass ends, nothing is booked, and the address waits for a later run.
   * While the address connection resubscribes, the run sends no batch subscription and no expiry either, so no second
   * series of subscriptions or unsubscriptions runs beside it at the server; a later run sends them. Only
   * the first timeout of a run can be booked as an address's own (`bookTimeout`); a request
   * already on its way when another one timed out may time out behind it and books nothing. The run fails, and books nothing
   * on the address it was at, when the address connection is not connected at its start, when a connection is lost
   * during a read or a subscription (the batch of the confirmed addresses, or the subscription that confirms an address
   * after its read on probation), when the server fails the control request after the read or the confirming
   * subscription of an address failed other than by a timeout, when the server fails the control request before the
   * suspects are decided or before the first requested address of a probe pass is read, or when the database fails. A
   * failed control request while refused batch subscriptions are
   * handled fails nothing: nothing is booked, every confirmed address is loaded again, and the run goes on. A timeout
   * closes its connection. After a timed-out read or decision the remaining addresses of that connection wait for the
   * next run, and the run does not fail; a timed-out subscription that was sent alone fails its scripthash, and the
   * other subscriptions still open on that connection are lost, which fails the run. The timeout of a group of several
   * subscriptions names no address: the whole group is lost, which fails the run, and the connection sends each of them
   * alone from then on. After a failed run every confirmed address is loaded again, and so it is on every new
   * connection, so none stays synced but unsubscribed. The chain lock is taken per gap extension and per address write, never
   * for the whole run, so the tip runs in between. First of all the run takes up the reloads of the balances accounts
   * asked for (`AddressReloads`), before it asks the server anything; their confirmed addresses are read after everything
   * else (`readReloads`), where a change goes first, and the others by the probe.
   *
   * `requestedSince` is the time of the earliest request that left work for this run (`BitcoinStore.requestWork`), null
   * without one: the run looks at the requests from there on, also when their transaction ended so late that an earlier
   * run went past that time without seeing them.
   */
  async syncAddresses(requestedSince: Date | null = null): Promise<void> {
    await this.reloads.look();
    if (requestedSince && this.requestCursor && requestedSince <= this.requestCursor) {
      // The time has microseconds in the database and milliseconds here, and the cursor itself is left out.
      this.requestCursor = new Date(requestedSince.getTime() - 1);
    }
    if (!this.addressElectrum.connected) {
      throw new Error(`${this.blockchain} Electrum not connected`);
    }
    // A subscription that timed out before the run (at a reconnect) counts for it; none of them is this run's own.
    this.runTimedOut = [...this.subscribeFailures.values()].some((error) => error instanceof ElectrumTimeoutError);
    this.firstTimeout = undefined;
    this.probesLeft = false;
    this.rowsLeft = false;
    if (!this.runTimedOut) {
      // Unsubscribes expired addresses: requests to the server, whose answers nobody awaits; a timeout of one is reported
      // (`onTimeout`) and ends the run.
      await this.lock.run(() => this.expireRequested());
    }
    for (let round = 0; round < MAX_GAP_ROUNDS; round++) {
      await this.lock.run(() => this.extendGaps());
      const descriptorUsed = await this.syncChangedAddresses();
      if (!descriptorUsed) {
        break;
      }
      if (round === MAX_GAP_ROUNDS - 1) {
        this.trigger('addresses');
      }
    }
    if (this.probesLeft) {
      // The rest right after this run, not at the next interval: a wallet's window is two batches.
      this.trigger('addresses');
    }
    await this.readReloads();
    // A run that sent no stage (a decision or a reconnect in the way) triggers nothing: it would repeat without a pause.
    if (this.stageDone && this.unsubscribed.length > 0) {
      this.trigger('addresses');
    } else if (this.stageDone) {
      // Only now, not after the last stage: its reads can take longer than a job may go without a success.
      this.progress.finish();
    }
    if (this.reloads.goesOn) {
      this.trigger('addresses');
    }
    this.metrics.set(
      'wallet_sync_bitcoin_watched_addresses',
      'Watched addresses.',
      this.labels,
      await this.store.countAddresses(),
    );
    this.metrics.set(
      'wallet_sync_bitcoin_failing_addresses',
      'Watched addresses whose last sync or subscription failed: in quarantine, or back on probation until a probe reads them.',
      this.labels,
      await this.store.countFailing(),
    );
  }

  /**
   * Whether the last run of {@link syncAddresses} ended without a failure but left work to a later one: a timeout or a
   * reconnect cut it short, a suspect waits for its decision, or confirmed addresses have to be loaded and subscribed
   * again. The job repeats it after a pause (`Work.unfinished`), which a slow server gets that way too.
   */
  get unfinished(): boolean {
    return this.rowsLeft || this.suspects.size > 0 || !this.loadedAll;
  }

  /**
   * At most every {@link EXPIRE_INTERVAL_MS}: stops watching the addresses without descriptor that nobody asked for
   * within `REQUESTED_ADDRESSES_WINDOW_DAYS` (without activity) or `REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS` (with
   * activity): rows and expired requests deleted, scripthashes unsubscribed on the address connection (the only one with
   * subscriptions). Runs under the chain lock, so it never interleaves with a rollback or an address write.
   */
  private async expireRequested(): Promise<void> {
    const now = Date.now();
    if (now < this.nextExpiry || this.addressElectrum.resubscribing) {
      // While a reconnect resubscribes on the address connection, its unsubscribes would run beside that resubscription
      // at the server; nothing expires now, and a later run expires.
      return;
    }
    const scripthashes = await this.store.expireRequested(
      REQUESTED_ADDRESSES_WINDOW_DAYS,
      REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
    );
    this.nextExpiry = now + EXPIRE_INTERVAL_MS;
    if (scripthashes.length > 0) {
      // No further unsubscribe after a timeout of this run; the rest is unwatched all the same.
      await this.addressElectrum.unsubscribe(scripthashes, () => this.runTimedOut);
      this.log.info('requested addresses expired', { blockchain: this.blockchain, addresses: scripthashes.length });
    }
    // Addresses whose rows went with their descriptor (a deleted imported seed) are no longer followed.
    await this.unsubscribeOrphans(this.addressElectrum.watched());
  }

  /**
   * Unsubscribes the scripthashes that no longer have a watched address; the rest stay as they are. Like every request
   * of a run, nothing is sent after a timeout of this run (`runTimedOut`) or while a reconnect resubscribes; a later
   * sweep unsubscribes them. A notification of such an address meanwhile finds no row and books nothing.
   */
  private async unsubscribeOrphans(scripthashes: readonly string[]): Promise<void> {
    if (scripthashes.length === 0 || this.runTimedOut || this.addressElectrum.resubscribing) {
      return;
    }
    const known = await this.store.knownScripthashes(scripthashes);
    const orphans = scripthashes.filter((hash) => !known.has(hash));
    if (orphans.length > 0) {
      await this.addressElectrum.unsubscribe(orphans, () => this.runTimedOut);
      this.log.info('addresses without row unsubscribed', { blockchain: this.blockchain, addresses: orphans.length });
    }
  }

  /**
   * The addresses the reloads of the balances wait for, the last reads of a run and one after the other: before each of
   * them the run looks whether the server told of a change, in the mempool or in a block, or a rollback left addresses to
   * be read again, and reads those first. So a change waits for one address of a reload at most, never for the rest of
   * the pass. A change of a descriptor address ends the pass: the next run follows at once, extends the gap, and goes on
   * with the reloads. Nothing is read while a timeout of this run or a suspect is undecided.
   */
  private async readReloads(): Promise<void> {
    const wanted = this.reloads.next();
    if (wanted.length === 0) {
      return;
    }
    try {
      for (const row of await this.store.addressesByScripthash(wanted)) {
        if ((this.notified.size > 0 || this.rolledBack) && (await this.syncChangedAddresses(false))) {
          this.trigger('addresses');
          return;
        }
        if (this.runTimedOut || this.suspects.size > 0) {
          return;
        }
        if (!this.reloads.waitsFor(row.address) || !this.addressElectrum.isSubscribed(row.scripthash as string)) {
          // Read with a change meanwhile, or not subscribed: a later stage subscribes it.
          continue;
        }
        const { used, cut } = await this.syncRows([row], this.addressElectrum, 'confirmed');
        if (used && row.electrumStatus === null) {
          // First known as used by this read: the next run extends the gap of its descriptor.
          this.trigger('addresses');
        }
        if (cut) {
          this.endAfterTimeout(false, new Map());
          return;
        }
      }
    } catch (error) {
      // As after any failed run, the next one loads every confirmed address.
      this.loadedAll = false;
      throw error;
    }
  }

  /** The confirmed addresses, then with `probe` those on probation; answers whether a descriptor address is used. */
  private async syncChangedAddresses(probe = true): Promise<boolean> {
    const statuses = new Map(this.notified);
    this.notified.clear();
    this.rolledBack = false;
    try {
      // After a timeout of this run (`runTimedOut`), on any connection but `relayFee`, the run sends no further request
      // to the server: electrs may still be busy with that lookup (it finishes it), so a probe read, a control request
      // or a read of a further gap round behind it would time out as well and put a good address into quarantine or fail
      // the run. The rest waits for the next run; a used descriptor address triggers it at once, so it extends the gap.
      const confirmedUsed = await this.syncConfirmedAddresses(statuses);
      if (this.runTimedOut || this.suspects.size > 0) {
        // Also while a timeout on the address connection is still undecided.
        return this.endAfterTimeout(confirmedUsed, statuses);
      }
      const probedUsed = probe && (await this.probeAddresses());
      if (this.runTimedOut) {
        return this.endAfterTimeout(confirmedUsed || probedUsed, statuses);
      }
      return confirmedUsed || probedUsed;
    } catch (error) {
      // An address the run synced on probation may be confirmed in the database but not subscribed yet (the run ended
      // before its subscription): the next run loads every confirmed address and subscribes the ones that are not.
      this.loadedAll = false;
      this.keepNotifications(statuses);
      throw error;
    }
  }

  /**
   * Puts the status hashes a run took back for the next run, unless a newer one arrived meanwhile. The next run compares
   * each with the stored one again, so an address the run did not read (the pass was cut) is read then, and one it read
   * is not read again (its stored status is the new one).
   */
  private keepNotifications(statuses: ReadonlyMap<string, string | null>): void {
    statuses.forEach((status, hash) => {
      if (!this.notified.has(hash)) {
        this.notified.set(hash, status);
      }
    });
  }

  /**
   * Ends the gap rounds of a run after a timeout; a used descriptor address has the next run extend its gap. The
   * timeout may have come from another connection, which leaves the address connection open: no resubscription brings
   * the status hashes of the confirmed addresses again, so the ones the run took go back to the next run
   * (`keepNotifications`), as after a failed run. A step the timeout skipped or did not book (a confirming subscription
   * of an address synced on probation, a subscription that timed out behind an earlier timeout, a stage stopped after
   * its first groups) can leave an address confirmed in the database but not subscribed: the next run
   * loads every confirmed address and subscribes the ones that are not, as after a failed run.
   */
  private endAfterTimeout(used: boolean, statuses: ReadonlyMap<string, string | null>): false {
    this.loadedAll = false;
    this.keepNotifications(statuses);
    if (used) {
      this.trigger('addresses');
    }
    return false;
  }

  /**
   * The control request, on the chain connection: the server's tip, the coinbase of its tip block from the node, and
   * the subscription of a script nobody pays to, four requests one after the other. When it fails, a failure of an
   * address is the server's, not the address's. Every control request goes through here. Each of its four requests is
   * sent only while no timeout of this run is known (also one another connection reported while an earlier request of
   * it was on its way), because electrs would answer it only after the lookup that timed out: once one is known, the
   * rest is not sent and the control request counts as failed, so nothing is booked.
   */
  private async serverWorks(): Promise<boolean> {
    const request = <T>(method: string, params?: readonly unknown[]): Promise<T> =>
      this.runTimedOut ? Promise.reject<T>(new SentNothingAfterTimeout()) : this.electrum.request<T>(method, params);
    try {
      const { height } = await request<{ height: number }>('blockchain.headers.subscribe');
      const coinbase = await request<string>('blockchain.transaction.id_from_pos', [height, 0]);
      await request('blockchain.transaction.get', [coinbase, true]);
      await request('blockchain.scripthash.subscribe', [CONTROL_SCRIPTHASH]);
      return true;
    } catch (error) {
      if (error instanceof SentNothingAfterTimeout) {
        this.log.warn('Electrum control request not sent after a timeout of this run', { blockchain: this.blockchain });
      } else {
        this.log.warn('Electrum control request failed', { blockchain: this.blockchain, error });
      }
      return false;
    }
  }

  /**
   * Confirmed addresses whose subscription failed among others (at a connect, or in the batch of a run): one that timed
   * out becomes a suspect (`judgeSuspects` decides on a later run) and ends the requests of this run; one the server
   * refused goes back to probation without a failure counted, and the probe reads it alone and decides. When the
   * control request fails, or is not sent because a subscription of the same batch or another request of this run
   * timed out, the refusal is not booked: every confirmed address not subscribed is subscribed again by a later run,
   * which decides on it then.
   */
  private async demoteSubscribeFailures(): Promise<void> {
    const failures: [string, Error][] = [];
    for (const [hash, error] of this.subscribeFailures) {
      if (error instanceof ElectrumTimeoutError) {
        // `runTimedOut` is set already (`onSubscribeFailed`, or at the start of the run).
        this.suspects.set(hash, error);
      } else {
        failures.push([hash, error]);
      }
    }
    this.subscribeFailures.clear();
    if (failures.length === 0) {
      return;
    }
    if (!(await this.serverWorks())) {
      this.loadedAll = false;
      this.log.warn('Electrum subscriptions failed at the server', {
        blockchain: this.blockchain,
        failed: failures.length,
      });
      return;
    }
    for (const [hash, error] of failures) {
      await this.store.demote(hash, error);
    }
    this.log.warn('Electrum subscriptions failed, addresses back on probation', {
      blockchain: this.blockchain,
      failed: failures.length,
    });
  }

  /**
   * Decides on the suspects, before the confirmed addresses are read: first the control request on the chain
   * connection, which electrs answers only after every lookup ahead of it. When it fails, the server is still busy or
   * fails: nothing is booked, and the run fails. When it passes, each suspect is subscribed (when it is not) and read
   * alone, each right after the server proved idle, so a timeout now is the address's own and puts it into quarantine;
   * the first one ends the decisions and the pass of this run. A suspect that is no confirmed address any more is
   * dropped. After a timeout of this run (also a subscription that timed out at a reconnect before it) nothing is sent
   * and the decisions wait for the next run. A suspect leaves `suspects` only when it is read, booked (`quarantine`), or
   * dropped: one whose decision a timeout cut short without booking it (it came behind an earlier timeout,
   * `bookTimeout`), or a failure ended (the connection is gone, the server fails), is decided again by a later run.
   * Answers whether a descriptor address is used, and whether the decisions ended early (`cut`: a timeout, or the
   * connection is gone).
   */
  private async judgeSuspects(): Promise<{ used: boolean; cut: boolean }> {
    const [first] = this.suspects.values();
    if (!first) {
      return { used: false, cut: false };
    }
    if (this.runTimedOut) {
      return { used: false, cut: true };
    }
    if (!(await this.serverWorks())) {
      throw new Error(`${this.blockchain} Electrum server failing: ${first.message}`);
    }
    let used = false;
    for (const hash of [...this.suspects.keys()]) {
      const [row] = await this.store.addressesByScripthash([hash]);
      if (this.runTimedOut) {
        // A subscription of a reconnect timed out meanwhile: nothing more is sent, this one waits for a later run.
        return { used, cut: true };
      }
      if (!row) {
        this.suspects.delete(hash);
        continue;
      }
      if (!this.addressElectrum.isSubscribed(hash)) {
        await this.addressElectrum.subscribe([hash]);
        const failure = this.subscribeFailures.get(hash);
        if (failure) {
          this.subscribeFailures.delete(hash);
          if (failure instanceof ElectrumTimeoutError) {
            // Booked (`quarantine` ends the suspicion), or kept for a later run when it came behind another timeout.
            await this.bookTimeout(hash, failure, new Set([timeoutKey(SUBSCRIBE, [hash])]));
            return { used, cut: true };
          }
          // Booked, or the server fails: the run fails and the suspect stays.
          await this.bookFailure(hash, failure);
          continue;
        }
        if (!this.addressElectrum.isSubscribed(hash)) {
          // Not connected: still wanted, and decided on a later run.
          return { used, cut: true };
        }
      }
      const result = await this.syncRows([row], this.addressElectrum, 'verdict');
      used ||= result.used;
      if (result.cut) {
        // A timeout of its read was booked (`quarantine` ends the suspicion), or it came behind another timeout, or the
        // connection was gone: then the suspect stays for a later run.
        return { used, cut: true };
      }
      // Read, or refused and booked.
      this.suspects.delete(hash);
    }
    return { used, cut: false };
  }

  /**
   * Subscribes an address that synced on probation alone on the address connection, right after its read. The server
   * taking it confirms the address. Not answering in time is a further failure of the address (its pause doubles) at
   * once, like a timed-out read on probation: the server has just answered the read of this address, so nothing of this
   * run waits ahead of the subscription, and a control request would wait behind its lookup and time out as well.
   * Refusing it is a further failure too, unless the control request fails as well. Answers `TIMED_OUT` after a timeout,
   * which closed the address connection; when an earlier timeout of the run came first, nothing is booked
   * (`bookTimeout`).
   */
  private async confirmAddress(hash: string): Promise<typeof TIMED_OUT | undefined> {
    const statuses = await this.addressElectrum.subscribe([hash]);
    const failure = this.subscribeFailures.get(hash);
    if (failure) {
      this.subscribeFailures.delete(hash);
      if (failure instanceof ElectrumTimeoutError) {
        await this.bookTimeout(hash, failure, new Set([timeoutKey(SUBSCRIBE, [hash])]));
        return TIMED_OUT;
      }
      await this.bookFailure(hash, failure);
      return undefined;
    }
    // Not connected: still wanted, subscribed at the next connect, and confirmed by a later probe.
    for (const [subscribed, status] of statuses) {
      this.notified.set(subscribed, status);
      await this.store.confirm(subscribed);
    }
    return undefined;
  }

  /**
   * Books a failure on the address when the control request passes; otherwise the server fails: nothing is booked, the
   * run fails, and the confirmed addresses are subscribed again.
   */
  private async bookFailure(hash: string, error: Error): Promise<void> {
    if (!(await this.serverWorks())) {
      this.loadedAll = false;
      throw new Error(`${this.blockchain} Electrum server failing: ${error.message}`);
    }
    await this.quarantine(hash, error);
  }

  /**
   * Puts the address into quarantine: no longer watched until its pause ends, and counted as a failed sync. That is the
   * decision on a suspect as well.
   */
  private async quarantine(hash: string, error: Error): Promise<void> {
    this.log.warn('address sync failed', { blockchain: this.blockchain, error });
    this.progress.decided();
    this.addressElectrum.unwatch(hash);
    await this.store.quarantine(hash, error);
    this.suspects.delete(hash);
    this.metrics.inc('wallet_sync_bitcoin_address_syncs_total', 'Address syncs by result.', {
      ...this.labels,
      result: 'error',
    });
  }

  /**
   * Subscribes the next stage of the confirmed addresses that are not subscribed (`GROUPS_PER_STAGE` groups): the ones
   * of `first` (scripthashes) before those left from earlier stages. `connects` is the connection `unsubscribed` was
   * loaded for. Their status hashes go to `statuses`. A refused subscription is handled here; a lost connection throws,
   * and the next run loads all of them again. After a timeout of this run, on any connection but `relayFee`, no further
   * group is sent. Answers the rows of the stage, read anew, so an address that is no confirmed one any more is left
   * out.
   */
  private async subscribeStage(
    first: readonly string[],
    connects: number,
    statuses: Map<string, string | null>,
  ): Promise<WatchedAddress[]> {
    const waiting = [...new Set([...first, ...this.unsubscribed])].filter(
      (hash) => !this.addressElectrum.isSubscribed(hash),
    );
    this.progress.setTotal(this.addressElectrum.subscribed + waiting.length);
    const stage = waiting.slice(0, GROUPS_PER_STAGE * SUBSCRIPTIONS_AT_ONCE);
    const rows = await this.store.addressesByScripthash(stage);
    const confirmed = new Set(rows.map((row) => row.scripthash as string));
    const rest = new Set(waiting.slice(stage.length));
    let groups = GROUPS_PER_STAGE;
    try {
      const answers = await this.addressElectrum.subscribe(
        stage.filter((hash) => confirmed.has(hash)),
        () => this.runTimedOut || groups-- <= 0,
      );
      answers.forEach((status, hash) => statuses.set(hash, status));
      this.unsubscribed = waiting.filter(
        (hash) =>
          rest.has(hash) ||
          (confirmed.has(hash) && !this.addressElectrum.isSubscribed(hash) && !this.subscribeFailures.has(hash)),
      );
      this.loadedAll = true;
      this.loadedFor = connects;
    } finally {
      await this.demoteSubscribeFailures();
    }
    // Not while the server fails (`demoteSubscribeFailures`): then the addresses are loaded and subscribed again.
    this.stageDone = this.loadedAll;
    return rows;
  }

  /**
   * The confirmed addresses, on the address connection: a stage of those not subscribed, the ones an account asked for
   * and the changed ones first (`subscribeStage`), then the subscribed ones read again where the status changed, a
   * rollback asked for it, or an account asked for the address after its last sync (`requestedSinceSync`, so the account
   * sees it after this pass), the longest unsynced first. The addresses a reload of the balances waits for are among the
   * first to be subscribed, and read later (`readReloads`). Before them, the suspects of earlier runs are decided
   * (`judgeSuspects`). Answers whether a descriptor address is used.
   */
  private async syncConfirmedAddresses(statuses: Map<string, string | null>): Promise<boolean> {
    this.stageDone = false;
    await this.demoteSubscribeFailures();
    const judged = await this.judgeSuspects();
    if (judged.cut) {
      // A timeout (of a decision, or before it) or the connection is gone: the rest waits for the next run.
      return judged.used;
    }
    // Read before the addresses: a connection that opens meanwhile has them loaded again by the next run.
    const connects = this.addressElectrum.connects;
    if (!this.loadedAll || this.loadedFor !== connects) {
      this.unsubscribed = (await this.store.confirmedAddresses()).map((row) => row.scripthash as string);
    }
    const loaded = await this.store.pendingConfirmedAddresses();
    const notifiedRows = await this.store.addressesByScripthash([...statuses.keys()]);
    const requested = await this.store.requestedSinceSync(this.requestCursor);
    const resync = new Set(requested.rows.map((row) => row.address));
    const toRead = this.reloads.next();
    const reloading = toRead.length === 0 ? [] : await this.store.addressesByScripthash(toRead);
    const known = [...requested.rows, ...notifiedRows, ...loaded, ...reloading];
    let staged: WatchedAddress[] = [];
    if (this.runTimedOut) {
      // A timeout of this run (also of a reconnect meanwhile): no stage, no read; the rest waits for the next run.
      return judged.used;
    }
    if (this.addressElectrum.resubscribing) {
      // A reconnect still resubscribes on the address connection: a stage now would run beside it at the server and send
      // again the scripthashes it has not reached yet. The rest stays not subscribed, and a later run loads every
      // confirmed address and subscribes the ones that are not; the subscribed ones are read below.
      this.loadedAll = false;
      this.unsubscribed = [];
    } else {
      staged = await this.subscribeStage(
        known.map((row) => row.scripthash as string),
        connects,
        statuses,
      );
    }
    if (this.runTimedOut) {
      // A request timed out during the stage: the server may still be busy with its lookup, so no address is read in
      // this run; the cursor stays.
      return judged.used;
    }
    const names = new Set<string>();
    const rows = [...known, ...staged].filter((row) => !names.has(row.address) && names.add(row.address));
    const isChanged = (row: WatchedAddress) =>
      row.status !== 'synced' ||
      resync.has(row.address) ||
      (statuses.has(row.scripthash as string) && statuses.get(row.scripthash as string) !== row.electrumStatus);
    const changed = rows
      .filter((row) => this.addressElectrum.isSubscribed(row.scripthash as string) && isChanged(row))
      .sort((a, b) => (a.syncedAt as Date).getTime() - (b.syncedAt as Date).getTime());
    // A requested row that is not subscribed now is left out of this pass: its subscription was refused or timed out
    // (on probation again, or nothing booked while the server fails), or the connection is down.
    const everyRequestedRead = requested.rows.every((row) =>
      this.addressElectrum.isSubscribed(row.scripthash as string),
    );
    const { used, cut } = await this.syncRows(changed, this.addressElectrum, 'confirmed');
    if (everyRequestedRead && !cut && this.addressElectrum.connected) {
      // Every requested row was subscribed and read in this pass (a read that failed otherwise than by a timeout put the
      // row into quarantine, out of the confirmed addresses); later passes look at newer requests only, with a margin for
      // requests whose transaction started earlier but committed later (one that took longer than the margin takes the
      // cursor back with the work it left, `syncAddresses`). When a requested row was left out, or a timeout
      // closed the connection (also when it is open again by now), the cursor stays and the same requests are looked at
      // again, however long that takes.
      this.requestCursor = new Date(requested.now.getTime() - REQUEST_CURSOR_MARGIN_MS);
    }
    return judged.used || used;
  }

  /**
   * Addresses on probation (never synced, or failed and out of quarantine), at most `PROBE_BATCH`, one after the other
   * on the probe connection; a timeout closes it and ends the pass, also when it reconnects meanwhile. An address that
   * syncs is confirmed and subscribed on the address connection right after its read, before the next one is read; a
   * timeout of that subscription ends the pass as well. An address that is no address of this network is marked as an
   * error and left out; it never stops the others. Every address read (or refused) takes the turn of the account it was
   * read for (`BitcoinStore.takeTurn`) at once, before its confirmation, so that account's next address is due behind
   * the accounts that wait, also when the pass ends early: a read that timed out took its turn whether or not its
   * timeout was booked. An address the pass did not reach (after a timeout of this run, or the connection is gone) and
   * a read held while a connection resubscribes take nothing. Answers whether a descriptor address is used.
   */
  private async probeAddresses(): Promise<boolean> {
    const rows: ProbationAddress[] = [];
    const listed = await this.store.probationAddresses(PROBE_BATCH);
    for (const row of listed) {
      if (row.scripthash === null) {
        let hash: string;
        try {
          hash = scripthash(addressScript(row.address, this.chain.network));
        } catch {
          this.log.warn('address refused', { blockchain: this.blockchain, reason: 'not an address of this network' });
          this.metrics.inc('wallet_sync_bitcoin_address_syncs_total', 'Address syncs by result.', {
            ...this.labels,
            result: 'invalid',
          });
          await this.store.markAddressError(row.address, new Error(`not an address of ${this.blockchain}`));
          await this.store.takeTurn(row.turnAccountId);
          continue;
        }
        row.scripthash = hash;
        await this.store.setScripthash(row.address, hash);
      }
      rows.push(row);
    }
    const { used, cut } = await this.syncRows(rows, this.probeElectrum, 'probation', (row) =>
      this.store.takeTurn(row.turnAccountId),
    );
    // After a timeout or a lost connection the rest waits for the repetition (`unfinished`), so a slow server gets its
    // pause.
    this.probesLeft = listed.length === PROBE_BATCH && !cut;
    return used;
  }

  /**
   * Syncs the rows one after the other until a read times out or the connection is gone; answers whether a descriptor
   * address is used, and whether rows were left for the next run (`cut`: a timeout, which also sets `runTimedOut`, a read
   * held while a connection resubscribes, or the connection is gone). `pass` says whose a timeout is: on `probation`
   * (each address alone after its read is confirmed by its subscription, `confirmAddress`) and in a `verdict`
   * (`judgeSuspects`) it is the address's own and puts it into quarantine; among the `confirmed` addresses it makes the
   * address a suspect, decided on a later run. On probation, the first requested address (no descriptor) of the pass is
   * read only after the control request passed; when it does not pass, the run fails. `read` follows every row whose read was sent and ended (synced, failed,
   * timed out, or refused for its long history), before its confirmation and before the next one starts; not a row the
   * pass did not reach, nor a read held while a connection resubscribes (`HELD`), nor one that a lost connection or a
   * failing database ended.
   */
  private async syncRows<T extends WatchedAddress>(
    rows: readonly T[],
    electrum: ElectrumApi,
    pass: 'confirmed' | 'probation' | 'verdict',
    read: (row: T) => Promise<void> = async () => undefined,
  ): Promise<{ used: boolean; cut: boolean }> {
    let ok = 0;
    let descriptorUsed = false;
    let cut = false;
    // Whether the server has proved idle before the next read: a decision follows the control request
    // (`judgeSuspects`), and every read of a pass follows the answer to the one before it.
    let idle = pass === 'verdict';
    for (const row of rows) {
      if (!electrum.connected || this.runTimedOut) {
        // Lost before this row, or a timeout of this run (also of a reconnect meanwhile); the rest waits for the next run.
        cut = true;
        break;
      }
      // The first requested address of a pass on probation is read only after the control request passed: a lookup an
      // earlier run abandoned is done then, so a timeout of its history lookup is its own and refuses it
      // (`bookReadTimeout`). When it fails or times out, the server is busy or fails: no requested address is read,
      // nothing is booked or taken, and the run fails, as before a decision (`judgeSuspects`). While a connection
      // resubscribes, the read is held (`guarded`) and no control request is sent either.
      if (pass === 'probation' && row.descriptorId === null && !idle && !this.resubscribing) {
        if (!(await this.serverWorks())) {
          throw new Error(`${this.blockchain} Electrum server failing: control request before a requested address`);
        }
        idle = true;
      }
      const used = await this.syncAddressOrQuarantine(row, electrum, pass !== 'confirmed', idle);
      if (used === HELD) {
        // Not read: nothing booked, no turn taken; the address waits for a later run.
        cut = true;
        break;
      }
      await read(row);
      if (used === TIMED_OUT) {
        // The timeout closed the connection, which may have reconnected while the failure was booked; one timeout per
        // run, the rest waits for the next run.
        cut = true;
        break;
      }
      if (used !== undefined) {
        ok++;
        this.progress.read();
        descriptorUsed ||= used && row.descriptorId !== null;
        // Alone and before the next read; a status that differs from the stored one is read again by the next pass. Not
        // after a timeout of this run: the address is then confirmed in the database but not subscribed, and the next
        // run subscribes it (`endAfterTimeout` has it load every confirmed address).
        if (
          pass === 'probation' &&
          (this.runTimedOut || (await this.confirmAddress(row.scripthash as string)) === TIMED_OUT)
        ) {
          cut = true;
          break;
        }
      }
    }
    this.metrics.inc(
      'wallet_sync_bitcoin_address_syncs_total',
      'Address syncs by result.',
      { ...this.labels, result: 'ok' },
      ok,
    );
    this.rowsLeft ||= cut;
    return { used: descriptorUsed, cut };
  }

  /**
   * Syncs one address; answers whether it is used, or `undefined` when it was not synced: it failed and was put into
   * quarantine (it is no longer watched until then), or it is a requested address whose history is too long (marked,
   * unsubscribed, and left out until a descriptor derives it; no failure of the run or of the address). A timeout
   * answers `TIMED_OUT`, without a control request: with `timeoutIsOwn` it is the address's failure (an own timeout of a
   * requested address's history lookup refuses it, `bookReadTimeout`); otherwise the
   * address becomes a suspect and nothing is booked on it yet. A read held while a connection resubscribes answers
   * `HELD`. A lost Electrum connection, a failing server (an error answer, and the control request fails too), and a
   * failing database (`AddressStoreError`) are no failure of the address: they end the run and book nothing on it.
   */
  private async syncAddressOrQuarantine(
    row: WatchedAddress,
    electrum: ElectrumReads,
    timeoutIsOwn: boolean,
    serverIdle: boolean,
  ): Promise<boolean | undefined | typeof TIMED_OUT | typeof HELD> {
    const sent = new Set<string>();
    try {
      return await this.syncAddress(row, this.guarded(electrum, sent, timeoutIsOwn));
    } catch (error) {
      if (error instanceof WaitForResubscription) {
        // Nothing booked and no timeout of the run: the pass ends, and the address (on probation, or still a suspect)
        // waits for a later run; the end of the resubscription triggers one (`onStatus`, `onSubscribeFailed`).
        this.log.info('address read waits until a reconnect has resubscribed', { blockchain: this.blockchain });
        return HELD;
      }
      if (error instanceof HistoryTooLong) {
        this.log.warn('address refused', { blockchain: this.blockchain, reason: 'history too long' });
        // Under the chain lock, like every write of address rows, so it never interleaves with a rollback.
        await this.lock.run(() => this.store.markHistoryTooLong(row.address));
        if (this.runTimedOut) {
          // No request after a timeout of this run: no longer watched here; the server forgets it at the next connect.
          this.addressElectrum.unwatch(row.scripthash as string);
        } else {
          // Its answer is not awaited by the connection; a timeout of it is reported (`onTimeout`) and ends the run.
          await this.addressElectrum.unsubscribe([row.scripthash as string]);
        }
        this.metrics.inc('wallet_sync_bitcoin_address_syncs_total', 'Address syncs by result.', {
          ...this.labels,
          result: 'history_too_long',
        });
        return undefined;
      }
      if (error instanceof ElectrumDisconnectedError || error instanceof AddressStoreError) {
        throw error;
      }
      if (error instanceof ElectrumTimeoutError) {
        // electrs serves all its connections one request after the other: a control request now would wait behind the
        // lookup that timed out and time out as well, so the address would never be booked and would be read again on
        // every run. In a verdict the address is read alone right after the server proved idle: the timeout is its own.
        // On probation it is booked at once as well: the address is not confirmed, and nothing of this run waits ahead of
        // it: after any timeout the run sends no further request, and no such read is sent while a connection
        // resubscribes after a reconnect (`guarded`, which also refuses the later requests of a read once a resubscription
        // has begun). What is not this run's can still be ahead of it and cost it one pause: a lookup an earlier run
        // abandoned, or resubscriptions that reached the server before a request already on its way.
        // A confirmed address read on the address connection may have waited
        // behind another address's slow lookup: it is decided on a later run (`judgeSuspects`), and its payments are
        // not paused for another address's history. The connection reported the timeout already (`onTimeout`); it is
        // the address's own only when the first timeout of this run was one of its reads, so a timeout after an earlier
        // one (also of a reconnect, an unsubscribe, or a read refused by `guarded`) books nothing (`bookTimeout`).
        this.runTimedOut = true;
        if (timeoutIsOwn) {
          await this.bookReadTimeout(row, error, sent, serverIdle);
        } else {
          this.log.warn('address read timed out, decided on a later run', { blockchain: this.blockchain, error });
          this.suspects.set(row.scripthash as string, error);
        }
        return TIMED_OUT;
      }
      await this.bookFailure(row.scripthash as string, error as Error);
      return undefined;
    }
  }

  /**
   * Reads history, unspent outputs, and transactions of one address and stores them; answers whether it is used. The
   * history comes first and alone: a requested address over {@link MAX_REQUESTED_ADDRESS_HISTORY} costs the server one
   * lookup, not a second one for its unspent outputs.
   */
  private async syncAddress(row: WatchedAddress, electrum: ElectrumReads): Promise<boolean> {
    const hash = row.scripthash as string;
    const script = addressScript(row.address, this.chain.network);
    const reloaded = this.reloads.begin(row.address);
    const history = await electrum.request<HistoryItem[]>('blockchain.scripthash.get_history', [hash]);
    if (row.descriptorId === null && history.length > MAX_REQUESTED_ADDRESS_HISTORY) {
      // Before its unspent outputs or any transaction is read or written.
      throw new HistoryTooLong();
    }
    const unspent = await electrum.request<Unspent[]>('blockchain.scripthash.listunspent', [hash]);
    // Connected, so the server's tip is known.
    const tipHeight = (electrum.tip as { height: number }).height;
    const txids = [...new Set(history.map((item) => item.tx_hash))];
    const stored = await this.stored(() => this.store.transactions(txids));
    const transactions = new Map<string, AnalysedTransaction>();
    await mapLimit(txids, FETCH_CONCURRENCY, async (txid) => {
      const known = stored.get(txid);
      if (known) {
        transactions.set(txid, { ...analyseTransaction(known.rawHex, txid), vsize: known.vsize });
      } else {
        const raw = await electrum.request<string>('blockchain.transaction.get', [txid]);
        transactions.set(txid, analyseTransaction(raw, txid));
      }
    });
    const heights = [...new Set(history.filter((item) => item.height > 0).map((item) => item.height))];
    const headers = await this.missingBlocks(heights, electrum);
    // The reads above run without the chain lock, so the tip never waits for a slow server answer. The block lookup
    // and the write take it: a rollback never interleaves with them, and a reorg after the reads changes the address's
    // status hash, so Electrum's notification has it read again.
    const used = await this.lock.run(async () => {
      const blocks = await this.blocks(heights, headers, electrum);
      return this.saveAddress(row, script, { tipHeight, history, unspent, txids, transactions, blocks });
    });
    reloaded();
    return used;
  }

  /** Stores what `syncAddress` read; runs under the chain lock. */
  private async saveAddress(
    row: WatchedAddress,
    script: Buffer,
    read: {
      tipHeight: number;
      history: HistoryItem[];
      unspent: Unspent[];
      txids: string[];
      transactions: Map<string, AnalysedTransaction>;
      blocks: Map<number, StoredBlock>;
    },
  ): Promise<boolean> {
    const { tipHeight, history, unspent, txids, transactions, blocks } = read;
    const { flows, spentBy, fees } = addressFlows(script, transactions);

    const heightOf = new Map(history.map((item) => [item.tx_hash, item.height]));
    // The fee of the first entry of a txid, looked up per transaction (not a search of the history per transaction).
    const feeOf = new Map([...history].reverse().map((item) => [item.tx_hash, item.fee]));
    const blockOf = (txid: string) => {
      const height = heightOf.get(txid) as number;
      return height > 0 ? (blocks.get(height) as StoredBlock) : undefined;
    };
    let confirmedBalance = 0n;
    let unconfirmedBalance = 0n;
    const sync: AddressSync = {
      address: row.address,
      electrumStatus: electrumStatus(history),
      tipHeight,
      confirmedBalance: 0n,
      unconfirmedBalance: 0n,
      transactions: [],
      addressTransactions: [],
      utxos: [],
    };
    for (const txid of txids) {
      const tx = transactions.get(txid) as AnalysedTransaction;
      const block = blockOf(txid);
      const flow = flows.get(txid) as { received: bigint; sent: bigint };
      const electrumFee = feeOf.get(txid);
      if (block) {
        confirmedBalance += flow.received - flow.sent;
      } else {
        unconfirmedBalance += flow.received - flow.sent;
      }
      sync.transactions.push({
        txid,
        rawHex: tx.strippedHex,
        blockHeight: block?.height ?? null,
        blockHash: block?.hash ?? null,
        blockTime: block?.time ?? null,
        fee: typeof electrumFee === 'number' ? BigInt(electrumFee) : (fees.get(txid) ?? null),
        vsize: tx.vsize,
        // Electrum's height of a mempool entry: -1 when it spends an unconfirmed output, 0 when all its inputs are in
        // blocks. A payment that spends an output of it needs to know whether its chain goes on beyond what is stored.
        unconfirmedParents: block ? false : heightOf.get(txid) === -1,
      });
      sync.addressTransactions.push({
        txid,
        received: flow.received,
        sent: flow.sent,
        blockHeight: block?.height ?? null,
        blockTime: block?.time ?? null,
      });
    }
    sync.confirmedBalance = confirmedBalance;
    sync.unconfirmedBalance = unconfirmedBalance;

    // Unspent outputs, and outputs a mempool transaction spends (kept with `spent_by_txid` until it confirms).
    const scriptHex = script.toString('hex');
    const utxos = new Map<string, AddressSync['utxos'][number]>();
    for (const item of unspent) {
      utxos.set(`${item.tx_hash}:${item.tx_pos}`, {
        txid: item.tx_hash,
        vout: item.tx_pos,
        value: BigInt(item.value),
        script: scriptHex,
        blockHeight: item.height > 0 ? item.height : null,
        spentByTxid: null,
      });
    }
    for (const [outpoint, spender] of spentBy) {
      if (blockOf(spender)) {
        utxos.delete(outpoint);
        continue;
      }
      const [txid, vout] = outpoint.split(':');
      const funding = transactions.get(txid) as AnalysedTransaction;
      utxos.set(outpoint, {
        txid,
        vout: Number(vout),
        value: funding.parsed.outputs[Number(vout)].value,
        script: scriptHex,
        blockHeight: blockOf(txid)?.height ?? null,
        spentByTxid: spender,
      });
    }
    sync.utxos = [...utxos.values()];
    await this.stored(() => this.store.saveAddressSync(sync));
    return history.length > 0;
  }

  // ---- gap limit ---------------------------------------------------------------------------------------------------

  /** Derives receive and change addresses of every descriptor until `gap_limit` unused ones follow the last used. */
  private async extendGaps(): Promise<void> {
    const rows = await this.store.descriptors();
    // A descriptor deleted with its imported seed leaves the cache as well.
    const current = new Set(rows.map((row) => row.id));
    [...this.descriptors.keys()].filter((id) => !current.has(id)).forEach((id) => this.descriptors.delete(id));
    for (const row of rows) {
      let descriptor = this.descriptors.get(row.id);
      if (!descriptor) {
        try {
          // wallet-api accepts `wpkh` for the passkey wallet, all four types for an imported seed (M-03 part B), and
          // `wsh(sortedmulti(2,...))` for a DFX Ultra account.
          descriptor = parseRegisteredDescriptor(row.descriptor, this.chain.network);
        } catch (error) {
          this.log.warn('descriptor refused', { blockchain: this.blockchain, descriptorId: row.id, error });
          await this.store.markDescriptorError(row.id, error);
          continue;
        }
        this.descriptors.set(row.id, descriptor);
      }
      await this.extendGap(row, descriptor);
    }
  }

  private async extendGap(row: DescriptorRow, descriptor: RegisteredDescriptor): Promise<void> {
    const gap = row.gapLimit ?? this.settings.gapLimit;
    const used = await this.store.lastUsedIndexes(row.id);
    const next: [number, number] = [row.nextReceiveIndex, row.nextChangeIndex];
    const derived = [];
    for (const chain of [0, 1] as AddressChain[]) {
      const target = (used.get(chain) ?? -1) + 1 + gap;
      for (let index = next[chain]; index < target; index++) {
        const address = deriveRegisteredAddress(descriptor, chain, index);
        derived.push({
          address: address.address,
          scripthash: scripthash(address.script),
          walletAccountId: row.walletAccountId,
          descriptorId: row.id,
          chain,
          index,
        });
      }
      next[chain] = Math.max(next[chain], target);
    }
    if (derived.length > 0) {
      await this.store.addDerived(row.id, derived, next);
      this.metrics.inc(
        'wallet_sync_bitcoin_derived_addresses_total',
        'Addresses derived from descriptors.',
        this.labels,
        derived.length,
      );
      return;
    }
    if (row.scannedAt === null && (await this.store.pendingOfDescriptor(row.id)) === 0) {
      await this.store.markDescriptorScanned(row.id);
    }
  }
}
