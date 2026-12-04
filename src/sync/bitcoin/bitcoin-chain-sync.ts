import type { JobResult } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { BitcoinChainConfig } from './bitcoin-config';
import { AddressSync, BitcoinStore, DescriptorRow, StoredBlock, WatchedAddress } from './bitcoin-store';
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
import {
  AddressChain,
  WalletDescriptor,
  deriveAddress,
  parseWalletDescriptor,
} from '../../bitcoin/chain/wallet-descriptor';
import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../bitcoin/bitcoin-limits';
import type { HealthCheck } from '../health-server';

/** The part of the Electrum connection the sync uses. */
export type ElectrumApi = {
  readonly connected: boolean;
  readonly tip: { height: number; hex: string } | undefined;
  request<T>(method: string, params?: readonly unknown[]): Promise<T>;
  subscribe(scripthashes: readonly string[]): Promise<Map<string, string | null>>;
  unsubscribe(scripthashes: readonly string[]): Promise<void>;
  isSubscribed(scripthash: string): boolean;
};

/**
 * Longest history (entries of `blockchain.scripthash.get_history`) of a requested address without descriptor that the
 * sync follows. Anyone can ask to watch any address, and every status change of an address reads and writes its whole
 * history under the lock of the blockchain; a longer one is marked `HISTORY_TOO_LONG`, unsubscribed, and not read
 * again. The addresses of registered descriptors are always followed.
 */
export const MAX_REQUESTED_ADDRESS_HISTORY = 5_000;

/** How often the address job stops watching requested addresses nobody asked for within the request window. */
export const EXPIRE_INTERVAL_MS = 60 * 60 * 1000;

/** How far back each address run looks again for requests newer than the last sync of their address. */
export const REQUEST_CURSOR_MARGIN_MS = 5 * 60 * 1000;

/** A requested address whose history is longer than {@link MAX_REQUESTED_ADDRESS_HISTORY}. */
class HistoryTooLong extends Error {}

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

/** Rounds of gap extension per address run; more continue in the next run. */
export const MAX_GAP_ROUNDS = 10;

/** Transactions fetched at the same time. */
export const FETCH_CONCURRENCY = 8;

type Unspent = { tx_hash: string; tx_pos: number; height: number; value: number };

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
 * headers per height for times and reorg detection, and the gap limit of the registered descriptors. Tip and address
 * work never run at the same time, so a rollback never interleaves with an address write.
 */
export class BitcoinChainSync {
  private readonly notified = new Map<string, string | null>();
  private readonly descriptors = new Map<string, WalletDescriptor>();
  private loadedAll = false;
  /** Unix milliseconds of the next expiry of requested addresses (`expireRequested`); the first run expires. */
  private nextExpiry = 0;
  /** Requests made after this time are checked for a sync since (`requestedSinceSync`); null: all of them. */
  private requestCursor: Date | null = null;
  private index: { indexHeight: number; nodeHeight: number | null; lagBlocks: number | null } | undefined;
  private readonly lock = new Mutex();

  constructor(
    private readonly chain: BitcoinChainConfig,
    private readonly settings: ChainSyncSettings,
    private readonly store: BitcoinStore,
    /** The Electrum connection; a function, since the connection is built with this sync as its handler. */
    private readonly electrumOf: () => ElectrumApi,
    private readonly metrics: SyncMetrics,
    private readonly log: SyncLogger,
    private readonly trigger: (job: 'tip' | 'addresses') => void,
  ) {}

  get blockchain(): string {
    return this.chain.network.blockchain;
  }

  private get electrum(): ElectrumApi {
    return this.electrumOf();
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

  // ---- tip and reorgs ----------------------------------------------------------------------------------------------

  /**
   * The tip of the Electrum index (`blockchain.headers.subscribe`), reorg detection and new headers, and the height of
   * the node behind the index, measured through the index: the coinbase of the index tip
   * (`blockchain.transaction.id_from_pos`) has `confirmations` in electrs' verbose `blockchain.transaction.get`, which
   * is the node's `getrawtransaction`; the node is `confirmations - 1` blocks ahead of the index.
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

  private async header(height: number): Promise<StoredBlock> {
    const hex = await this.electrum.request<string>('blockchain.block.header', [height]);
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

  /** Hash and time of each height, from the cache or the server (and then cached). */
  private async blocks(heights: readonly number[]): Promise<Map<number, StoredBlock>> {
    const known = await this.store.blocksAt(heights);
    const missing = heights.filter((height) => !known.has(height));
    const fetched = await mapLimit(missing, FETCH_CONCURRENCY, (height) => this.header(height));
    await this.store.saveBlocks(fetched);
    fetched.forEach((block) => known.set(block.height, block));
    return known;
  }

  // ---- fees --------------------------------------------------------------------------------------------------------

  /**
   * `blockchain.estimatefee` per target (electrs asks its node's `estimatesmartfee`), stored in sat/vB; targets the
   * node cannot estimate yet (answer -1) are left out.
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
    await this.store.saveFees(estimates);
  }

  // ---- addresses ---------------------------------------------------------------------------------------------------

  async syncAddresses(): Promise<void> {
    await this.lock.run(async () => {
      if (!this.electrum.connected) {
        throw new Error(`${this.blockchain} Electrum not connected`);
      }
      await this.expireRequested();
      let failed = 0;
      for (let round = 0; round < MAX_GAP_ROUNDS; round++) {
        await this.extendGaps();
        const result = await this.syncChangedAddresses();
        failed += result.failed;
        if (!result.descriptorUsed) {
          break;
        }
        if (round === MAX_GAP_ROUNDS - 1) {
          this.trigger('addresses');
        }
      }
      this.metrics.set(
        'wallet_sync_bitcoin_watched_addresses',
        'Watched addresses.',
        this.labels,
        await this.store.countAddresses(),
      );
      if (failed > 0) {
        throw new Error(`${failed} address(es) of ${this.blockchain} failed to sync`);
      }
    });
  }

  /**
   * At most every {@link EXPIRE_INTERVAL_MS}: stops watching the addresses without descriptor that nobody asked for
   * within `REQUESTED_ADDRESSES_WINDOW_DAYS` (without activity) or `REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS` (with
   * activity): rows and expired requests deleted, scripthashes unsubscribed.
   */
  private async expireRequested(): Promise<void> {
    const now = Date.now();
    if (now < this.nextExpiry) {
      return;
    }
    const scripthashes = await this.store.expireRequested(
      REQUESTED_ADDRESSES_WINDOW_DAYS,
      REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
    );
    this.nextExpiry = now + EXPIRE_INTERVAL_MS;
    if (scripthashes.length > 0) {
      await this.electrum.unsubscribe(scripthashes);
      this.log.info('requested addresses expired', { blockchain: this.blockchain, addresses: scripthashes.length });
    }
  }

  private async syncChangedAddresses(): Promise<{ failed: number; descriptorUsed: boolean }> {
    const statuses = new Map(this.notified);
    this.notified.clear();
    try {
      return await this.syncAddressRows(statuses);
    } catch (error) {
      // Nothing of this run is lost: its notifications are compared again on the next run.
      statuses.forEach((status, hash) => {
        if (!this.notified.has(hash)) {
          this.notified.set(hash, status);
        }
      });
      throw error;
    }
  }

  private async syncAddressRows(
    statuses: Map<string, string | null>,
  ): Promise<{ failed: number; descriptorUsed: boolean }> {
    const loaded = this.loadedAll ? await this.store.pendingAddresses() : await this.store.allAddresses();
    const notifiedRows = await this.store.addressesByScripthash([...statuses.keys()]);
    // Addresses an account asked for after their last sync are read again, so the account sees them after this pass.
    const requested = await this.store.requestedSinceSync(this.requestCursor);
    const resync = new Set(requested.rows.map((row) => row.address));
    const names = new Set<string>();
    const candidates = [...loaded, ...notifiedRows, ...requested.rows].filter(
      (row) => !names.has(row.address) && names.add(row.address),
    );

    // An address that is no address of this network is marked as an error and left out; it never stops the others.
    const rows: WatchedAddress[] = [];
    for (const row of candidates) {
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
          continue;
        }
        row.scripthash = hash;
        await this.store.setScripthash(row.address, hash);
      }
      rows.push(row);
    }
    const unsubscribed = rows
      .map((row) => row.scripthash as string)
      .filter((hash) => !this.electrum.isSubscribed(hash));
    // Throws when a subscription failed; the next run loads and subscribes the rows again.
    (await this.electrum.subscribe(unsubscribed)).forEach((status, hash) => statuses.set(hash, status));
    this.loadedAll = true;

    const changed = rows.filter(
      (row) =>
        row.status !== 'synced' ||
        resync.has(row.address) ||
        (statuses.has(row.scripthash as string) && statuses.get(row.scripthash as string) !== row.electrumStatus),
    );
    let failed = 0;
    let refused = 0;
    let descriptorUsed = false;
    for (const row of changed) {
      try {
        const used = await this.syncAddress(row);
        descriptorUsed ||= used && row.descriptorId !== null;
      } catch (error) {
        if (error instanceof HistoryTooLong) {
          // Not a failure of the run: the address is left out until a descriptor derives it.
          refused++;
          this.log.warn('address refused', { blockchain: this.blockchain, reason: 'history too long' });
          await this.store.markHistoryTooLong(row.address);
          await this.electrum.unsubscribe([row.scripthash as string]);
          continue;
        }
        failed++;
        this.log.warn('address sync failed', { blockchain: this.blockchain, error });
        await this.store.markAddressError(row.address, error);
      }
    }
    this.metrics.inc(
      'wallet_sync_bitcoin_address_syncs_total',
      'Address syncs by result.',
      {
        ...this.labels,
        result: 'ok',
      },
      changed.length - failed - refused,
    );
    // Every requested row is synced or marked for a retry (failed rows are pending); later passes look at newer
    // requests only, with a margin for requests whose transaction started earlier but committed later.
    this.requestCursor = new Date(requested.now.getTime() - REQUEST_CURSOR_MARGIN_MS);
    if (refused > 0) {
      this.metrics.inc(
        'wallet_sync_bitcoin_address_syncs_total',
        'Address syncs by result.',
        { ...this.labels, result: 'history_too_long' },
        refused,
      );
    }
    if (failed > 0) {
      this.metrics.inc(
        'wallet_sync_bitcoin_address_syncs_total',
        'Address syncs by result.',
        { ...this.labels, result: 'error' },
        failed,
      );
    }
    return { failed, descriptorUsed };
  }

  /** Reads history, unspent outputs, and transactions of one address and stores them; answers whether it is used. */
  private async syncAddress(row: WatchedAddress): Promise<boolean> {
    const hash = row.scripthash as string;
    const script = addressScript(row.address, this.chain.network);
    const [history, unspent] = await Promise.all([
      this.electrum.request<HistoryItem[]>('blockchain.scripthash.get_history', [hash]),
      this.electrum.request<Unspent[]>('blockchain.scripthash.listunspent', [hash]),
    ]);
    if (row.descriptorId === null && history.length > MAX_REQUESTED_ADDRESS_HISTORY) {
      // Before any transaction is read or written.
      throw new HistoryTooLong();
    }
    // Connected, so the server's tip is known.
    const tipHeight = (this.electrum.tip as { height: number }).height;
    const txids = [...new Set(history.map((item) => item.tx_hash))];
    const stored = await this.store.transactions(txids);
    const transactions = new Map<string, AnalysedTransaction>();
    await mapLimit(txids, FETCH_CONCURRENCY, async (txid) => {
      const known = stored.get(txid);
      if (known) {
        transactions.set(txid, { ...analyseTransaction(known.rawHex, txid), vsize: known.vsize });
      } else {
        const raw = await this.electrum.request<string>('blockchain.transaction.get', [txid]);
        transactions.set(txid, analyseTransaction(raw, txid));
      }
    });
    const confirmedHeights = [...new Set(history.filter((item) => item.height > 0).map((item) => item.height))];
    const blocks = await this.blocks(confirmedHeights);
    const { flows, spentBy, fees } = addressFlows(script, transactions);

    const heightOf = new Map(history.map((item) => [item.tx_hash, item.height]));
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
      const electrumFee = history.find((item) => item.tx_hash === txid)?.fee;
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
    await this.store.saveAddressSync(sync);
    return history.length > 0;
  }

  // ---- gap limit ---------------------------------------------------------------------------------------------------

  /** Derives receive and change addresses of every descriptor until `gap_limit` unused ones follow the last used. */
  private async extendGaps(): Promise<void> {
    for (const row of await this.store.descriptors()) {
      let descriptor = this.descriptors.get(row.id);
      if (!descriptor) {
        try {
          descriptor = parseWalletDescriptor(row.descriptor, this.chain.network);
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

  private async extendGap(row: DescriptorRow, descriptor: WalletDescriptor): Promise<void> {
    const gap = row.gapLimit ?? this.settings.gapLimit;
    const used = await this.store.lastUsedIndexes(row.id);
    const next: [number, number] = [row.nextReceiveIndex, row.nextChangeIndex];
    const derived = [];
    for (const chain of [0, 1] as AddressChain[]) {
      const target = (used.get(chain) ?? -1) + 1 + gap;
      for (let index = next[chain]; index < target; index++) {
        const address = deriveAddress(descriptor, chain, index);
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
