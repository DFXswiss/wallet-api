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

  constructor(
    private readonly provider: Pick<EvmProvider, 'block'>,
    private readonly head: EvmHead,
  ) {
    this.hashes = [head.hash, head.parentHash];
  }

  /**
   * The hash of the block of this height below the head; null above the head, and when the provider does not have the
   * blocks between, or not those of this chain: asking again can help then. What is proven is not asked for again.
   * Farther below the head than `MAX_READ_BLOCKS` the answer for the height itself has to do.
   */
  async hashAt(height: number): Promise<Hex | null> {
    const depth = this.head.height - height;
    if (depth < 0) {
      return null;
    }
    if (depth > MAX_READ_BLOCKS) {
      return (await this.provider.block(height))?.hash ?? null;
    }
    const from = this.hashes.length - 1;
    const heights = Array.from({ length: Math.max(0, depth - from) }, (_value, at) => this.head.height - from - at);
    for (const block of await Promise.all(heights.map((at) => this.provider.block(at)))) {
      if (block?.hash !== this.hashes.at(-1)) {
        return null;
      }
      this.hashes.push(block.parentHash);
    }
    return this.hashes[depth];
  }
}
