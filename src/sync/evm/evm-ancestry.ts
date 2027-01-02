import type { Hex } from '../../evm/evm-hex';
import type { EvmNetwork } from '../../evm/evm-networks';
import { EvmBlock, EvmProvider, EvmProviderUnavailable } from './evm-provider';

export type EvmBlockRef = Pick<EvmBlock, 'height' | 'hash'>;
/** Where a walk begins: a head, with its parent when the answer that told of it named one. */
export type EvmTop = EvmBlockRef & Pick<EvmBlock, 'parentHash'>;

/** A block the hashes of this head lead to. Only {@link EvmAncestry} and `EvmPaymentProof` make one. */
export type EvmProvenBlock = EvmBlockRef & { readonly provenBelow: Hex };

/** Headers one walk asks for; the next one goes on where it ended. More than the confirmed depth of any network. */
export const ANCESTRY_STEPS = 300;
/** Headers asked for at the same time. */
const HEADERS_AT_ONCE = 10;
/** Parents that are remembered: an hour of the fastest network. */
const MAX_PARENTS = 15_000;
/** From each block whose height is a multiple of this, a walk that passed remembers the block this far below. */
export const JUMP_BLOCKS = 200;
const MAX_JUMPS = 5_000;

/**
 * Which block is the parent of which: one for all jobs of a network, so each header is asked for once. That a block has
 * this parent is part of its hash, so no reorg and no node that is behind ever makes it wrong; a reorg only leads to
 * other blocks. Whatever is forgotten, or lost with a restart, is asked for again.
 */
export class EvmParents {
  private readonly parents = new Map<Hex, Hex>();
  private readonly jumps = new Map<Hex, EvmBlockRef>();

  note(hash: Hex, parentHash: Hex | undefined): void {
    if (parentHash !== undefined) {
      remember(this.parents, hash, parentHash, MAX_PARENTS);
    }
  }

  parentOf(hash: Hex): Hex | undefined {
    return this.parents.get(hash);
  }

  noteJump(hash: Hex, below: EvmBlockRef): void {
    remember(this.jumps, hash, below, MAX_JUMPS);
  }

  jumpFrom(hash: Hex): EvmBlockRef | undefined {
    return this.jumps.get(hash);
  }
}

/** The oldest entry goes for a new one. */
export function remember<K, T>(map: Map<K, T>, key: K, value: T, limit: number): void {
  map.set(key, value);
  if (map.size > limit) {
    map.delete(map.keys().next().value);
  }
}

/** The parent hashes do not lead to a block yet, or the asked node is on another chain. It is tried again later. */
export class EvmUnproven extends EvmProviderUnavailable {
  constructor(network: string, reason: string) {
    super(`${network}: a block is not proven to be below the head: ${reason}`);
    this.name = 'EvmUnproven';
  }
}

/**
 * The proof that a block is on the chain of a head (docs/evm-foundation.md, section 9, "Proof of a block"): an unbroken
 * row of parent hashes from that head down to it; far below the head of a payment the row of `EvmHops`. Two answers of the provider that agree
 * with each other can both be of a fork, and a checkpoint that is stored beside the head can be of a block the head is
 * not on. Where a parent is missing there is no answer, and never an acceptance.
 */
export class EvmAncestry {
  /** The walks of many payments begin at one head: what one of them asks for from a block, the others wait for. */
  private readonly reads = new Map<Hex, Promise<number>>();

  constructor(
    private readonly network: EvmNetwork,
    private readonly provider: Pick<EvmProvider, 'header'>,
    private readonly parents = new EvmParents(),
  ) {}

  /** Throws `EvmProviderUnavailable` for a block that is not proven, so nothing is decided by it and it is tried again. */
  async prove(head: EvmTop, { height, hash }: EvmBlockRef): Promise<EvmProvenBlock> {
    const below = await this.hashAt(head, height);
    if (below === null) {
      throw new EvmUnproven(this.network.id, 'it is too far below it for one attempt');
    }
    if (below !== hash) {
      throw new EvmUnproven(this.network.id, 'it is on another chain');
    }
    return { height, hash, provenBelow: head.hash };
  }

  /**
   * The hash of the block of this height on the chain of the head; null when more than `steps` headers are missing on the
   * way: the next call goes on there. Throws when the provider does not answer one, or is on another chain.
   */
  async hashAt(head: EvmTop, height: number, steps = ANCESTRY_STEPS): Promise<Hex | null> {
    if (height > head.height) {
      throw new EvmUnproven(this.network.id, 'it is above it');
    }
    this.parents.note(head.hash, head.parentHash);
    let at: EvmBlockRef = { height: head.height, hash: head.hash };
    let jump: EvmBlockRef | null = null;
    let left = steps;
    while (at.height > height) {
      const far = this.parents.jumpFrom(at.hash);
      if (far !== undefined && far.height >= height) {
        [at, jump] = [far, far];
        continue;
      }
      if (this.parents.parentOf(at.hash) === undefined) {
        // What another walk asked for counts too, and can be more than was left.
        if (left <= 0) {
          return null;
        }
        left -= await this.read(at, Math.max(height + 1, at.height - Math.min(HEADERS_AT_ONCE, left) + 1));
      }
      if (at.height % JUMP_BLOCKS === 0) {
        jump = at;
      }
      at = { height: at.height - 1, hash: this.parents.parentOf(at.hash) };
      if (jump !== null && jump.height - at.height === JUMP_BLOCKS) {
        this.parents.noteJump(jump.hash, at);
      }
    }
    return at.hash;
  }

  /**
   * Asks for the headers from this block down to `lowest` by their heights; answers how many. Every one is a fact of the
   * block it names, whichever chain that is on, so only one of the block itself leads on.
   */
  private read(from: EvmBlockRef, lowest: number): Promise<number> {
    const open = this.reads.get(from.hash);
    if (open !== undefined) {
      return open;
    }
    const read = this.ask(from, lowest).finally(() => this.reads.delete(from.hash));
    this.reads.set(from.hash, read);
    return read;
  }

  private async ask(from: EvmBlockRef, lowest: number): Promise<number> {
    let failure: unknown = null;
    const heights = Array.from({ length: from.height - lowest + 1 }, (_value, at) => from.height - at);
    await Promise.all(
      heights.map(async (height) => {
        try {
          const header = await this.provider.header(height);
          if (header !== null) {
            this.parents.note(header.hash, header.parentHash);
          }
        } catch (error) {
          failure ??= error;
        }
      }),
    );
    if (this.parents.parentOf(from.hash) === undefined) {
      throw failure ?? new EvmUnproven(this.network.id, 'the provider has another block');
    }
    return heights.length;
  }
}
