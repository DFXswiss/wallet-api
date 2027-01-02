import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import {
  EvmAccountReader,
  EvmFoundIn,
  EvmIndexBudget,
  EvmNonceAt,
  EvmReceiptBudget,
  EvmSentTransaction,
  unnamedNonces,
} from './evm-account-reader';
import {
  EvmAccountDependencies,
  EvmHeadMissing,
  EvmHeadMoved,
  isFailure,
  requireAnswer,
  untilStopped,
} from './evm-account-run';
import { EvmDueAddress, EvmSnapshot, OVERLAP_BLOCKS } from './evm-account-store';
import { EvmMovement, EvmRegistry, indexedMovement, nativeMovement, withReceipts } from './evm-ledger';
import { EvmBlock, EvmBlockUnknown, EvmBudgetUsedUp, IndexedTransferQuery } from './evm-provider';

/** Every look that opens starts a run; the interval only covers a lost wake-up. */
export const INDEX_INTERVAL_MS = 60_000;
/**
 * Requests to the index for one look. Where the range since a missing payment needs more, the look asks for the newer
 * blocks alone, with the requests that are left; an address that needs more for these goes to the history job.
 */
export const MAX_INDEX_REQUESTS = 10;
/** Blocks searched by the nonce in one look, each found by halves; what is left is the next look's. */
export const MAX_SEARCHES = 5;

/** What a look found: new rows, and whether a payment the nonce counts is still missing. */
type Found = Pick<EvmSnapshot, 'transactions' | 'movements' | 'lacksSent' | 'sentUpTo'>;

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
 * its own, only while the block of the comparison is on the chain. Its requests have a share of the budget below that of
 * the balances, so looks cannot use up what these need.
 *
 * The open looks are in memory. After a restart the address is due again at the latest two minutes after its comparison.
 */
export class EvmIndexJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = INDEX_INTERVAL_MS;
  /** At most one per address, the newest, in the order they opened; a look stays here until it has ended. */
  private readonly looks = new Map<Hex, EvmLook>();
  /** The look that began again because a node did not have a block the index led to. */
  private repeated: EvmLook | null = null;

  constructor(
    private readonly deps: EvmAccountDependencies & {
      /** A look has opened. */
      onOpened(): void;
      /** The old history of an address begins again. */
      onHistory(): void;
      /** What a look found is stored: a payment of this wallet can be one of its transactions. */
      onStored?(): void;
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
    this.deps.onStored?.();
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
      // A node without a block a receipt names is a moment behind, or a reorg came: the look begins again. Once, because
      // the block can also be one no node says anything of anymore, and that must not keep the other looks back.
      if (error instanceof EvmBlockUnknown && this.repeated !== look) {
        this.repeated = look;
        await requireAnswer(this.deps, look.head, error);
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
   * ledger explained them. A payment that is missing can be older, when the history job has read those blocks before the
   * index had it: then since the last block up to which every payment is known. Where that is too much for a look, the
   * history job has read those blocks, and the newer ones are asked for alone, with the requests that are left: both
   * ranges together cost at most `MAX_INDEX_REQUESTS`. What the index does not name either is searched by the nonce. Null
   * when it is too much for one look.
   */
  private async askIndex({ row, head, registry, snapshot, open, receipts }: EvmLook): Promise<Found | null> {
    const { address, explainedHeight, nonceHeight } = row;
    const reader = new EvmAccountReader(this.deps, head);
    const from = snapshot.lacksSent ? Math.min(explainedHeight, nonceHeight) : explainedHeight;
    const contracts = [...registry.tokens].filter(([, asset]) => open.includes(asset)).map(([contract]) => contract);
    const queriesSince = (since: number): IndexedTransferQuery[] => {
      const range = { fromHeight: Math.max(0, since - OVERLAP_BLOCKS), toHeight: head.height };
      return (['in', 'out'] as const).flatMap((direction) => [
        ...(open.includes(registry.native) ? [{ address, direction, kind: 'native' as const, ...range }] : []),
        ...(contracts.length > 0 ? [{ address, direction, kind: 'token' as const, contracts, ...range }] : []),
      ]);
    };
    // A look that begins again has the same receipts as before.
    const budget = { ...receipts };
    const requests: EvmIndexBudget = { left: MAX_INDEX_REQUESTS };
    const newer = from < explainedHeight ? queriesSince(explainedHeight) : [];
    // Each query of the newer range keeps one request.
    const transfers =
      (await reader.indexed(queriesSince(from), requests, newer.length, budget)) ??
      (newer.length > 0 ? await reader.indexed(newer, requests, 0, budget) : null);
    if (transfers === null) {
      return null;
    }
    // By its id: a transfer to itself is in both directions.
    const movements = new Map<string, EvmMovement>();
    const paid = new Map<Hex, EvmFoundIn>();
    const add = (movement: EvmMovement | null, transfer: EvmFoundIn & { hash: Hex; from: Hex }) => {
      if (movement !== null) {
        movements.set(movement.id, movement);
      }
      if (transfer.from === address) {
        paid.set(transfer.hash, transfer);
      }
    };
    transfers.forEach((transfer) => add(indexedMovement(address, transfer, registry), transfer));
    /** All that is found by now, with its receipts. */
    const withFound = async (): Promise<Pick<Found, 'transactions' | 'movements'> | null> => {
      const transactions = await reader.transactions(paid, budget);
      return (
        transactions && {
          transactions,
          movements: withReceipts(address, [...movements.values()], transactions, registry),
        }
      );
    };
    const named = await withFound();
    if (named === null) {
      return null;
    }
    const { nonce } = snapshot;
    const { count, sent } = await reader.unnamedSent(row, nonce, [...snapshot.transactions, ...named.transactions]);
    if (count === 0) {
      return { ...named, lacksSent: 0 };
    }
    const { own, at } = await this.search(reader, row, nonce, sent, budget.left);
    own.forEach((transaction) => add(nativeMovement(address, transaction, registry), transaction));
    // Never null: the search took no more of them than there are receipts left.
    const searched = await withFound();
    const since = { address, nonce: at.nonce, nonceHeight: at.height };
    const left = await reader.unnamedSent(since, nonce, [...snapshot.transactions, ...searched.transactions]);
    return { ...searched, lacksSent: left.count, sentUpTo: at };
  }

  /**
   * Finds what the nonce counts and nothing names in its blocks: a payment the index does not have, as one that reverted,
   * or an authorization in blocks nobody read. Answers the transactions of the address in them, and up to where everything
   * is known now. `room` is how many receipts are left for them: of a block with more, as many are answered, and it stays
   * above `at`, so the next look finds it again and goes on with those that are not stored yet. A node without the state of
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
}
