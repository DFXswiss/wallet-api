import type { Hex } from '../../evm/evm-hex';
import { EvmAccountDependencies, EvmHeadMoved, answerOrNull } from './evm-account-run';
import type { EvmDueAddress } from './evm-account-store';
import { MAX_READ_BLOCKS } from './evm-blocks';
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
export type EvmSentTransaction = EvmBlockTransactions['transactions'][number] & {
  height: number;
  blockHash: Hex;
  time: Date;
};

/** The block a transaction was found in. The provider's index names it without its hash. */
export type EvmFoundIn = { height: number; time: Date; blockHash?: Hex };

/** The receipts a run may still ask for; every read of one counts, whatever it is for. */
export type EvmReceiptBudget = { left: number };

/**
 * What the jobs of the account data ask of the chain at one head. Everything it answers is of one chain: when two answers
 * name another block for one height, a reorg came in between, and the run ends with `EvmHeadMoved`.
 */
export class EvmAccountReader {
  /** By the hash of the block. */
  private readonly times = new Map<Hex, Date>();
  /** By the lowest height: what is not there is not asked for again for every address. */
  private readonly blocks = new Map<number, EvmBlockTransactions[]>();
  private readonly receipts = new Map<Hex, EvmStoredTransaction>();

  constructor(
    private readonly deps: Pick<EvmAccountDependencies, 'network' | 'store' | 'provider' | 'blocks'>,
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
    // A range cannot name a hash, so what it answers says which chain it is of.
    if (found.some(({ height, blockHash }) => height === this.head.height && blockHash !== this.head.hash)) {
      throw new EvmHeadMoved();
    }
    return found;
  }

  /** The time of the block of this hash; it is asked for by its height, and has to be the same one. */
  async timeOf({ height, blockHash }: { height: number; blockHash: Hex }): Promise<Date> {
    if (!this.times.has(blockHash)) {
      const block = await this.deps.provider.block(height);
      if (block === null) {
        throw this.unavailable('a block is missing');
      }
      if (block.hash !== blockHash) {
        throw new EvmHeadMoved();
      }
      this.times.set(blockHash, block.time);
    }
    return this.times.get(blockHash);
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
    if (!this.blocks.has(fromHeight)) {
      this.blocks.set(fromHeight, await this.deps.blocks.downTo(fromHeight, this.head));
    }
    const blocks = this.blocks.get(fromHeight);
    let complete = blocks.length === this.head.height - fromHeight + 1;
    for (const [at, block] of blocks.entries()) {
      const height = this.head.height - at;
      for (const transaction of block.transactions) {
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
          if (receipt === null) {
            complete = false;
            continue;
          }
          if (receipt.blockHash !== block.hash) {
            throw new EvmHeadMoved();
          }
          if (!receipt.success) {
            continue;
          }
        }
        transactions.push({ ...transaction, height, blockHash: block.hash, time: block.time });
      }
    }
    return { transactions, complete };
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
   * one was found: a receipt from another block says that the chain moved in between. The index can be behind the chain
   * and names no hash, so against its entry a receipt of another height is only no answer. Null, and nothing asked, when
   * they need more receipts than the budget holds.
   */
  async transactions(
    blocks: ReadonlyMap<Hex, EvmFoundIn>,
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
    for (const [hash, { height, time, blockHash }] of missing) {
      if (!this.receipts.has(hash)) {
        budget.left -= 1;
        const receipt = await this.deps.provider.receipt(hash);
        if (receipt !== null && blockHash !== undefined && receipt.blockHash !== blockHash) {
          throw new EvmHeadMoved();
        }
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
      : { hash, height, time: await this.timeOf(receipt), from, to, success, fee, l1Fee, feeKnown };
  }

  /** Whether the address sent more since its nonce was stored than these transactions and the stored ones. */
  async lacksSent(
    { address, nonce: before, nonceHeight }: Pick<EvmDueAddress, 'address' | 'nonce' | 'nonceHeight'>,
    nonce: number,
    transactions: readonly EvmStoredTransaction[],
  ): Promise<boolean> {
    if (before === null) {
      return false;
    }
    const isNew = ({ from, height }: EvmStoredTransaction) => from === address && height > nonceHeight;
    const sent = new Set(transactions.filter(isNew).map(({ hash }) => hash));
    if (nonce - before > sent.size) {
      const stored = await this.deps.store.sentAbove(this.deps.network.id, address, nonceHeight);
      stored.forEach((hash) => sent.add(hash));
    }
    return nonce - before > sent.size;
  }

  private unavailable(reason: string): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.deps.network.id}: ${reason}`);
  }
}
