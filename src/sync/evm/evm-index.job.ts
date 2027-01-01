import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import { EvmAccountReader, EvmReceiptBudget, MAX_EVENT_BLOCKS } from './evm-account-reader';
import { EvmAccountDependencies, EvmHeadMissing, EvmHeadMoved, isFailure, untilStopped } from './evm-account-run';
import { EvmDueAddress, EvmSnapshot, OVERLAP_BLOCKS } from './evm-account-store';
import { EvmMovement, EvmRegistry, indexedMovement, withReceipts } from './evm-ledger';
import { EvmBlock, EvmBudgetUsedUp, IndexedTransferQuery } from './evm-provider';

/** Every look that opens starts a run; the interval only covers a lost wake-up. */
export const INDEX_INTERVAL_MS = 60_000;
/** Requests to the index of one look; an address with more goes to the history job. */
export const MAX_INDEX_REQUESTS = 10;

/** What a stored comparison left unexplained, for the provider's index. */
export type EvmLook = {
  /** The address as it was before the comparison. */
  row: EvmDueAddress;
  /** The block the comparison was read at. */
  head: EvmBlock;
  registry: EvmRegistry;
  /** What the comparison found, without the look. */
  snapshot: EvmSnapshot;
  /** The assets that differ. */
  open: readonly string[];
  /** What the comparison left of the receipts of the address: both share one number. */
  receipts: EvmReceiptBudget;
};

/**
 * Asks the provider's transfer index for what a stored comparison could not explain (docs/evm-foundation.md, section 7).
 * It is a job of its own, so an index that is slow or does not answer holds up no balance: neither of this address, which
 * is stored before its look opens, nor of any other one, nor that of the next head. What it finds is stored in a step of
 * its own, only while the block of the comparison is on the chain.
 *
 * The open looks are in memory. After a restart the address is due again at the latest two minutes after its comparison.
 */
export class EvmIndexJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = INDEX_INTERVAL_MS;
  /** At most one per address, the newest, in the order they opened; a look stays here until it has ended. */
  private readonly looks = new Map<Hex, EvmLook>();

  constructor(
    private readonly deps: EvmAccountDependencies & {
      /** A look has opened. */
      onOpened(): void;
      /** The old history of an address begins again. */
      onHistory(): void;
    },
  ) {
    this.name = `evm.${deps.network.id}.index`;
  }

  /** Whether a look is open: of this address, or of any. */
  isOpen(address?: Hex): boolean {
    return address === undefined ? this.looks.size > 0 : this.looks.has(address);
  }

  /** In the place of an older look at the same address. */
  open(look: EvmLook): void {
    this.looks.delete(look.row.address);
    this.looks.set(look.row.address, look);
    this.deps.onOpened();
  }

  /** A newer comparison of the address needs no look. */
  drop(address: Hex): void {
    this.looks.delete(address);
  }

  run(): Promise<void> {
    return untilStopped(this.deps, async () => {
      for (;;) {
        const [look] = this.looks.values();
        if (look === undefined) {
          return;
        }
        try {
          await this.take(look);
        } catch (error) {
          if (error instanceof EvmBudgetUsedUp || error instanceof EvmHeadMissing || isFailure(error)) {
            // It stays open: the next head starts it again.
            throw error;
          }
          this.end(look);
          // After a reorg the address is due again by itself. The other looks can be of blocks that are still there.
          if (!(error instanceof EvmHeadMoved)) {
            throw error;
          }
        }
        this.end(look);
      }
    });
  }

  private end(look: EvmLook): void {
    if (this.looks.get(look.row.address) === look) {
      this.looks.delete(look.row.address);
    }
  }

  private async take(look: EvmLook): Promise<void> {
    const { network, store, headProvider } = this.deps;
    const { row, head, registry } = look;
    const snapshot = await this.ask(look);
    const block = await headProvider.block(head.height);
    if (block === null) {
      throw new EvmHeadMissing();
    }
    const hasNewer = () => this.looks.has(row.address) && this.looks.get(row.address) !== look;
    if (block.hash !== head.hash || !(await store.saveLook(network.id, head, registry, row, snapshot, hasNewer()))) {
      throw new EvmHeadMoved();
    }
    if (snapshot.toHistory) {
      this.deps.onHistory();
    }
  }

  /** The comparison with what the look adds to it, and with nothing of what is stored already. */
  private async ask(look: EvmLook): Promise<EvmSnapshot> {
    const { network, log } = this.deps;
    const base: EvmSnapshot = { ...look.snapshot, transactions: [], movements: [], gone: [] };
    try {
      const found = await this.askIndex(look);
      if (found === null) {
        return { ...base, toHistory: true };
      }
      if (found.lacksSent) {
        // It answered, but does not have a payment yet that the chain counts. Without the address, as below.
        log.warn('evm transfer index lacks a payment', { network: network.id });
      }
      return { ...base, ...found, index: 'asked' };
    } catch (error) {
      if (!isFailure(error)) {
        throw error;
      }
      // Without the address: it belongs to a customer.
      log.warn('evm transfer index not read', { network: network.id, error });
      // The history job asks until the index answers: blocks nobody read may be among what it was asked for. Without a
      // request none are, so the difference stays open and the next look asks again.
      return { ...base, toHistory: look.row.indexDue };
    }
  }

  /**
   * What only the index knows of the assets whose balance the blocks do not explain: since the block up to which the
   * ledger explained them. A payment that is missing can be older when the history job has read those blocks before the
   * index had it. Null when it is too much for one look.
   */
  private async askIndex({
    row,
    head,
    registry,
    snapshot,
    open,
    receipts,
  }: EvmLook): Promise<Pick<EvmSnapshot, 'transactions' | 'movements' | 'lacksSent'> | null> {
    const { address, explainedHeight, nonceHeight } = row;
    const reader = new EvmAccountReader(this.deps, head);
    const from = snapshot.lacksSent
      ? Math.min(explainedHeight, Math.max(nonceHeight, explainedHeight - MAX_EVENT_BLOCKS))
      : explainedHeight;
    const range = { fromHeight: Math.max(0, from - OVERLAP_BLOCKS), toHeight: head.height };
    const contracts = [...registry.tokens].filter(([, asset]) => open.includes(asset)).map(([contract]) => contract);
    const queries: IndexedTransferQuery[] = (['in', 'out'] as const).flatMap((direction) => [
      ...(open.includes(registry.native) ? [{ address, direction, kind: 'native' as const, ...range }] : []),
      ...(contracts.length > 0 ? [{ address, direction, kind: 'token' as const, contracts, ...range }] : []),
    ]);
    const transfers = await reader.indexed(queries, MAX_INDEX_REQUESTS);
    if (transfers === null) {
      return null;
    }
    // A transfer to itself is in both directions.
    const movements = new Map<string, EvmMovement>();
    for (const transfer of transfers) {
      const movement = indexedMovement(address, transfer, registry);
      if (movement !== null) {
        movements.set(movement.id, movement);
      }
    }
    const sent = transfers.filter((transfer) => transfer.from === address);
    // A look that begins again has the same receipts as before.
    const transactions = await reader.transactions(new Map(sent.map((transfer) => [transfer.hash, transfer])), {
      ...receipts,
    });
    return transactions === null
      ? null
      : {
          transactions,
          movements: withReceipts(address, [...movements.values()], transactions, registry),
          lacksSent: await reader.lacksSent(row, snapshot.nonce, transactions),
        };
  }
}
