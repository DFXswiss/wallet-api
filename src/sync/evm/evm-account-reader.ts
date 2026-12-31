import type { Hex } from '../../evm/evm-hex';
import { EvmAccountDependencies, answerOrNull } from './evm-account-run';
import { MAX_RECENT_BLOCKS } from './alchemy-provider';
import type { EvmStoredTransaction } from './evm-ledger';
import {
  EvmBlock,
  EvmBlockTransactions,
  EvmIndexedTransfer,
  EvmProviderUnavailable,
  EvmTokenTransfer,
  IndexedTransferQuery,
} from './evm-provider';

/**
 * The longest range read from the events, in steps of `MAX_RECENT_BLOCKS`: more than five minutes on every network, so
 * the regular run over all addresses never needs the index. Beyond it the index fills the gap.
 */
export const MAX_EVENT_BLOCKS = 4 * MAX_RECENT_BLOCKS;
/**
 * The most blocks read with their transactions in a run, one request of 20 compute units each: ten seconds of the
 * fastest network. More of them cost more than the index, which answers for any range at once (480 units).
 */
export const MAX_READ_BLOCKS = 40;

export type EvmSentTransaction = EvmBlockTransactions['transactions'][number] & { height: number; time: Date };

/** The receipts a run may still ask for; every read of one counts, whatever it is for. */
export type EvmReceiptBudget = { left: number };

/** What the jobs of the account data ask of the chain at one head. */
export class EvmAccountReader {
  private readonly times = new Map<number, Date>();
  private readonly blocks = new Map<number, EvmBlockTransactions | null>();
  private readonly receipts = new Map<Hex, EvmStoredTransaction>();

  constructor(
    private readonly deps: Pick<EvmAccountDependencies, 'network' | 'store' | 'provider'>,
    private readonly head: EvmBlock,
  ) {}

  /** The `Transfer` events of the registry tokens from or to the addresses, up to the head. */
  async events(contracts: readonly Hex[], addresses: readonly Hex[], fromHeight: number): Promise<EvmTokenTransfer[]> {
    const found: EvmTokenTransfer[] = [];
    for (let from = fromHeight; from <= this.head.height; from += MAX_RECENT_BLOCKS) {
      const toHeight = Math.min(this.head.height, from + MAX_RECENT_BLOCKS - 1);
      const query = { contracts, addresses, fromHeight: from, toHeight };
      found.push(...(await this.deps.provider.recentTokenTransfers(query)));
    }
    return found;
  }

  /** The time of a block. */
  async timeOf(height: number): Promise<Date> {
    if (!this.times.has(height)) {
      const block = await this.deps.provider.block(height);
      if (block === null) {
        throw this.unavailable('a block is missing');
      }
      this.times.set(height, block.time);
    }
    return this.times.get(height);
  }

  /**
   * What the transactions of the blocks from this one to the head send from or to the address: every one of its own,
   * and those of others that brought it something. This is what makes an incoming native transfer known with its block;
   * the index would name it later. `complete` is false when something was left out: the range is too long, a block or a
   * receipt is not there, or the receipts were used up.
   */
  async sent(
    address: Hex,
    fromHeight: number,
    budget: EvmReceiptBudget,
  ): Promise<{ transactions: EvmSentTransaction[]; complete: boolean }> {
    const transactions: EvmSentTransaction[] = [];
    if (this.head.height - fromHeight >= MAX_READ_BLOCKS) {
      return { transactions, complete: false };
    }
    let complete = true;
    for (let height = fromHeight; height <= this.head.height; height += 1) {
      const block = await this.blockOf(height);
      complete = complete && block !== null;
      for (const transaction of block?.transactions ?? []) {
        const { hash, from, to, value } = transaction;
        if (from !== address) {
          if (to !== address || value === 0n) {
            continue;
          }
          if (budget.left === 0) {
            complete = false;
            continue;
          }
          budget.left -= 1;
          // The block does not say whether it reverted. The receipts of its own transactions are read for their fees.
          const receipt = await answerOrNull(this.deps.provider.receipt(hash));
          if (receipt?.height !== height) {
            complete = false;
            continue;
          }
          if (!receipt.success) {
            continue;
          }
        }
        transactions.push({ ...transaction, height, time: block.time });
      }
    }
    return { transactions, complete };
  }

  /** A block with its transactions, asked for once for all addresses of the run; null without an answer. */
  private async blockOf(height: number): Promise<EvmBlockTransactions | null> {
    if (!this.blocks.has(height)) {
      this.blocks.set(height, await answerOrNull(this.deps.provider.blockTransactions(height)));
    }
    return this.blocks.get(height);
  }

  /** All pages of these queries, newest first; null when they need more requests than allowed. */
  async indexed(queries: readonly IndexedTransferQuery[], maxRequests: number): Promise<EvmIndexedTransfer[] | null> {
    const found: EvmIndexedTransfer[] = [];
    let requests = 0;
    for (const query of queries) {
      let page: string | null = null;
      do {
        if (requests === maxRequests) {
          return null;
        }
        requests += 1;
        const answer = await this.deps.provider.indexedTransfers({ ...query, page });
        found.push(...answer.transfers);
        page = answer.next;
      } while (page !== null);
    }
    return found;
  }

  /**
   * The transactions with their receipts, from the database where they are stored. `blocks` says in which block each
   * one was found: a receipt from another block is no answer, because the chain moved in between. Null, and nothing
   * asked, when they need more receipts than the budget holds.
   */
  async transactions(
    blocks: ReadonlyMap<Hex, { height: number; time: Date }>,
    budget: EvmReceiptBudget,
  ): Promise<EvmStoredTransaction[] | null> {
    if (blocks.size === 0) {
      return [];
    }
    const stored = await this.deps.store.transactions(this.deps.network.id, [...blocks.keys()]);
    const known = new Set(stored.map(({ hash }) => hash));
    const read: EvmStoredTransaction[] = [];
    const missing = [...blocks].filter(([hash]) => !known.has(hash));
    if (missing.filter(([hash]) => !this.receipts.has(hash)).length > budget.left) {
      return null;
    }
    for (const [hash, { height, time }] of missing) {
      if (!this.receipts.has(hash)) {
        budget.left -= 1;
        const receipt = await this.deps.provider.receipt(hash);
        if (receipt?.height !== height) {
          throw this.unavailable('the receipt of a transaction is missing');
        }
        const { from, to, success, fee, l1Fee, feeKnown } = receipt;
        this.receipts.set(hash, { hash, height, time, from, to, success, fee, l1Fee, feeKnown });
      }
      read.push(this.receipts.get(hash));
    }
    return [...stored, ...read];
  }

  /** A transaction a reorg took out of its block: in a block again, still waiting, or gone. */
  async again(hash: Hex, budget: EvmReceiptBudget): Promise<EvmStoredTransaction | 'waiting' | 'gone'> {
    budget.left -= 1;
    const receipt = await this.deps.provider.receipt(hash);
    if (receipt === null) {
      return (await this.deps.provider.transaction(hash)) === null ? 'gone' : 'waiting';
    }
    const { height, from, to, success, fee, l1Fee, feeKnown } = receipt;
    return height > this.head.height
      ? 'waiting'
      : { hash, height, time: await this.timeOf(height), from, to, success, fee, l1Fee, feeKnown };
  }

  private unavailable(reason: string): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.deps.network.id}: ${reason}`);
  }
}
