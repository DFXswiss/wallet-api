import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import {
  EvmAccountReader,
  EvmFoundIn,
  EvmIndexBudget,
  EvmNonceAt,
  EvmReceiptBudget,
  EvmSentTransaction,
  MAX_EVENT_BLOCKS,
  unnamedNonces,
} from './evm-account-reader';
import {
  EvmAccountDependencies,
  EvmHeadMissing,
  EvmHeadMoved,
  inHalves,
  isFailure,
  requireAnswer,
  untilStopped,
} from './evm-account-run';
import { EvmDueAddress, EvmSnapshot, INDEX_LAG_BLOCKS, NEW_ADDRESSES, OVERLAP_BLOCKS } from './evm-account-store';
import { EvmMovement, EvmRegistry, indexedMovement, nativeMovement, tokenMovement, withReceipts } from './evm-ledger';
import {
  EvmBalances,
  EvmBlock,
  EvmBlockUnknown,
  EvmBudgetUsedUp,
  EvmProviderUnavailable,
  EvmTokenTransfer,
  IndexedTransferQuery,
} from './evm-provider';

/** A stored head, a changed address and a new one each start a run; the interval only covers a lost wake-up. */
export const ADDRESSES_INTERVAL_MS = 60_000;

/**
 * `onHeld` of the job: wakes it once, after this many milliseconds. No interval: each call is one wake-up at the moment
 * something becomes due that no head and no notification names.
 */
export const wakeIn =
  (wake: () => void) =>
  (ms: number): void =>
    void setTimeout(wake, ms).unref();
/** How often the job looks for new addresses without a notification. */
const REGISTER_MS = 60_000;
/** How long after the job found a new address its notification can still be on the way. */
const NOTIFICATION_GRACE_MS = 5_000;
/** Addresses of one snapshot: they share the reads of the balances, the events and the blocks. */
const ADDRESSES_PER_SNAPSHOT = 25;
/**
 * What one address may cost in a run, `MAX_RECEIPTS` for incoming, own and lost transactions together; beyond it the
 * history job, which has its own bound, reads the blocks.
 */
export const MAX_INDEX_REQUESTS = 10;
export const MAX_RECEIPTS = 50;
/** Blocks searched by the nonce in a run of one address, each found by halves; what is left is the next run's. */
export const MAX_SEARCHES = 5;

type Shared = { reader: EvmAccountReader; balances: EvmBalances; events: readonly EvmTokenTransfer[] };

/** What was found of an address: its movements, and the blocks of the transactions it may have paid for. */
type Found = { movements: EvmMovement[]; paid: Map<Hex, EvmFoundIn> };

/** What one address has of a run: every receipt it needs comes out of one budget. */
type Reading = { reader: EvmAccountReader; receipts: EvmReceiptBudget; found: Found; snapshot: EvmSnapshot };

/**
 * Reads the due addresses (docs/evm-foundation.md, sections 7 and 8): native and token balances and the nonce at the
 * newest stored block, and every transfer the blocks since the last sync show. Before anything is stored it asks for the
 * block again: only while it is the same one, the addresses are stored, each as one snapshot. An address is read at
 * most once per head, and once more when its user asks.
 *
 * What the blocks do not explain, above all an internal transfer, stays an open difference. The provider's transfer
 * index is asked for it once per request of the user and once at the end of an old history, never by an interval and
 * never by a new head alone. When blocks could not be read here, as after a stop, the history job loads them once.
 */
export class EvmAddressesJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = ADDRESSES_INTERVAL_MS;
  private registeredAt = -Infinity;
  /**
   * The new addresses wallet-api told of since the last look began. Null: it can have told of others that nobody heard,
   * as before a start, so whatever the next look finds is no loss.
   */
  private told: Set<Hex> | null = null;
  /** When a look found a new address whose own notification has not come yet. */
  private readonly untold = new Map<Hex, number>();
  /** Addresses that could not be read at this head: the next one, or the user, is the event that asks for them again. */
  private failed: { head: Hex | null; addresses: Hex[] } = { head: null, addresses: [] };
  /** The head at which a run began again because a node did not have a block the index led to. */
  private askedAgainAt: Hex | null = null;

  constructor(
    private readonly deps: EvmAccountDependencies & {
      /** An address is stored whose old history begins, or begins again. */
      onHistory(): void;
      /**
       * The look at the index of an address had to wait (`INDEX_SECONDS`) and is due in this many milliseconds: runs the
       * job then (`wakeIn`).
       */
      onHeld(ms: number): void;
      /** Addresses are stored with the transactions of their blocks: a payment of this wallet can be one of them. */
      onStored?(): void;
      now?: () => number;
    },
  ) {
    this.name = `evm.${deps.network.id}.addresses`;
  }

  /**
   * wallet-api has a new address: the next run looks for it. Null when it can have any number of them, as after the
   * connection for the notifications opened. It answers for this address alone: another one that waits for its own
   * notification keeps waiting.
   */
  addressAdded(address: Hex | null): void {
    this.logGaps();
    this.registeredAt = -Infinity;
    if (address === null) {
      this.told = null;
    } else if (!this.untold.delete(address)) {
      this.told?.add(address);
    }
  }

  run(): Promise<void> {
    return untilStopped(this.deps, async () => {
      const { network, store } = this.deps;
      await this.register();
      const head = await store.head(network.id);
      if (head === null) {
        return;
      }
      if (this.failed.head !== head.hash) {
        this.failed = { head: head.hash, addresses: [] };
      }
      const asked = new Set(await store.takeRequests(network.id));
      this.failed.addresses = this.failed.addresses.filter((address) => !asked.has(address));
      for (;;) {
        const due = await store.due(network.id, head.height, ADDRESSES_PER_SNAPSHOT, this.failed.addresses);
        if (due.length === 0) {
          return;
        }
        const registry = await store.registry(network.id);
        const groups = [due.filter((row) => !row.failed), ...due.filter((row) => row.failed).map((row) => [row])];
        for (const rows of groups) {
          await inHalves(
            rows,
            (part) => this.sync(head, registry, part),
            (row, error) => this.fail(row.address, error),
            (error) => requireAnswer(this.deps, head, error),
          );
        }
      }
    });
  }

  /** Takes up new addresses, after a notification at once and else once a minute. */
  private async register(): Promise<void> {
    const { network, store } = this.deps;
    this.logGaps();
    const now = this.now();
    if (now - this.registeredAt < REGISTER_MS) {
      return;
    }
    this.registeredAt = now;
    const before = this.told;
    this.told = new Set();
    const found: Hex[] = [];
    // All of them at once, however many a migration or a stop left: no interval is the way of the rest.
    for (let added = NEW_ADDRESSES; added >= NEW_ADDRESSES;) {
      const addresses = await store.register(network.id);
      found.push(...addresses);
      added = addresses.length;
    }
    // A notification can also come while the statements run, and then stands in `told`.
    if (before !== null && this.told !== null) {
      found
        .filter((address) => !before.has(address) && !this.told.has(address))
        .forEach((address) => this.untold.set(address, now));
    }
  }

  /** Each new address found so long ago that its notification must have come by now: it was lost. */
  private logGaps(): void {
    const { network, metrics, log } = this.deps;
    for (const [address, at] of this.untold) {
      if (this.now() - at >= NOTIFICATION_GRACE_MS) {
        this.untold.delete(address);
        const help = 'New addresses the safety net found without their notification.';
        metrics.inc('wallet_sync_evm_address_event_gaps_total', help, { network: network.id });
        // Without the address: it belongs to a customer.
        log.warn('evm address event gap', { network: network.id });
      }
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async sync(head: EvmBlock, registry: EvmRegistry, rows: readonly EvmDueAddress[]): Promise<void> {
    const readAt = this.now();
    const shared = await this.readShared(head, registry, rows);
    const snapshots: EvmSnapshot[] = [];
    let stopped: EvmBudgetUsedUp | undefined;
    for (const row of rows) {
      try {
        const snapshot = await this.readOne(head, registry, row, shared);
        snapshots.push(snapshot);
        if (snapshot.index === 'later') {
          stopped = new EvmBudgetUsedUp(`${this.deps.network.id}: no budget for the transfer index`);
          break;
        }
      } catch (error) {
        if (error instanceof EvmBudgetUsedUp) {
          // What is read already is worth its requests: it is stored before the run ends.
          stopped = error;
          break;
        }
        if (!isFailure(error)) {
          throw error;
        }
        await requireAnswer(this.deps, head, error);
        await this.fail(row.address, error);
      }
    }
    if (snapshots.length > 0) {
      await this.save(head, registry, snapshots);
      this.deps.onStored?.();
      const isNew = new Set(rows.filter(({ syncedHeight }) => syncedHeight === null).map(({ address }) => address));
      if (snapshots.some(({ address, toHistory }) => toHistory || isNew.has(address))) {
        this.deps.onHistory();
      }
      // The look at the index that had to wait is due at a moment no head and no notification names: the job is woken
      // for it then. The time was counted when the rows were read, a little before `readAt`, so it is never early.
      const isHeld = new Set(snapshots.filter(({ index }) => index === 'held').map(({ address }) => address));
      const held = rows.filter(({ address }) => isHeld.has(address)).map(({ indexHeldMs }) => Number(indexHeldMs));
      if (held.length > 0) {
        this.deps.onHeld(Math.max(0, Math.max(...held) - (this.now() - readAt)) + 1);
      }
    }
    if (stopped) {
      throw stopped;
    }
  }

  private async save(head: EvmBlock, registry: EvmRegistry, snapshots: readonly EvmSnapshot[]): Promise<void> {
    const { network, store, headProvider } = this.deps;
    const block = await headProvider.block(head.height);
    if (block === null) {
      throw new EvmHeadMissing();
    }
    if (block.hash !== head.hash || !(await store.saveSnapshots(network.id, head, registry, snapshots))) {
      throw new EvmHeadMoved();
    }
  }

  private async fail(address: Hex, error: EvmProviderUnavailable): Promise<void> {
    this.failed.addresses.push(address);
    await this.deps.store.fail(this.deps.network.id, address, error.message);
    // Without the address: it belongs to a customer.
    this.deps.log.warn('evm address not read', { network: this.deps.network.id, error });
  }

  private async readShared(head: EvmBlock, registry: EvmRegistry, rows: readonly EvmDueAddress[]): Promise<Shared> {
    const addresses = rows.map(({ address }) => address);
    const contracts = [...registry.tokens.keys()];
    const reader = new EvmAccountReader(this.deps, head);
    const balances = await this.deps.provider.balances(addresses, contracts, head.hash);
    const from = Math.min(...rows.map((row) => firstEventBlock(head, row)));
    return { reader, balances, events: await reader.events(contracts, addresses, from) };
  }

  private async readOne(
    head: EvmBlock,
    registry: EvmRegistry,
    row: EvmDueAddress,
    { reader, balances: read, events }: Shared,
  ): Promise<EvmSnapshot> {
    const { network, store, provider } = this.deps;
    const { address, syncedHeight } = row;
    const { native, tokens } = read.get(address);
    const balances = new Map<string, bigint | null>([[registry.native, native]]);
    tokens.forEach((amount, contract) => balances.set(registry.tokens.get(contract), amount));
    const nonce = await provider.nonce(address, head.hash);
    const base = { address, historyAt: row.historyAt, nonce, balances, index: 'notAsked' as const };
    // Nothing of the blocks is stored then, so the transactions a reorg took out are left for the next head as well.
    const tooMuch = async (): Promise<EvmSnapshot> => {
      const { more } = await store.withoutBlock(network.id, address, 0);
      const nothing = { transactions: [], movements: [], gone: [], waiting: false, hasMoreLost: more };
      const { count } = await this.unnamedSent(row, nonce, [], reader);
      return { ...base, ...nothing, lacksSent: count, toHistory: true };
    };
    const receipts: EvmReceiptBudget = { left: MAX_RECEIPTS };

    const first = firstEventBlock(head, row);
    const own = events.filter(
      ({ from, to, value, height }) => (from === address || to === address) && value > 0n && height >= first,
    );
    // Each block costs a request for its time; the index names the time itself.
    if (new Set(own.map(({ height }) => height)).size > MAX_RECEIPTS) {
      return tooMuch();
    }
    const found: Found = { movements: [], paid: new Map() };
    for (const event of own) {
      const time = await reader.timeOf(event);
      add(found, address, tokenMovement(address, event, time, registry), event.from, { ...event, time });
    }
    // Before the first sync there is no ledger; the old history reads everything up to this block.
    const ledger = syncedHeight === null ? null : await store.ledger(network.id, address);
    let hasAllBlocks = true;
    // An address that sent something is read also when its balance is the same again: a block named it, or its nonce does.
    const hasSent = nonce !== row.nonce || this.deps.blocks.sentAt.get(address) > syncedHeight;
    if (ledger !== null && (native !== (ledger.get(registry.native) ?? 0n) || hasSent)) {
      const { transactions, complete } = await reader.sent(address, syncedHeight + 1, receipts);
      hasAllBlocks = complete;
      for (const transaction of transactions) {
        add(found, address, nativeMovement(address, transaction, registry), transaction.from, transaction);
      }
    }
    const paid = await reader.transactions(found.paid, receipts);
    if (paid === null) {
      return tooMuch();
    }
    const lost = await this.readLost(address, reader, paid, receipts);
    // The address sent more than is known: that is in blocks nobody read, because the balance was the same after them.
    const { count: lacksSent } = await this.unnamedSent(row, nonce, lost.transactions, reader);
    const isNonceOpen = lacksSent > 0;
    const snapshot: EvmSnapshot = {
      ...base,
      ...lost,
      lacksSent,
      movements: withReceipts(address, unique(found.movements), lost.transactions, registry),
      // The history job reads the blocks in between; the balances do not wait for it.
      toHistory: isGap(head, syncedHeight),
    };
    // The look at the end of a history that is not read covers every block since it began, and the nonce, which is not
    // stored while something of it is open.
    if (ledger === null || snapshot.toHistory || !row.historyDone) {
      return snapshot;
    }
    const differenceOf = (asset: string, amount: bigint) =>
      amount - (ledger.get(asset) ?? 0n) - sumOf(snapshot.movements, asset);
    if (!row.indexDue) {
      const difference = differenceOf(registry.native, native);
      // Blocks nobody read changed the balance: the history job loads them, once. A difference that was there before
      // starts nothing, so what the index does not know either cannot start the load again.
      const isMissed =
        !hasAllBlocks &&
        difference !== 0n &&
        difference !== (await store.unexplained(network.id, address, registry.native));
      return { ...snapshot, toHistory: isNonceOpen || isMissed };
    }
    const open = [...balances]
      .filter(
        ([asset, amount]) =>
          (amount !== null && differenceOf(asset, amount) !== 0n) || (isNonceOpen && asset === registry.native),
      )
      .map(([asset]) => asset);
    if (open.length === 0) {
      return snapshot;
    }
    if ((row.indexHeldMs ?? 0) > 0) {
      // The index answered for this address a moment ago: what the chain says is stored now, and the look at the index
      // follows at the moment it may be asked again (`onHeld`).
      return { ...snapshot, index: 'held' };
    }
    try {
      const answered = await this.askIndex(head, registry, row, open, { reader, receipts, found, snapshot });
      if (answered?.lacksSent) {
        // It answered, but does not have a payment yet that the chain counts. Without the address, as below.
        this.deps.log.warn('evm transfer index lacks a payment', { network: network.id });
      }
      return answered ?? (await tooMuch());
    } catch (error) {
      // What the blocks say is stored in any case.
      if (error instanceof EvmBudgetUsedUp) {
        return { ...snapshot, index: 'later' };
      }
      if (!isFailure(error)) {
        throw error;
      }
      // A node without a block a receipt names is a moment behind, or a reorg came: the run begins again. Once per head,
      // because the block can also be one no node says anything of anymore, and that must not keep the balance back.
      if (error instanceof EvmBlockUnknown && this.askedAgainAt !== head.hash) {
        this.askedAgainAt = head.hash;
        throw error;
      }
      this.deps.log.warn('evm transfer index not read', { network: network.id, error });
      // The history job asks until the index answers: blocks nobody read may be among what it was asked for.
      return { ...snapshot, toHistory: true };
    }
  }

  /**
   * How many nonces the address used since its nonce was stored that neither these transactions, nor the stored ones, nor
   * its authorizations in the newest blocks account for; and the heights of the transactions by their hash.
   */
  private async unnamedSent(
    { address, nonce: before, nonceHeight }: EvmDueAddress,
    nonce: number,
    transactions: EvmSnapshot['transactions'],
    reader: EvmAccountReader,
  ): Promise<{ count: number; sent: Map<Hex, number> }> {
    const own = transactions.filter(({ from }) => from === address);
    const sent = new Map(own.map(({ hash, height }) => [hash, height]));
    if (before === null) {
      return { count: 0, sent };
    }
    const at = { nonce: before, height: nonceHeight };
    let count = unnamedNonces(at, nonce, sent.values());
    if (count > 0) {
      const stored = await this.deps.store.sentAbove(this.deps.network.id, address, nonceHeight);
      stored.forEach(({ hash, height }) => sent.set(hash, height));
      count = unnamedNonces(at, nonce, sent.values());
    }
    const authorized = count > 0 ? await reader.authorized(address, nonceHeight) : 0;
    return { count: Math.max(0, count - authorized), sent };
  }

  /**
   * Finds what the nonce counts and nothing names in its blocks: a payment the index does not have, as one that reverted,
   * or an authorization in blocks nobody read. Answers the transactions of the address in them, and up to where everything
   * is known now. `room` is how many receipts are left for them: of a block with more, as many are answered, and it stays
   * above `at`, so the next run finds it again and goes on with those that are not stored yet. A node without the state of
   * old blocks cannot say it; then the index is asked again as before.
   */
  private async search(
    reader: EvmAccountReader,
    { address, nonce: before, nonceHeight }: EvmDueAddress,
    nonce: number,
    sent: ReadonlyMap<Hex, number>,
    room: number,
  ): Promise<{ own: EvmSentTransaction[]; at: EvmNonceAt }> {
    const heights = new Map(sent);
    const own: EvmSentTransaction[] = [];
    let left = room;
    let at: EvmNonceAt = { nonce: before, height: nonceHeight };
    try {
      for (let count = 0; count < MAX_SEARCHES && unnamedNonces(at, nonce, heights.values()) > 0; count += 1) {
        const { block, at: found } = await reader.nextUnnamed(address, at, nonce, [...heights.values()]);
        const inBlock = block.transactions.filter(({ from }) => from === address);
        // The receipts of those that are known already are stored or read.
        const unread = inBlock.filter(({ hash }) => !heights.has(hash));
        const putOff = new Set(unread.slice(left));
        for (const transaction of inBlock.filter((entry) => !putOff.has(entry))) {
          heights.set(transaction.hash, found.height);
          own.push({ ...transaction, height: found.height, blockHash: block.hash, time: block.time });
        }
        if (putOff.size > 0) {
          break;
        }
        left -= unread.length;
        at = found;
      }
    } catch (error) {
      if (!isFailure(error)) {
        throw error;
      }
      this.deps.log.warn('evm nonce not searched', { network: this.deps.network.id, error });
    }
    return { own, at };
  }

  /**
   * The transactions of the address a reorg took out of their block, besides these: in a block again or not. As many as
   * the receipts of this run allow.
   */
  private async readLost(
    address: Hex,
    reader: EvmAccountReader,
    known: EvmSnapshot['transactions'],
    receipts: EvmReceiptBudget,
  ): Promise<Pick<EvmSnapshot, 'transactions' | 'gone' | 'waiting' | 'hasMoreLost'>> {
    const transactions = [...known];
    const gone: Hex[] = [];
    let waiting = false;
    const read = new Set(known.map(({ hash }) => hash));
    const { hashes, more } = await this.deps.store.withoutBlock(this.deps.network.id, address, receipts.left);
    for (const hash of hashes) {
      const state = read.has(hash) ? null : await reader.again(hash, receipts);
      if (state === 'gone') {
        gone.push(hash);
      } else if (state === 'waiting') {
        waiting = true;
      } else if (state !== null) {
        transactions.push(state);
      }
    }
    const isAnyFound = gone.length > 0 || transactions.length > known.length;
    // When all of them still wait, the rest has the same pause as they.
    return { transactions, gone, waiting, hasMoreLost: more && (isAnyFound || !waiting) };
  }

  /**
   * The snapshot with what only the index knows of the assets whose balance the blocks do not explain: since the block
   * up to which the ledger explained them. A payment that is missing can be older, when the history job has read those
   * blocks before the index had it: then since the last block up to which every payment is known. Where that is too much
   * for a run, the history job has read those blocks, and the newer ones are asked for alone, with the requests that are
   * left: both ranges together cost at most `MAX_INDEX_REQUESTS`. What the index does not name either is searched by the
   * nonce. Null when it is too much for one run.
   */
  private async askIndex(
    head: EvmBlock,
    registry: EvmRegistry,
    row: EvmDueAddress,
    open: readonly string[],
    { reader, receipts, found, snapshot }: Reading,
  ): Promise<EvmSnapshot | null> {
    const { address, explainedHeight, nonceHeight } = row;
    const from = snapshot.lacksSent ? Math.min(explainedHeight, nonceHeight) : explainedHeight;
    const contracts = [...registry.tokens].filter(([, asset]) => open.includes(asset)).map(([contract]) => contract);
    const queriesSince = (since: number): IndexedTransferQuery[] => {
      const range = { fromHeight: Math.max(0, since - OVERLAP_BLOCKS), toHeight: head.height };
      return (['in', 'out'] as const).flatMap((direction) => [
        ...(open.includes(registry.native) ? [{ address, direction, kind: 'native' as const, ...range }] : []),
        ...(contracts.length > 0 ? [{ address, direction, kind: 'token' as const, contracts, ...range }] : []),
      ]);
    };
    const requests: EvmIndexBudget = { left: MAX_INDEX_REQUESTS };
    const newer = from < explainedHeight ? queriesSince(explainedHeight) : [];
    // Each query of the newer range keeps one request.
    const transfers =
      (await reader.indexed(queriesSince(from), requests, newer.length, receipts)) ??
      (newer.length > 0 ? await reader.indexed(newer, requests, 0, receipts) : null);
    if (transfers === null) {
      return null;
    }
    const all: Found = { movements: [...found.movements], paid: new Map(found.paid) };
    for (const transfer of transfers) {
      add(all, address, indexedMovement(address, transfer, registry), transfer.from, transfer);
    }
    /** The snapshot with all that is found by now. */
    const withFound = async (): Promise<EvmSnapshot | null> => {
      const paid = await reader.transactions(all.paid, receipts);
      if (paid === null) {
        return null;
      }
      const read = new Set(snapshot.transactions.map(({ hash }) => hash));
      const transactions = [...snapshot.transactions, ...paid.filter(({ hash }) => !read.has(hash))];
      const movements = withReceipts(address, unique(all.movements), transactions, registry);
      return { ...snapshot, transactions, movements, index: 'asked' };
    };
    const answered = await withFound();
    if (answered === null) {
      return null;
    }
    const { nonce } = snapshot;
    const { count, sent } = await this.unnamedSent(row, nonce, answered.transactions, reader);
    if (count === 0) {
      return { ...answered, lacksSent: 0 };
    }
    const { own, at } = await this.search(reader, row, nonce, sent, receipts.left);
    own.forEach((transaction) =>
      add(all, address, nativeMovement(address, transaction, registry), address, transaction),
    );
    // Never null: the search took no more of them than there are receipts left.
    const searched = await withFound();
    const since = { ...row, nonce: at.nonce, nonceHeight: at.height };
    const left = await this.unnamedSent(since, nonce, searched.transactions, reader);
    return { ...searched, lacksSent: left.count, sentUpTo: at };
  }
}

const isGap = (head: EvmBlock, syncedHeight: number | null): boolean =>
  syncedHeight !== null && head.height - syncedHeight > MAX_EVENT_BLOCKS;

/** The first block whose events are read: the one after the last sync, or the last blocks the index may lag behind. */
function firstEventBlock(head: EvmBlock, { syncedHeight }: EvmDueAddress): number {
  return syncedHeight === null || isGap(head, syncedHeight)
    ? Math.max(0, head.height - INDEX_LAG_BLOCKS + 1)
    : syncedHeight + 1;
}

function add(
  { movements, paid }: Found,
  address: Hex,
  movement: EvmMovement | null,
  from: Hex,
  { hash, height, time, blockHash }: EvmFoundIn & { hash: Hex },
): void {
  if (movement) {
    movements.push(movement);
  }
  if (from === address) {
    paid.set(hash, { height, time, blockHash });
  }
}

/** A transfer from the index and from its block is the same one. */
const unique = (movements: readonly EvmMovement[]): EvmMovement[] => [
  ...new Map(movements.map((movement) => [movement.id, movement])).values(),
];

const sumOf = (movements: readonly EvmMovement[], asset: string): bigint =>
  movements.reduce((sum, { assetId, amount }) => (assetId === asset ? sum + amount : sum), 0n);
