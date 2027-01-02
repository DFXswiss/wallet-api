import type { Hex } from '../../evm/evm-hex';
import { answerOrNull } from './evm-account-run';
import { EvmParents } from './evm-ancestry';
import type { EvmBlock, EvmBlockTransactions, EvmProvider } from './evm-provider';

/**
 * The most blocks read with their transactions below a head, one request of 20 compute units each: ten seconds of the
 * fastest network. More of them cost more than the index, which answers for any range at once (480 units).
 */
export const MAX_READ_BLOCKS = 40;

/**
 * The newest blocks of one network with their transactions, shared by the jobs `changes` and `addresses`, so each block
 * is asked for once whoever needs it first (docs/evm-foundation.md, section 7).
 */
export class EvmBlocks {
  /** The newest block in which each stored address sent something, as far as `changes` has seen. */
  readonly sentAt = new Map<Hex, number>();
  private readonly blocks = new Map<number, Promise<EvmBlockTransactions | null>>();

  constructor(
    private readonly provider: Pick<EvmProvider, 'blockTransactions'>,
    /** The same for every job of the network that proves where a block is (`EvmAncestry`). */
    readonly parents = new EvmParents(),
  ) {}

  /**
   * The blocks from the head down to this height, at most `MAX_READ_BLOCKS`, the newest first. Each one is the parent of
   * the one before (`EvmParents`), so a block that a reorg replaced is never among them. Fewer when one is not there.
   */
  async downTo(fromHeight: number, head: Pick<EvmBlock, 'height' | 'hash'>): Promise<EvmBlockTransactions[]> {
    const lowest = Math.max(0, fromHeight, head.height - MAX_READ_BLOCKS + 1);
    for (const height of this.blocks.keys()) {
      if (height <= head.height - MAX_READ_BLOCKS) {
        this.blocks.delete(height);
      }
    }
    const heights = Array.from({ length: Math.max(0, head.height - lowest + 1) }, (_value, at) => head.height - at);
    const read = await Promise.all(heights.map((height) => this.at(height)));
    const linked: EvmBlockTransactions[] = [];
    let { hash } = head;
    for (const [at, height] of heights.entries()) {
      let block = read[at];
      if (block !== null && block.hash !== hash) {
        // It was read before a reorg.
        this.blocks.delete(height);
        block = await this.at(height);
      }
      if (block?.hash !== hash) {
        this.blocks.delete(height);
        break;
      }
      linked.push(block);
      this.parents.note(block.hash, block.parentHash);
      hash = this.parents.parentOf(block.hash);
    }
    return linked;
  }

  /**
   * The hashes of the newest blocks from this head down, at most `count`, as far as any job has learned the parents. It
   * asks the provider for nothing: fewer when a parent is not known yet.
   */
  knownHashes(head: Pick<EvmBlock, 'height' | 'hash'>, count: number): Hex[] {
    const hashes = [head.hash];
    while (hashes.length < Math.min(count, head.height + 1)) {
      const parent = this.parents.parentOf(hashes.at(-1));
      if (parent === undefined) {
        break;
      }
      hashes.push(parent);
    }
    return hashes;
  }

  /** Only an answer is kept: what failed is asked for again the next time. */
  private at(height: number): Promise<EvmBlockTransactions | null> {
    let block = this.blocks.get(height);
    if (block === undefined) {
      block = answerOrNull(this.provider.blockTransactions(height));
      this.blocks.set(height, block);
      const forget = () => {
        if (this.blocks.get(height) === block) {
          this.blocks.delete(height);
        }
      };
      block.then((answer) => answer === null && forget(), forget);
    }
    return block;
  }
}
