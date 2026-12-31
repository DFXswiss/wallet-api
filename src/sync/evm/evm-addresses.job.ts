import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import { EvmAccountReader, MAX_EVENT_BLOCKS } from './evm-account-reader';
import {
  EvmAccountDependencies,
  EvmHeadMissing,
  EvmHeadMoved,
  inHalves,
  isFailure,
  requireAnswer,
  untilStopped,
} from './evm-account-run';
import { EvmDueAddress, EvmSnapshot, INDEX_LAG_BLOCKS, OVERLAP_BLOCKS } from './evm-account-store';
import {
  EvmMovement,
  EvmRegistry,
  EvmStoredTransaction,
  indexedMovement,
  nativeMovement,
  tokenMovement,
  withReceipts,
} from './evm-ledger';
import {
  EvmBalances,
  EvmBlock,
  EvmBudgetUsedUp,
  EvmProviderUnavailable,
  EvmTokenTransfer,
  IndexedTransferQuery,
} from './evm-provider';

/** A stored head, a changed address and a new one each start a run; the interval only covers a lost wake-up. */
export const ADDRESSES_INTERVAL_MS = 60_000;
/** How often the job looks for new addresses without a notification. */
const REGISTER_MS = 60_000;
/** How long after the job found a new address its notification can still be on the way. */
const NOTIFICATION_GRACE_MS = 5_000;
/** Addresses of one snapshot: they share the reads of the balances, the events and the blocks. */
const ADDRESSES_PER_SNAPSHOT = 25;
/** What one address may cost in a run; beyond it the history job, which has its own bound, reads the blocks. */
export const MAX_INDEX_REQUESTS = 10;
export const MAX_RECEIPTS = 50;

type Shared = { reader: EvmAccountReader; balances: EvmBalances; events: readonly EvmTokenTransfer[] };

/** What was found of an address: its movements, and the blocks of the transactions it may have paid for. */
type Found = { movements: EvmMovement[]; paid: Map<Hex, { height: number; time: Date }> };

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
  /** When the safety net found a new address whose notification has not come yet. */
  private untoldAt: number | null = null;
  /** Addresses that could not be read at this head: the next one, or the user, is the event that asks for them again. */
  private failed: { head: Hex | null; addresses: Hex[] } = { head: null, addresses: [] };

  constructor(
    private readonly deps: EvmAccountDependencies & {
      /** An address is stored whose old history begins, or begins again. */
      onHistory(): void;
      now?: () => number;
    },
  ) {
    this.name = `evm.${deps.network.id}.addresses`;
  }

  /** wallet-api has a new address: the next run looks for it. */
  addressAdded(): void {
    this.untoldAt = null;
    this.registeredAt = -Infinity;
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
            () => requireAnswer(this.deps, head),
          );
        }
      }
    });
  }

  /** Takes up new addresses, after a notification at once and else once a minute. */
  private async register(): Promise<void> {
    const { network, store, metrics, log } = this.deps;
    const now = (this.deps.now ?? Date.now)();
    if (this.untoldAt !== null && now - this.untoldAt >= NOTIFICATION_GRACE_MS) {
      // Only the safety net found it: its notification was lost.
      this.untoldAt = null;
      const help = 'New addresses the safety net found without their notification.';
      metrics.inc('wallet_sync_evm_address_event_gaps_total', help, { network: network.id });
      log.warn('evm address event gap', { network: network.id });
    }
    if (now - this.registeredAt < REGISTER_MS) {
      return;
    }
    const isTold = this.registeredAt === -Infinity;
    this.registeredAt = now;
    // The notification can also come while the statement runs: `addressAdded` has set the time back then.
    if ((await store.register(network.id)) && !isTold && this.registeredAt === now) {
      this.untoldAt = now;
    }
  }

  private async sync(head: EvmBlock, registry: EvmRegistry, rows: readonly EvmDueAddress[]): Promise<void> {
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
        await requireAnswer(this.deps, head);
        await this.fail(row.address, error);
      }
    }
    if (snapshots.length > 0) {
      await this.save(head, registry, snapshots);
      const isNew = new Set(rows.filter(({ syncedHeight }) => syncedHeight === null).map(({ address }) => address));
      if (snapshots.some(({ address, toHistory }) => toHistory || isNew.has(address))) {
        this.deps.onHistory();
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
    const balances = await this.deps.provider.balances(addresses, contracts, head.height);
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
    const nonce = await provider.nonce(address, head.height);
    const base = { address, nonce, balances, index: 'notAsked' as const };
    const tooMuch = { ...base, transactions: [], movements: [], gone: [], waiting: false, toHistory: true };

    const first = firstEventBlock(head, row);
    const own = events.filter(
      ({ from, to, value, height }) => (from === address || to === address) && value > 0n && height >= first,
    );
    // Each block costs a request for its time; the index names the time itself.
    if (new Set(own.map(({ height }) => height)).size > MAX_RECEIPTS) {
      return tooMuch;
    }
    const found: Found = { movements: [], paid: new Map() };
    for (const event of own) {
      const block = { hash: event.hash, height: event.height, time: await reader.timeOf(event.height) };
      add(found, address, tokenMovement(address, event, block.time, registry), event.from, block);
    }
    // Before the first sync there is no ledger; the old history reads everything up to this block.
    const ledger = syncedHeight === null ? null : await store.ledger(network.id, address);
    let hasAllBlocks = true;
    if (ledger !== null && native !== (ledger.get(registry.native) ?? 0n)) {
      const { transactions, complete } = await reader.sent(address, syncedHeight + 1, MAX_RECEIPTS);
      hasAllBlocks = complete;
      for (const transaction of transactions) {
        add(found, address, nativeMovement(address, transaction, registry), transaction.from, transaction);
      }
    }
    if (found.paid.size > MAX_RECEIPTS) {
      return tooMuch;
    }
    const lost = await this.readLost(address, reader, await reader.transactions(found.paid));
    const snapshot: EvmSnapshot = {
      ...base,
      ...lost,
      movements: withReceipts(address, unique(found.movements), lost.transactions, registry),
      // The history job reads the blocks in between; the balances do not wait for it.
      toHistory: isGap(head, syncedHeight),
    };
    // The look at the end of a history that is not done covers every block since it began.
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
      return { ...snapshot, toHistory: isMissed };
    }
    const open = [...balances]
      .filter(([asset, amount]) => amount !== null && differenceOf(asset, amount) !== 0n)
      .map(([asset]) => asset);
    if (open.length === 0) {
      return snapshot;
    }
    try {
      return (await this.askIndex(head, registry, row, open, { reader, found, snapshot })) ?? tooMuch;
    } catch (error) {
      // What the blocks say is stored in any case.
      if (error instanceof EvmBudgetUsedUp) {
        return { ...snapshot, index: 'later' };
      }
      if (!isFailure(error)) {
        throw error;
      }
      this.deps.log.warn('evm transfer index not read', { network: network.id, error });
      // The history job asks until the index answers: blocks nobody read may be among what it was asked for.
      return { ...snapshot, toHistory: true };
    }
  }

  /** The transactions of the address a reorg took out of their block, besides these: in a block again or not. */
  private async readLost(
    address: Hex,
    reader: EvmAccountReader,
    known: readonly EvmStoredTransaction[],
  ): Promise<Pick<EvmSnapshot, 'transactions' | 'gone' | 'waiting'>> {
    const transactions = [...known];
    const gone: Hex[] = [];
    let waiting = false;
    const hashes = new Set(known.map(({ hash }) => hash));
    for (const hash of await this.deps.store.withoutBlock(this.deps.network.id, address)) {
      const state = hashes.has(hash) ? null : await reader.again(hash);
      if (state === 'gone') {
        gone.push(hash);
      } else if (state === 'waiting') {
        waiting = true;
      } else if (state !== null) {
        transactions.push(state);
      }
    }
    return { transactions, gone, waiting };
  }

  /**
   * The snapshot with what only the index knows of the assets whose balance the blocks do not explain: since the block
   * up to which the ledger explained them. Null when it is too much for one run.
   */
  private async askIndex(
    head: EvmBlock,
    registry: EvmRegistry,
    { address, explainedHeight }: EvmDueAddress,
    open: readonly string[],
    { reader, found, snapshot }: { reader: EvmAccountReader; found: Found; snapshot: EvmSnapshot },
  ): Promise<EvmSnapshot | null> {
    const range = { fromHeight: Math.max(0, explainedHeight - OVERLAP_BLOCKS), toHeight: head.height };
    const contracts = [...registry.tokens].filter(([, asset]) => open.includes(asset)).map(([contract]) => contract);
    const queries: IndexedTransferQuery[] = (['in', 'out'] as const).flatMap((direction) => [
      ...(open.includes(registry.native) ? [{ address, direction, kind: 'native' as const, ...range }] : []),
      ...(contracts.length > 0 ? [{ address, direction, kind: 'token' as const, contracts, ...range }] : []),
    ]);
    const transfers = await reader.indexed(queries, MAX_INDEX_REQUESTS);
    if (transfers === null) {
      return null;
    }
    const all: Found = { movements: [...found.movements], paid: new Map(found.paid) };
    for (const transfer of transfers) {
      add(all, address, indexedMovement(address, transfer, registry), transfer.from, transfer);
    }
    if (all.paid.size > MAX_RECEIPTS) {
      return null;
    }
    const read = new Set(snapshot.transactions.map(({ hash }) => hash));
    const more = (await reader.transactions(all.paid)).filter(({ hash }) => !read.has(hash));
    const transactions = [...snapshot.transactions, ...more];
    const movements = withReceipts(address, unique(all.movements), transactions, registry);
    return { ...snapshot, transactions, movements, index: 'asked' };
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
  block: { hash: Hex; height: number; time: Date },
): void {
  if (movement) {
    movements.push(movement);
  }
  if (from === address) {
    paid.set(block.hash, block);
  }
}

/** A transfer from the index and from its block is the same one. */
const unique = (movements: readonly EvmMovement[]): EvmMovement[] => [
  ...new Map(movements.map((movement) => [movement.id, movement])).values(),
];

const sumOf = (movements: readonly EvmMovement[], asset: string): bigint =>
  movements.reduce((sum, { assetId, amount }) => (assetId === asset ? sum + amount : sum), 0n);
