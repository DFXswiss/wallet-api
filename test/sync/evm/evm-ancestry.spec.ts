import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { ANCESTRY_STEPS, EvmAncestry, EvmParents, JUMP_BLOCKS } from '../../../src/sync/evm/evm-ancestry';
import { EvmBlock, EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';

/** The hash of the block of this height on a chain that is named by one digit. */
const hash = (chain: string, height: number): Hex => `0x${chain}${height.toString(16).padStart(63, '0')}`;
const at = (chain: string, height: number) => ({ height, hash: hash(chain, height) });
const HEAD: EvmBlock = { ...at('a', 1_000), time: new Date(0) };

/** A provider whose node is, for each height, on the chain `of` names. */
function ancestry(of: (height: number) => string = () => 'a') {
  const asked: number[] = [];
  const provider = {
    header: async (height: number) => {
      asked.push(height);
      return { hash: hash(of(height), height), parentHash: hash(of(height), height - 1) };
    },
  };
  const parents = new EvmParents();
  return { asked, provider, parents, proof: new EvmAncestry(EVM_NETWORKS.Base, provider, parents) };
}

describe('the proof that a block is below the head', () => {
  it('is the row of parents from the head down to it, and says below which head', async () => {
    const { proof, asked } = ancestry();
    expect(await proof.prove(HEAD, at('a', 993))).toEqual({ ...at('a', 993), provenBelow: HEAD.hash });
    expect([...asked].sort()).toEqual([1_000, 994, 995, 996, 997, 998, 999]);
    // What is known is not asked for again, also of another head above it.
    await proof.prove(HEAD, at('a', 993));
    await proof.prove({ ...at('a', 1_001), parentHash: HEAD.hash }, at('a', 995));
    expect(asked).toHaveLength(7);
    await expect(proof.prove(HEAD, at('b', 993))).rejects.toThrow('on another chain');
  });

  it('is the head itself without a request, and nothing above it', async () => {
    const { proof, asked } = ancestry();
    await proof.prove(HEAD, HEAD);
    await expect(proof.prove(HEAD, at('b', 1_000))).rejects.toThrow(EvmProviderUnavailable);
    await expect(proof.prove(HEAD, at('a', 1_001))).rejects.toThrow(EvmProviderUnavailable);
    expect(asked).toEqual([]);
  });

  it('refuses a block of a fork that two answers of a node agree on', async () => {
    // The head came from a node on chain `a`, and the one that is asked is on `b` from the block below it down.
    const { proof, parents } = ancestry((height) => (height < 1_000 ? 'b' : 'a'));
    await expect(proof.prove(HEAD, at('b', 993))).rejects.toThrow('the provider has another block');
    // No answer, not a wrong one: once the node is on the chain of the head the same call leads there.
    const right = new EvmAncestry(EVM_NETWORKS.Base, ancestry().provider, parents);
    await expect(right.prove(HEAD, at('b', 993))).rejects.toThrow('on another chain');
    await right.prove(HEAD, at('a', 993));
  });

  it('gives each of two heads of one height its own chain, whatever was learned first', async () => {
    const parents = new EvmParents();
    const [a, b] = ['a', 'b'].map(
      (chain) => new EvmAncestry(EVM_NETWORKS.Base, ancestry(() => chain).provider, parents),
    );
    expect(await a.hashAt(HEAD, 990)).toBe(hash('a', 990));
    expect(await b.hashAt(at('b', 1_000), 990)).toBe(hash('b', 990));
    expect(await b.hashAt(HEAD, 990)).toBe(hash('a', 990));
  });

  it('goes on where it ended, at its limit and when the budget was used up', async () => {
    const { proof, asked, provider } = ancestry();
    const low = at('a', 1_000 - ANCESTRY_STEPS - 5);
    expect(await proof.hashAt(HEAD, low.height)).toBeNull();
    expect(asked).toHaveLength(ANCESTRY_STEPS);
    const { header } = provider;
    provider.header = async (height) => {
      if (height === low.height + 3) {
        throw new EvmBudgetUsedUp('used up');
      }
      return header(height);
    };
    await expect(proof.prove(HEAD, low)).rejects.toThrow(EvmBudgetUsedUp);
    provider.header = header;
    await proof.prove(HEAD, low);
    // Only the last headers again, and none of the 300 before them.
    expect(asked.slice(ANCESTRY_STEPS).every((height) => height <= low.height + 5)).toBe(true);
    const far = at('a', 1_000 - 2 * ANCESTRY_STEPS - 10);
    await expect(proof.prove(HEAD, far)).rejects.toThrow('too far below');
    await proof.prove(HEAD, far);
  });

  it('asks once for what several payments need at the same time', async () => {
    const { proof, asked } = ancestry();
    const heights = [993, 993, 990, 996];
    const hashes = await Promise.all(heights.map((height) => proof.hashAt(HEAD, height)));
    expect(hashes).toEqual(heights.map((height) => hash('a', height)));
    expect(new Set(asked).size).toBe(asked.length);
  });

  it('remembers long ways, and only those it has walked itself', async () => {
    const { proof, parents } = ancestry();
    const jump = 1_000 - (1_000 % JUMP_BLOCKS);
    await proof.prove(HEAD, at('a', jump - JUMP_BLOCKS + 1));
    expect(parents.jumpFrom(hash('a', jump))).toBeUndefined();
    await proof.prove(HEAD, at('a', jump - JUMP_BLOCKS));
    expect(parents.jumpFrom(hash('a', jump))).toEqual(at('a', jump - JUMP_BLOCKS));
    // A jump that would pass the height is not taken.
    await proof.prove(HEAD, at('a', jump - 7));
    await expect(proof.prove(HEAD, at('b', jump - JUMP_BLOCKS))).rejects.toThrow('on another chain');
  });
});
