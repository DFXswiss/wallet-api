import type { Hex } from '../../evm/evm-hex';
import type { EvmAccountDependencies } from './evm-account-run';
import { MAX_RECENT_BLOCKS } from './alchemy-provider';
import type { EvmStoredTransaction } from './evm-ledger';
import {
  EvmBlock,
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

/** What the jobs of the account data ask of the chain at one head. */
export class EvmAccountReader {
  private readonly times = new Map<number, Date>();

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
   * one was found: a receipt from another block is no answer, because the chain moved in between.
   */
  async transactions(blocks: ReadonlyMap<Hex, { height: number; time: Date }>): Promise<EvmStoredTransaction[]> {
    if (blocks.size === 0) {
      return [];
    }
    const stored = await this.deps.store.transactions(this.deps.network.id, [...blocks.keys()]);
    const known = new Set(stored.map(({ hash }) => hash));
    const read: EvmStoredTransaction[] = [];
    for (const [hash, { height, time }] of blocks) {
      if (!known.has(hash)) {
        const receipt = await this.deps.provider.receipt(hash);
        if (receipt?.height !== height) {
          throw this.unavailable('the receipt of a transaction is missing');
        }
        const { from, to, success, fee, l1Fee } = receipt;
        read.push({ hash, height, time, from, to, success, fee, l1Fee });
      }
    }
    return [...stored, ...read];
  }

  /** A transaction a reorg took out of its block: in a block again, still waiting, or gone. */
  async again(hash: Hex): Promise<EvmStoredTransaction | 'waiting' | 'gone'> {
    const receipt = await this.deps.provider.receipt(hash);
    if (receipt === null) {
      return (await this.deps.provider.transaction(hash)) === null ? 'gone' : 'waiting';
    }
    const { height, from, to, success, fee, l1Fee } = receipt;
    return height > this.head.height
      ? 'waiting'
      : { hash, height, time: await this.timeOf(height), from, to, success, fee, l1Fee };
  }

  private unavailable(reason: string): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.deps.network.id}: ${reason}`);
  }
}
