import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import { EvmAccountReader, EvmReceiptBudget } from './evm-account-reader';
import { EvmAccountDependencies, EvmHeadMoved, isFailure, requireAnswer, untilStopped } from './evm-account-run';
import type { EvmHistoryKind, EvmHistoryScan } from './evm-account-store';
import { EvmMovement, EvmRegistry, EvmStoredTransaction, indexedMovement, withReceipts } from './evm-ledger';
import type { EvmBlock, EvmIndexedTransfer, EvmProvider, IndexedTransferQuery } from './evm-provider';

/** An address whose history begins starts a run; the interval is the pause between the turns of a long one. */
export const HISTORY_INTERVAL_MS = 30_000;
/** What one customer gets in a run, then it is the next one's turn. */
export const REQUESTS_PER_TURN = 40;
export const RECEIPTS_PER_TURN = 200;
/** Transactions stored together: after a stop only what was not stored is asked for again. */
const TRANSACTIONS_PER_WRITE = 25;
const REOPENED_PER_RUN = 100;

type Stream = {
  query: IndexedTransferQuery;
  /** Everything of this stream from here on was read; -1 when it was read to its end. */
  reached: number;
};

/**
 * Reads the old history from the provider's index (docs/evm-foundation.md, section 8): per direction newest first, once
 * the native transfers and once those of the registry tokens. It goes on from `history_height`, so it needs no page key
 * after a stop. Everybody gets the same bounded turn, in the order of the addresses, those with a gap in known data before
 * those with an old history.
 */
export class EvmHistoryJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = HISTORY_INTERVAL_MS;
  /** The addresses whose turn was last; the next run goes on after them, also when the budget ended that turn. */
  private readonly last: Record<EvmHistoryKind, string> = { gap: '', old: '' };

  constructor(
    private readonly deps: EvmAccountDependencies & {
      /**
       * For the blocks after a gap: they are news the balances show already, so they take the share of the account data
       * and not the one of the old history.
       */
      gapProvider: EvmProvider;
      /** The history of an address is read: it is due for the comparison that completes it. */
      onRead(): void;
      /**
       * Transactions were stored: one can be a payment of ours that is mined. Told per write and right after it, for the
       * next page can take long, fail, or find the budget used up.
       */
      onStored?(): void;
    },
  ) {
    this.name = `evm.${deps.network.id}.history`;
  }

  run(): Promise<void> {
    return untilStopped(this.deps, async () => {
      const { network, store } = this.deps;
      if ((await store.head(network.id)) === null) {
        return;
      }
      const registry = await store.registry(network.id);
      await store.reopenHistories(network.id, REOPENED_PER_RUN);
      const served = new Set<Hex>();
      for (;;) {
        // Before each turn: a gap can come up while an old history is read, and has the larger share of the budget.
        const address = (await this.next('gap', served)) ?? (await this.next('old', served));
        if (address === null) {
          return;
        }
        served.add(address);
        const scan = await store.openHistory(network.id, address, registry);
        // After the scan and for each turn: a gap that came up in this run goes up to a newer block than the run began at,
        // and what the index names above the head of a turn cannot be compared with the chain.
        const head = await store.head(network.id);
        if (scan.to > head.height) {
          // A reorg took the head below it a moment ago: a later run reads it.
          continue;
        }
        try {
          await this.turn(head, registry, address, scan);
        } catch (error) {
          if (!isFailure(error)) {
            throw error;
          }
          // Without the error: a receipt can be of any old block, so what a node says of that one ends no other turn.
          await requireAnswer(this.deps, head);
          this.deps.log.warn('evm history not read', { network: network.id, error });
        }
      }
    });
  }

  /** Whose turn is next among those with such a history; null once all of them had one in this run. */
  private async next(kind: EvmHistoryKind, served: ReadonlySet<Hex>): Promise<Hex | null> {
    const { network, store } = this.deps;
    const address =
      (await store.nextHistory(network.id, this.last[kind], kind)) ?? (await store.nextHistory(network.id, '', kind));
    if (address === null || served.has(address)) {
      return null;
    }
    this.last[kind] = address;
    return address;
  }

  /** Ends early when `addresses` began the history anew meanwhile: that woke this job for another run already. */
  private async turn(head: EvmBlock, registry: EvmRegistry, address: Hex, opened: EvmHistoryScan): Promise<void> {
    const { network, store } = this.deps;
    let scan = opened;
    const { to, from, first, contracts } = scan;
    const provider = from > 0 ? this.deps.gapProvider : this.deps.provider;
    const reader = new EvmAccountReader({ ...this.deps, provider }, head);
    const range = { address, fromHeight: from, toHeight: to };
    const streams: Stream[] = (['in', 'out'] as const).flatMap((direction) => [
      ...(first ? [{ query: { ...range, direction, kind: 'native' as const }, reached: to + 1 }] : []),
      ...(contracts.length > 0
        ? [{ query: { ...range, direction, kind: 'token' as const, contracts }, reached: to + 1 }]
        : []),
    ]);
    const receipts = { left: RECEIPTS_PER_TURN };
    for (let request = 0; request < REQUESTS_PER_TURN; request += 1) {
      const open = streams.filter(({ reached }) => reached >= 0);
      if (open.length === 0) {
        break;
      }
      // The stream that is behind says how far the history as a whole is.
      const stream = open.reduce((a, b) => (b.reached > a.reached ? b : a));
      const { transfers, next } = await provider.indexedTransfers(stream.query);
      if (!(await this.store({ reader, head }, registry, address, transfers, receipts))) {
        return;
      }
      stream.query = { ...stream.query, page: next };
      stream.reached = next === null ? -1 : Math.min(stream.reached, ...transfers.map(({ height }) => height));
      const reached = Math.max(...streams.map((entry) => entry.reached));
      if (reached >= 0 && reached < scan.to) {
        // The block itself may go on in the next page.
        if (!(await store.historyReached(network.id, address, scan, reached))) {
          return;
        }
        scan = { ...scan, to: reached };
      }
    }
    if (streams.every(({ reached }) => reached < 0) && (await store.finishHistory(network.id, address, scan))) {
      this.deps.onRead();
    }
  }

  /**
   * Stores a page, with the receipts of the transactions the address may have paid for and of those in the newest blocks.
   * False when the turn has no receipts left: what was stored stays, and the page is read again.
   */
  private async store(
    { reader, head }: { reader: EvmAccountReader; head: EvmBlock },
    registry: EvmRegistry,
    address: Hex,
    indexed: readonly EvmIndexedTransfer[],
    receipts: EvmReceiptBudget,
  ): Promise<boolean> {
    const { network, store } = this.deps;
    // What is left out is found by the comparison at the end of the history.
    const transfers = await reader.onChain(indexed, receipts);
    if (transfers === null) {
      return false;
    }
    const movements = (part: readonly EvmIndexedTransfer[]) =>
      part.map((transfer) => indexedMovement(address, transfer, registry)).filter((movement) => movement !== null);
    const save = async (transactions: readonly EvmStoredTransaction[], found: readonly EvmMovement[]) => {
      if (!(await store.saveHistory(network.id, address, head, { transactions, movements: found }))) {
        throw new EvmHeadMoved();
      }
      if (transactions.length > 0) {
        this.deps.onStored?.();
      }
    };
    await save([], movements(transfers.filter(({ from }) => from !== address)));
    const sent = new Map<Hex, EvmIndexedTransfer[]>();
    for (const transfer of transfers.filter(({ from }) => from === address)) {
      sent.set(transfer.hash, [...(sent.get(transfer.hash) ?? []), transfer]);
    }
    const hashes = [...sent.keys()];
    for (let at = 0; at < hashes.length; at += TRANSACTIONS_PER_WRITE) {
      const part = hashes.slice(at, at + TRANSACTIONS_PER_WRITE);
      const transactions = await reader.transactions(new Map(part.map((hash) => [hash, sent.get(hash)[0]])), receipts);
      if (transactions === null) {
        return false;
      }
      const found = movements(part.flatMap((hash) => sent.get(hash)));
      await save(transactions, withReceipts(address, found, transactions, registry));
    }
    return true;
  }
}
