import type { Hex } from '../../evm/evm-hex';
import { EvmAccountDependencies, EvmHeadMoved, answerOrNull, isFailure } from './evm-account-run';
import type { EvmDueAddress } from './evm-account-store';
import { EvmAncestry } from './evm-ancestry';
import { MAX_READ_BLOCKS } from './evm-blocks';
import { MAX_RECENT_BLOCKS } from './alchemy-provider';
import type { EvmStoredTransaction } from './evm-ledger';
import {
  EvmBlock,
  EvmBlockTransactions,
  EvmBlockUnknown,
  EvmIndexedTransfer,
  EvmProviderUnavailable,
  EvmReceipt,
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

/** The requests to the index a run of one address may still make, whatever ranges they are for. */
export type EvmIndexBudget = { left: number };

/** The next nonce of an address after the block of this height. */
export type EvmNonceAt = { nonce: number; height: number };

/** How many nonces of an address were used above `at` up to `nonce` that none of these heights accounts for. */
export const unnamedNonces = (at: EvmNonceAt, nonce: number, sentAt: Iterable<number>): number =>
  nonce - at.nonce - [...sentAt].filter((height) => height > at.height).length;

/**
 * Whether an entry of the index is what its transaction did where it is now. Mined again after a reorg, also at the same
 * height, a transaction can revert, move something else, or write its log at another place of the block. The entry of
 * what the sender of a reverted one wanted to send stays: it leads to the fee.
 */
const hasHappened = (
  { kind, contract, from, to, value, logIndex }: EvmIndexedTransfer,
  receipt: EvmReceipt,
): boolean =>
  kind === 'token'
    ? receipt.transfers.some(
        (event) =>
          event.logIndex === logIndex &&
          event.contract === contract &&
          event.from === from &&
          event.to === to &&
          event.value === value,
      )
    : receipt.success || (kind === 'native' && receipt.from === from);

/**
 * What the jobs of the account data ask of the chain at one head. Everything it answers is of one chain: when an answer
 * names another block for a height than the one below the head, or two answers do, a reorg came in between or the nodes
 * do not agree yet, and the run ends with `EvmHeadMoved`. The newest `MAX_READ_BLOCKS` blocks are known by their parent
 * hashes from the head down, and by nothing else: where one is missing in that row, what lies below it is refused. So is
 * every other one below the confirmed depth ({@link EvmAncestry}), on the networks where that is more than these. What is
 * older is final, and compared by two answers alone.
 */
export class EvmAccountReader {
  /** By the hash of the block. */
  private readonly times = new Map<Hex, Date>();
  /**
   * The blocks from the head down, each the parent of the one before, and the lowest height that was asked for: what is
   * not there is not asked for again for every address.
   */
  private linked: { blocks: EvmBlockTransactions[]; lowest: number } = { blocks: [], lowest: Infinity };
  private readonly receipts = new Map<Hex, EvmReceipt>();
  /** What `authorized` answered. */
  private readonly authorizations = new Map<string, number>();
  private readonly ancestry: EvmAncestry;

  constructor(
    private readonly deps: Pick<EvmAccountDependencies, 'network' | 'store' | 'provider' | 'blocks'>,
    private readonly head: EvmBlock,
  ) {
    this.ancestry = new EvmAncestry(deps.network, deps.provider, deps.blocks.parents);
  }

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

  /** The time of the block of this hash, which has to be the one below the head. */
  async timeOf({ height, blockHash }: { height: number; blockHash: Hex }): Promise<Date> {
    if (!this.times.has(blockHash)) {
      this.times.set(blockHash, (await this.blockAt(height, blockHash)).time);
    }
    return this.times.get(blockHash);
  }

  /** Whether the block of this height has to be known by the parent hashes. */
  private isRecent(height: number): boolean {
    return this.head.height - height < MAX_READ_BLOCKS;
  }

  /**
   * The block of a height on the chain of the head; `named` is the one another answer gives for it, and has to be the
   * same. A node that says one thing of a recent block twice can be on another chain all the same, so what the parent
   * hashes do not lead to is refused: it is asked for again with the next head.
   */
  private async blockAt(height: number, named?: Hex): Promise<Pick<EvmBlock, 'hash' | 'time'>> {
    const known = height === this.head.height ? this.head : await this.linkedAt(height);
    const block = known ?? (await this.deps.provider.block(height));
    if (block === null) {
      throw this.unavailable('a block is missing');
    }
    if (named !== undefined && block.hash !== named) {
      throw new EvmHeadMoved();
    }
    if (known === undefined && this.isRecent(height)) {
      throw this.unavailable('a block is not known to be on the chain of the head');
    }
    await this.requireBelow(height, block.hash);
    return block;
  }

  /** Ends the run when a block that is not final yet, and older than the ones above, is not below the head. */
  private async requireBelow(height: number, hash: Hex): Promise<void> {
    if (this.isRecent(height) || this.head.height - height >= this.deps.network.confirmations) {
      return;
    }
    const below = await this.ancestry.hashAt(this.head, height);
    if (below === null) {
      throw this.unavailable('a block is not known to be on the chain of the head');
    }
    if (below !== hash) {
      throw new EvmHeadMoved();
    }
  }

  /** The blocks from the head down to this height, as far as they are there; none when that is too deep. */
  private async linkedDownTo(height: number): Promise<EvmBlockTransactions[]> {
    if (!this.isRecent(height)) {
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

  /** Asked for once; null while the transaction is in no block the node has. */
  private async receiptOf(hash: Hex, budget: EvmReceiptBudget): Promise<EvmReceipt | null> {
    if (!this.receipts.has(hash)) {
      budget.left -= 1;
      const receipt = await this.deps.provider.receipt(hash);
      if (receipt === null) {
        return null;
      }
      this.receipts.set(hash, receipt);
    }
    return this.receipts.get(hash);
  }

  /**
   * The receipt of a transaction that was found in this block: one of another block says that the chain moved in between.
   * An older entry of the index names no hash, so against it a receipt of another height is only no answer.
   */
  private async receiptIn(
    { height, blockHash }: Pick<EvmFoundIn, 'height' | 'blockHash'>,
    hash: Hex,
    budget: EvmReceiptBudget,
  ): Promise<EvmReceipt> {
    const receipt = await this.receiptOf(hash, budget);
    if (receipt !== null && blockHash !== undefined && receipt.blockHash !== blockHash) {
      throw new EvmHeadMoved();
    }
    if (receipt?.height !== height) {
      throw this.unavailable('the receipt of a transaction is missing');
    }
    await this.requireBelow(height, receipt.blockHash);
    return receipt;
  }

  /** Whether the budget holds a receipt for each of these that was not asked for yet. */
  private isWithin(budget: EvmReceiptBudget, transactions: readonly { hash: Hex }[]): boolean {
    const hashes = new Set(transactions.map(({ hash }) => hash));
    return [...hashes].filter((hash) => !this.receipts.has(hash)).length <= budget.left;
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
    if (!this.isRecent(fromHeight)) {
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
          // The block does not say whether it reverted. The receipts of its own transactions are read for their fees.
          const receipt = await answerOrNull(this.receiptOf(hash, budget));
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
   * was valid: that is what the nonce before and after the block says beside the transactions of the address in it. The
   * same is asked of a block that holds more of them than are read. None when the provider cannot say it: the balance does
   * not wait for that, and the nonce stays open instead.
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
    for (const { hash, parentHash, transactions, hasMoreAuthorities } of await this.linkedDownTo(lowest)) {
      if (hasMoreAuthorities || transactions.some(({ authorities }) => authorities?.includes(address))) {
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
      const { hash } = await this.blockAt(height);
      const read = await this.deps.provider.nonce(address, hash);
      const sentUntil = sentAt.filter((sent) => sent <= height);
      if (unnamedNonces(at, read, sentUntil) > 0) {
        high = { nonce: read, height, hash };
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
   * of the newest blocks counts only when its transaction is in the block that is there now and its receipt there says the
   * same (`hasHappened`), and takes the time of that block. An older entry stays as the index says it. Null when they need
   * more receipts than the budget holds. A block that is missing among the newest ones is no answer (`EvmBlockUnknown`):
   * nothing says then whether the entry is of this chain.
   */
  async onChain(
    transfers: readonly EvmIndexedTransfer[],
    budget: EvmReceiptBudget,
  ): Promise<(EvmIndexedTransfer & { blockHash?: Hex })[] | null> {
    const heights = [...new Set(transfers.map(({ height }) => height))].filter((height) => this.isRecent(height));
    if (heights.length === 0) {
      return [...transfers];
    }
    await this.linkedDownTo(Math.min(...heights));
    const blocks = new Map(heights.map((height) => [height, this.linked.blocks[this.head.height - height]]));
    if ([...blocks.values()].includes(undefined)) {
      throw new EvmBlockUnknown(`${this.deps.network.id}: a block the index names is not known to be on the chain`);
    }
    const there = transfers.filter(({ height, hash }) =>
      blocks.get(height)?.transactions.some((transaction) => transaction.hash === hash),
    );
    if (!this.isWithin(budget, there)) {
      return null;
    }
    const happened = new Map<EvmIndexedTransfer, EvmIndexedTransfer & { blockHash: Hex }>();
    for (const transfer of there) {
      const { hash: blockHash, time } = blocks.get(transfer.height);
      if (hasHappened(transfer, await this.receiptIn({ ...transfer, blockHash }, transfer.hash, budget))) {
        happened.set(transfer, { ...transfer, time, blockHash });
      }
    }
    return transfers
      .filter((transfer) => happened.has(transfer) || !blocks.has(transfer.height))
      .map((transfer) => happened.get(transfer) ?? transfer);
  }

  /**
   * All pages of these queries, newest first; null when they need more receipts than allowed, or more requests than are
   * left above `reserved`.
   */
  async indexed(
    queries: readonly IndexedTransferQuery[],
    requests: EvmIndexBudget,
    reserved: number,
    receipts: EvmReceiptBudget,
  ): Promise<EvmIndexedTransfer[] | null> {
    const found: EvmIndexedTransfer[] = [];
    for (const query of queries) {
      let page: string | null = null;
      do {
        if (requests.left === reserved) {
          return null;
        }
        requests.left -= 1;
        const answer = await this.deps.provider.indexedTransfers({ ...query, page });
        found.push(...answer.transfers);
        page = answer.next;
      } while (page !== null);
    }
    return this.onChain(found, receipts);
  }

  /**
   * The transactions with their receipts, from the database where they are stored. `blocks` says in which block each
   * one was found. Null, and nothing asked, when they need more receipts than the budget holds.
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
    const missing = [...blocks].filter(([hash]) => !known.has(hash)).map(([hash, found]) => ({ hash, found }));
    if (!this.isWithin(budget, missing)) {
      return null;
    }
    const read: EvmStoredTransaction[] = [];
    for (const { hash, found } of missing) {
      const { from, to, success, fee, l1Fee, feeKnown } = await this.receiptIn(found, hash, budget);
      read.push({ hash, height: found.height, time: found.time, from, to, success, fee, l1Fee, feeKnown });
    }
    return [...stored, ...read];
  }

  /** A transaction a reorg took out of its block: in a block again, still waiting, or gone. */
  async again(hash: Hex, budget: EvmReceiptBudget): Promise<EvmStoredTransaction | 'waiting' | 'gone'> {
    const receipt = await this.receiptOf(hash, budget);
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
    const authorized = count > 0 ? await this.authorized(address, nonceHeight) : 0;
    return { count: Math.max(0, count - authorized), sent };
  }

  private unavailable(reason: string): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.deps.network.id}: ${reason}`);
  }
}
