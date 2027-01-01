import type { Hex } from '../../evm/evm-hex';
import { EvmAccountDependencies, EvmHeadMoved, answerOrNull, isFailure } from './evm-account-run';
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

/** The block a transaction was found in. The provider's index names an older one without its hash. */
export type EvmFoundIn = { height: number; time: Date; blockHash?: Hex };

/** The receipts a run may still ask for; every read of one counts, whatever it is for. */
export type EvmReceiptBudget = { left: number };

/** The next nonce of an address after the block of this height. */
export type EvmNonceAt = { nonce: number; height: number };

/** How many nonces of an address were used above `at` up to `nonce` that none of these heights accounts for. */
export const unnamedNonces = (at: EvmNonceAt, nonce: number, sentAt: Iterable<number>): number =>
  nonce - at.nonce - [...sentAt].filter((height) => height > at.height).length;

/**
 * What the jobs of the account data ask of the chain at one head. Everything it answers is of one chain: when an answer
 * names another block for a height than the one below the head, or two answers do, a reorg came in between or the nodes
 * do not agree yet, and the run ends with `EvmHeadMoved`. The blocks below the head are known by their parent hashes, up
 * to `MAX_READ_BLOCKS` of them and as long as each one is there; what is older is compared by two answers alone.
 */
export class EvmAccountReader {
  /** By the hash of the block. */
  private readonly times = new Map<Hex, Date>();
  /**
   * The blocks from the head down, each the parent of the one before, and the lowest height that was asked for: what is
   * not there is not asked for again for every address.
   */
  private linked: { blocks: EvmBlockTransactions[]; lowest: number } = { blocks: [], lowest: Infinity };
  private readonly receipts = new Map<Hex, EvmStoredTransaction>();
  /** What `authorized` answered. */
  private readonly authorizations = new Map<string, number>();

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
    found.forEach((event) => this.requireOnChain(event));
    return found;
  }

  /**
   * The time of the block of this hash, which has to be the one below the head. One that is too deep for that, or that
   * the node did not have with its transactions, is asked for by its height, and has to be the same.
   */
  async timeOf({ height, blockHash }: { height: number; blockHash: Hex }): Promise<Date> {
    if (!this.times.has(blockHash)) {
      const block = (await this.linkedAt(height)) ?? (await this.deps.provider.block(height));
      if (block === null) {
        throw this.unavailable('a block is missing');
      }
      if (block.hash !== blockHash) {
        throw new EvmHeadMoved();
      }
      // Two answers of one node agree with each other also when it is on another chain than the head.
      this.requireOnChain({ height, blockHash });
      this.times.set(blockHash, block.time);
    }
    return this.times.get(blockHash);
  }

  /** The blocks from the head down to this height, as far as they are there; none when that is too deep. */
  private async linkedDownTo(height: number): Promise<EvmBlockTransactions[]> {
    if (this.head.height - height >= MAX_READ_BLOCKS) {
      return [];
    }
    if (height < this.linked.lowest) {
      this.linked = { blocks: await this.deps.blocks.downTo(height, this.head), lowest: height };
    }
    return this.linked.blocks.slice(0, this.head.height - height + 1);
  }

  private async linkedAt(height: number): Promise<EvmBlockTransactions | undefined> {
    return (await this.linkedDownTo(height))[this.head.height - height];
  }

  /** Ends the run when an answer names another block than the one that is known for its height already. */
  private requireOnChain({ height, blockHash }: { height: number; blockHash: Hex }): void {
    const known = height === this.head.height ? this.head : this.linked.blocks[this.head.height - height];
    if (known !== undefined && known.hash !== blockHash) {
      throw new EvmHeadMoved();
    }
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
    const blocks = await this.linkedDownTo(fromHeight);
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

  /**
   * How often the nonce of the address grew above this height by authorizations it signed (EIP-7702) in transactions of
   * others or of its own, as far as the blocks below the head are there. A block says who signed one, and not whether it
   * was valid: that is what the nonce before and after the block says beside the transactions of the address in it. None
   * when the provider cannot say it: the balance does not wait for that, and the nonce stays open instead.
   */
  async authorized(address: Hex, aboveHeight: number): Promise<number> {
    const key = `${address}:${aboveHeight}`;
    if (!this.authorizations.has(key)) {
      const count = await this.countAuthorized(address, aboveHeight).catch((error) => {
        if (isFailure(error)) {
          return 0;
        }
        throw error;
      });
      this.authorizations.set(key, count);
    }
    return this.authorizations.get(key);
  }

  private async countAuthorized(address: Hex, aboveHeight: number): Promise<number> {
    const lowest = Math.max(0, aboveHeight + 1, this.head.height - MAX_READ_BLOCKS + 1);
    let count = 0;
    for (const { hash, parentHash, transactions } of await this.linkedDownTo(lowest)) {
      if (transactions.some(({ authorities }) => authorities?.includes(address))) {
        const [before, after] = [
          await this.deps.provider.nonce(address, parentHash),
          await this.deps.provider.nonce(address, hash),
        ];
        count += after - before - transactions.filter(({ from }) => from === address).length;
      }
    }
    return count;
  }

  /**
   * The first block above `at` in which a nonce of the address was used that no transaction known at the heights `sentAt`
   * accounts for, with the nonce after it. Found by halves, so also in blocks nobody read, for two requests a step. `nonce`
   * is the one at the head and has to hold such a transaction or authorization. The state of an old block is something
   * a node need not have: then this fails as any other read.
   */
  async nextUnnamed(
    address: Hex,
    at: EvmNonceAt,
    nonce: number,
    sentAt: readonly number[],
  ): Promise<{ block: EvmBlockTransactions; at: EvmNonceAt }> {
    let low = at.height;
    let high: EvmNonceAt & { hash: Hex } = { nonce, height: this.head.height, hash: this.head.hash };
    while (high.height - low > 1) {
      const height = Math.floor((low + high.height) / 2);
      const block = (await this.linkedAt(height)) ?? (await this.deps.provider.block(height));
      if (block === null) {
        throw this.unavailable('a block is missing');
      }
      const read = await this.deps.provider.nonce(address, block.hash);
      const sentUntil = sentAt.filter((sent) => sent <= height);
      if (unnamedNonces(at, read, sentUntil) > 0) {
        high = { nonce: read, height, hash: block.hash };
      } else {
        low = height;
      }
    }
    const { hash, ...found } = high;
    const block = (await this.linkedAt(found.height)) ?? (await this.deps.provider.blockTransactions(found.height));
    if (block === null) {
      throw this.unavailable('a block is missing');
    }
    if (block.hash !== hash) {
      throw new EvmHeadMoved();
    }
    return { block, at: found };
  }

  /**
   * Entries of the index beside the chain of the head. The index names no hash and can lag behind a reorg: an entry of one
   * of the newest blocks counts only when its transaction is in the block that is there now, and takes the time of that
   * one. An older entry, or one of a block the node did not have, stays as the index says it.
   */
  async onChain(transfers: readonly EvmIndexedTransfer[]): Promise<(EvmIndexedTransfer & { blockHash?: Hex })[]> {
    const heights = transfers.map(({ height }) => height).filter((at) => this.head.height - at < MAX_READ_BLOCKS);
    if (heights.length > 0) {
      await this.linkedDownTo(Math.min(...heights));
    }
    return transfers.flatMap((transfer) => {
      const block = this.linked.blocks[this.head.height - transfer.height];
      if (block === undefined) {
        return [transfer];
      }
      const isThere = block.transactions.some(({ hash }) => hash === transfer.hash);
      return isThere ? [{ ...transfer, time: block.time, blockHash: block.hash }] : [];
    });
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
    return this.onChain(found);
  }

  /**
   * The transactions with their receipts, from the database where they are stored. `blocks` says in which block each
   * one was found: a receipt from another block says that the chain moved in between. An older entry of the index names no
   * hash, so against it a receipt of another height is only no answer. Null, and nothing asked, when they need more
   * receipts than the budget holds.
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
        this.requireOnChain(receipt);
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

  /**
   * How many nonces the address used since its nonce was stored that neither these transactions, nor the stored ones, nor
   * its authorizations in the newest blocks account for; and the heights of the transactions by their hash.
   */
  async unnamedSent(
    { address, nonce: before, nonceHeight }: Pick<EvmDueAddress, 'address' | 'nonce' | 'nonceHeight'>,
    nonce: number,
    transactions: readonly EvmStoredTransaction[],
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
    return { count: count > 0 ? count - (await this.authorized(address, nonceHeight)) : count, sent };
  }

  private unavailable(reason: string): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.deps.network.id}: ${reason}`);
  }
}
