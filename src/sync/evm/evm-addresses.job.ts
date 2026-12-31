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
import { EvmDueAddress, EvmSnapshot, INDEX_LAG_BLOCKS } from './evm-account-store';
import { EvmMovement, EvmRegistry, indexedMovement, nativeMovement, tokenMovement, withReceipts } from './evm-ledger';
import {
  EvmBalances,
  EvmBlock,
  EvmBudgetUsedUp,
  EvmIndexedTransfer,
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
/** An index entry can appear late, so a range that was read before is read again this far. */
const OVERLAP_BLOCKS = 50;
/** What one address may cost in a run; beyond it the old history, which has its own bound, reads the gap. */
export const MAX_INDEX_REQUESTS = 10;
export const MAX_RECEIPTS = 50;

type Shared = { reader: EvmAccountReader; balances: EvmBalances; events: readonly EvmTokenTransfer[] };

/**
 * Reads the due addresses (docs/evm-foundation.md, sections 7 and 8): native and token balances and the nonce at the
 * newest stored block, and every transfer since the last sync. Before anything is stored it asks for the block again:
 * only while it is the same one, the addresses are stored, each as one snapshot. An address is read at most once per
 * head.
 */
export class EvmAddressesJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = ADDRESSES_INTERVAL_MS;
  private registeredAt = -Infinity;
  /** When the safety net found a new address whose notification has not come yet. */
  private untoldAt: number | null = null;
  /** Addresses that could not be read at this head: the next one is the event that asks for them again. */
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
        snapshots.push(await this.readOne(head, registry, row, shared));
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
    const { network, store, provider, log } = this.deps;
    const { address } = row;
    const { native, tokens } = read.get(address);
    const balances = new Map<string, bigint | null>([[registry.native, native]]);
    tokens.forEach((amount, contract) => balances.set(registry.tokens.get(contract), amount));
    const nonce = await provider.nonce(address, head.height);
    const base = { address, nonce, balances };
    const tooMuch = { ...base, transactions: [], movements: [], gone: [], waiting: false, toHistory: true };

    const first = firstEventBlock(head, row);
    const own = events.filter(
      ({ from, to, value, height }) => (from === address || to === address) && value > 0n && height >= first,
    );
    // Each block costs a request for its time; the index names the time itself.
    if (new Set(own.map(({ height }) => height)).size > MAX_RECEIPTS) {
      return tooMuch;
    }
    const movements: EvmMovement[] = [];
    // The blocks of the transactions the address may have paid for.
    const paid = new Map<Hex, { height: number; time: Date }>();
    const add = (movement: EvmMovement | null, from: Hex, block: { hash: Hex; height: number; time: Date }) => {
      if (movement) {
        movements.push(movement);
      }
      if (from === address) {
        paid.set(block.hash, block);
      }
    };
    for (const event of own) {
      const block = { hash: event.hash, height: event.height, time: await reader.timeOf(event.height) };
      add(tokenMovement(address, event, block.time, registry), event.from, block);
    }
    // Before the first sync there is no ledger; the old history reads everything up to this block.
    let indexed: EvmIndexedTransfer[] | null = [];
    if (row.syncedHeight !== null) {
      const ledger = await store.ledger(network.id, address, registry.native);
      let isExplained = native === ledger;
      if (!isExplained) {
        for (const transaction of await reader.sent(address, row.syncedHeight + 1, MAX_RECEIPTS)) {
          add(nativeMovement(address, transaction, registry), transaction.from, transaction);
        }
        if (paid.size > MAX_RECEIPTS) {
          return tooMuch;
        }
        const found = withReceipts(address, unique(movements), await reader.transactions(paid), registry);
        isExplained = native === ledger + sumOf(found, registry.native);
      }
      const { historyDone, syncedHeight } = row;
      indexed = await this.readIndex(head, registry, row, historyDone && isExplained, reader).catch((error) => {
        if (!isFailure(error) || !historyDone || isGap(head, syncedHeight)) {
          throw error;
        }
        // The balance does not wait for the index: the difference stays open, so the index is asked again.
        log.warn('evm transfer index not read', { network: network.id, error });
        return [];
      });
      for (const transfer of indexed ?? []) {
        add(indexedMovement(address, transfer, registry), transfer.from, transfer);
      }
    }
    if (indexed === null || paid.size > MAX_RECEIPTS) {
      return tooMuch;
    }
    const transactions = await reader.transactions(paid);
    const gone: Hex[] = [];
    let waiting = false;
    const found = new Set(transactions.map(({ hash }) => hash));
    for (const hash of await store.withoutBlock(network.id, address)) {
      const state = found.has(hash) ? null : await reader.again(hash);
      if (state === 'gone') {
        gone.push(hash);
      } else if (state === 'waiting') {
        waiting = true;
      } else if (state !== null) {
        transactions.push(state);
      }
    }
    return {
      ...base,
      transactions,
      movements: withReceipts(address, unique(movements), transactions, registry),
      gone,
      waiting,
      toHistory: false,
    };
  }

  /**
   * What only the index knows: internal transfers, asked for while the ledger with the new blocks does not explain the
   * native balance, and all transfers of a gap that is too long for the blocks or the events. Null when it is too much
   * for one run.
   */
  private async readIndex(
    head: EvmBlock,
    registry: EvmRegistry,
    { address, syncedHeight, nativeHeight }: EvmDueAddress,
    isExplained: boolean,
    reader: EvmAccountReader,
  ): Promise<EvmIndexedTransfer[] | null> {
    const queries: IndexedTransferQuery[] = [];
    const directions = ['in', 'out'] as const;
    if (!isExplained) {
      const range = { fromHeight: Math.max(0, nativeHeight - OVERLAP_BLOCKS), toHeight: head.height };
      queries.push(...directions.map((direction) => ({ address, direction, kind: 'native' as const, ...range })));
    }
    if (isGap(head, syncedHeight)) {
      const contracts = [...registry.tokens.keys()];
      const range = { fromHeight: Math.max(0, syncedHeight - OVERLAP_BLOCKS), toHeight: head.height };
      queries.push(
        ...directions.map((direction) => ({ address, direction, kind: 'token' as const, contracts, ...range })),
      );
    }
    return reader.indexed(queries, MAX_INDEX_REQUESTS);
  }
}

const isGap = (head: EvmBlock, syncedHeight: number): boolean => head.height - syncedHeight > MAX_EVENT_BLOCKS;

/** The first block whose events are read: the one after the last sync, or the last blocks the index may lag behind. */
function firstEventBlock(head: EvmBlock, { syncedHeight }: EvmDueAddress): number {
  return syncedHeight === null || isGap(head, syncedHeight)
    ? Math.max(0, head.height - INDEX_LAG_BLOCKS + 1)
    : syncedHeight + 1;
}

/** A transfer from the index and from its block is the same one. */
const unique = (movements: readonly EvmMovement[]): EvmMovement[] => [
  ...new Map(movements.map((movement) => [movement.id, movement])).values(),
];

const sumOf = (movements: readonly EvmMovement[], asset: string): bigint =>
  movements.reduce((sum, { assetId, amount }) => (assetId === asset ? sum + amount : sum), 0n);
