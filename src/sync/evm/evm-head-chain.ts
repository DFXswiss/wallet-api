import type { Hex } from '../../evm/evm-hex';
import { MAX_READ_BLOCKS } from './evm-blocks';
import type { EvmHead, EvmProvider } from './evm-provider';

/**
 * The chain below one head, by the parent each block names (docs/evm-foundation.md, section 8). The provider has many
 * nodes, and one that is behind still answers a height with the block a reorg replaced: such an answer is not what the
 * next block names as its parent, so it never counts as part of this chain.
 */
export class EvmHeadChain {
  /** The proven hashes, from the head down: the head names its own and that of its parent. */
  private readonly hashes: Hex[];

  /** `limit`: how many blocks below the head this chain is followed. */
  constructor(
    private readonly provider: Pick<EvmProvider, 'block'>,
    private readonly head: EvmHead,
    private readonly limit: number,
  ) {
    this.hashes = [head.hash, head.parentHash];
  }

  /** Whether the chain is followed down to this height; below it nothing is ever proven. */
  reaches(height: number): boolean {
    return this.head.height - height <= this.limit;
  }

  /**
   * The hash of the block of this height below the head; null above the head, farther below it than `limit`, and when the
   * provider does not have the blocks between, or not those of this chain: asking again can help then. At most
   * `MAX_READ_BLOCKS` are asked for at once, and what is proven is not asked for again.
   */
  async hashAt(height: number): Promise<Hex | null> {
    const depth = this.head.height - height;
    if (depth < 0 || depth > this.limit) {
      return null;
    }
    while (this.hashes.length <= depth) {
      const from = this.hashes.length - 1;
      const heights = Array.from(
        { length: Math.min(depth - from, MAX_READ_BLOCKS) },
        (_value, at) => this.head.height - from - at,
      );
      for (const block of await Promise.all(heights.map((at) => this.provider.block(at)))) {
        if (block?.hash !== this.hashes.at(-1)) {
          return null;
        }
        this.hashes.push(block.parentHash);
      }
    }
    return this.hashes[depth];
  }
}
