import type { Hex } from '../../evm/evm-hex';
import type { EvmNetwork } from '../../evm/evm-networks';
import { EvmBlockRef, remember } from './evm-ancestry';
import { ANCESTOR_BLOCKS, EvmBudgetUsedUp, EvmProvider } from './evm-provider';

/** Blocks between two places a walk remembers for good, a multiple of {@link ANCESTOR_BLOCKS}. */
export const STRIDE_BLOCKS = 10_000;
/** Hops that are remembered; where more are needed, the strides lead past those that were forgotten. */
const MAX_HOPS = 10_000;

/**
 * The requests for the proofs of old blocks are used up for now. What was found out is kept, so the next attempt goes
 * on there instead of beginning again.
 */
export class EvmUnfinished extends EvmBudgetUsedUp {
  constructor(network: string) {
    super(`${network}: the proof of an old block goes on with the next attempt`);
    this.name = 'EvmUnfinished';
  }
}

/** Runs a request of such a proof; without budget it is not finished. */
export async function unfinished<T>(network: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw error instanceof EvmBudgetUsedUp ? new EvmUnfinished(network) : error;
  }
}

/**
 * The way from a head to a block far below it (docs/evm-foundation.md, section 9, "Proof of a block"): one request per
 * 250 blocks instead of one per block. The state after a block holds the hashes of the 256 blocks below it, and is asked
 * for by the hash of that block, so each hop leads to an ancestor of the block before as a parent hash does, and no
 * height is trusted. The hops end at the multiples of 250, where the walks from every later head meet: a new head costs
 * one hop, and what is below is known. It is part of the hash it was asked with, so nothing remembered is ever wrong.
 */
export class EvmHops {
  private readonly hops = new Map<string, Hex>();
  /** One entry per 10,000 blocks of the chain that were walked, so without a limit: a year of the fastest network is 2 MB. */
  private readonly strides = new Map<Hex, EvmBlockRef>();
  /** What one walk asks for the others wait for. */
  private readonly reads = new Map<string, Promise<Hex>>();

  constructor(
    private readonly network: EvmNetwork,
    private readonly provider: Pick<EvmProvider, 'ancestor'>,
  ) {}

  /**
   * The hash of the block of this height on the chain of `head`; throws when a hop has no answer, and goes on there.
   * `limit` counts the hops down that are not known yet, over as many calls as share it; with none left it throws too.
   */
  async hashAt(head: EvmBlockRef, height: number, limit: { left: number } = { left: Infinity }): Promise<Hex> {
    let at: EvmBlockRef = { height: head.height, hash: head.hash };
    let start: EvmBlockRef | null = null;
    while (at.height > height) {
      const far = this.strides.get(at.hash);
      if (far !== undefined && far.height >= height) {
        at = far;
        continue;
      }
      if (at.height % STRIDE_BLOCKS === 0) {
        start = at;
      }
      const below = Math.max(height, Math.floor((at.height - 1) / ANCESTOR_BLOCKS) * ANCESTOR_BLOCKS);
      at = { height: below, hash: await this.hop(at.hash, below, limit) };
      if (start !== null && start.height - below === STRIDE_BLOCKS) {
        this.strides.set(start.hash, at);
      }
    }
    return at.hash;
  }

  private hop(from: Hex, height: number, limit: { left: number }): Promise<Hex> | Hex {
    const key = `${from}:${height}`;
    const known = this.hops.get(key);
    if (known !== undefined) {
      return known;
    }
    if (limit.left <= 0) {
      throw new EvmUnfinished(this.network.id);
    }
    limit.left -= 1;
    let read = this.reads.get(key);
    if (read === undefined) {
      read = this.ask(key, from, height).finally(() => this.reads.delete(key));
      this.reads.set(key, read);
    }
    return read;
  }

  private async ask(key: string, from: Hex, height: number): Promise<Hex> {
    const hash = await unfinished(this.network.id, this.provider.ancestor(from, height));
    remember(this.hops, key, hash, MAX_HOPS);
    return hash;
  }
}
