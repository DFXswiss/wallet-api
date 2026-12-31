import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import { EvmAccountReader, EvmReceiptBudget } from './evm-account-reader';
import { EvmAccountDependencies, EvmHeadMoved, isFailure, requireAnswer, untilStopped } from './evm-account-run';
import { EvmMovement, EvmRegistry, EvmStoredTransaction, indexedMovement, withReceipts } from './evm-ledger';
import type { EvmBlock, EvmIndexedTransfer, IndexedTransferQuery } from './evm-provider';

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
 * after a stop. Everybody gets the same bounded turn, in the order of the addresses.
 */
export class EvmHistoryJob implements SyncJob {
  readonly name: string;
  readonly intervalMs = HISTORY_INTERVAL_MS;
  /** The address whose turn was last; the next run goes on after it, also when the budget ended that turn. */
  private last = '';

  constructor(
    private readonly deps: EvmAccountDependencies & {
      /** The history of an address is read: it is due for the comparison that completes it. */
      onRead(): void;
    },
  ) {
    this.name = `evm.${deps.network.id}.history`;
  }

  run(): Promise<void> {
    return untilStopped(this.deps, async () => {
      const { network, store } = this.deps;
      const head = await store.head(network.id);
      if (head === null) {
        return;
      }
      const registry = await store.registry(network.id);
      await store.reopenHistories(network.id, REOPENED_PER_RUN);
      const served = new Set<Hex>();
      for (;;) {
        const address = (await store.nextHistory(network.id, this.last)) ?? (await store.nextHistory(network.id, ''));
        if (address === null || served.has(address)) {
          return;
        }
        served.add(address);
        this.last = address;
        try {
          await this.turn(head, registry, address);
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

  /** Ends early when `addresses` began the history anew meanwhile: that woke this job for another run already. */
  private async turn(head: EvmBlock, registry: EvmRegistry, address: Hex): Promise<void> {
    const { network, store, provider } = this.deps;
    let scan = await store.openHistory(network.id, address, registry);
    const { to, from, first, contracts } = scan;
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
      if (!(await this.store(head, registry, address, transfers, receipts))) {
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
   * Stores a page, with the receipts of the transactions the address may have paid for. False when the turn has no
   * receipts left: what was stored stays, and the page is read again.
   */
  private async store(
    head: EvmBlock,
    registry: EvmRegistry,
    address: Hex,
    transfers: readonly EvmIndexedTransfer[],
    receipts: EvmReceiptBudget,
  ): Promise<boolean> {
    const { network, store } = this.deps;
    const reader = new EvmAccountReader(this.deps, head);
    const movements = (part: readonly EvmIndexedTransfer[]) =>
      part.map((transfer) => indexedMovement(address, transfer, registry)).filter((movement) => movement !== null);
    const save = async (transactions: readonly EvmStoredTransaction[], found: readonly EvmMovement[]) => {
      if (!(await store.saveHistory(network.id, address, head, { transactions, movements: found }))) {
        throw new EvmHeadMoved();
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
