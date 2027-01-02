import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { ANCESTRY_STEPS, EvmAncestry } from '../../../src/sync/evm/evm-ancestry';
import { EvmBlock, EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';

/** The hash of the block of this height on a chain that is named by one digit. */
const hash = (chain: string, height: number): Hex => `0x${chain}${height.toString(16).padStart(63, '0')}`;
const at = (chain: string, height: number) => ({ height, hash: hash(chain, height) });
const HEAD: EvmBlock = { ...at('a', 1_000), time: new Date(0) };

/**
 * The checkpoints of chain `a`, and a provider on the chain `of` names per height. `isGone`: a reorg took the head while
 * the proof ran.
 */
function ancestry(checkpoints: number[], of: (height: number) => string = () => 'a', isGone = false) {
  const blocks = new Map(checkpoints.map((height) => [height, hash('a', height)]));
  const asked: number[] = [];
  const store = {
    checkpointFrom: async (_network: string, height: number, headHeight: number) => {
      const found = [...blocks.keys()].filter((one) => one >= height && one <= headHeight);
      return found.length === 0 ? null : { height: Math.min(...found), hash: blocks.get(Math.min(...found)) };
    },
    saveCheckpoint: async (_network: string, _head: EvmBlock, block: { height: number; hash: Hex }) => {
      if (!isGone) {
        blocks.set(block.height, block.hash);
      }
      return !isGone;
    },
  };
  const provider = {
    header: async (height: number) => {
      asked.push(height);
      return { hash: hash(of(height), height), parentHash: hash(of(height), height - 1) };
    },
  };
  return { blocks, asked, provider, proof: new EvmAncestry(EVM_NETWORKS.Base, provider, store as never) };
}

describe('the proof that a block is below the head', () => {
  it('is the checkpoint of its height, without a request', async () => {
    const { proof, asked } = ancestry([990, 1_000]);
    await proof.prove(HEAD, at('a', 990));
    await proof.prove(HEAD, HEAD);
    await expect(proof.prove(HEAD, at('b', 990))).rejects.toThrow(EvmProviderUnavailable);
    await expect(proof.prove(HEAD, at('b', 1_000))).rejects.toThrow(EvmProviderUnavailable);
    expect(asked).toEqual([]);
  });

  it('leads over the parents from the next checkpoint above it, and is kept as one', async () => {
    const { proof, asked, blocks } = ancestry([980, 996, 1_000]);
    await proof.prove(HEAD, at('a', 993));
    expect(asked).toEqual([996, 995, 994]);
    expect(blocks.get(993)).toBe(hash('a', 993));
    await proof.prove(HEAD, at('a', 993));
    expect(asked).toHaveLength(3);
  });

  it('refuses a block of a fork between two checkpoints, where nothing stored contradicts it', async () => {
    // The receipt and the block of its height agree with each other, both on the fork `b`.
    const { proof, blocks } = ancestry([980, 1_000], (height) => (height === 993 ? 'b' : 'a'));
    await expect(proof.prove(HEAD, at('b', 993))).rejects.toThrow(EvmProviderUnavailable);
    // The parents lead to the block that is really there, which is kept.
    expect(blocks.get(993)).toBe(hash('a', 993));
    // A provider that is on the fork from there on does not get down to it either.
    const other = ancestry([980, 1_000], (height) => (height >= 993 ? 'b' : 'a'));
    await expect(other.proof.prove(HEAD, at('b', 993))).rejects.toThrow(EvmProviderUnavailable);
    expect([...other.blocks.keys()]).toEqual([980, 1_000]);
  });

  it('proves nothing once a reorg took the head', async () => {
    await expect(ancestry([]).proof.prove(HEAD, at('a', 993))).rejects.toThrow(EvmProviderUnavailable);
    await expect(ancestry([1_000], undefined, true).proof.prove(HEAD, at('a', 993))).rejects.toThrow(
      EvmProviderUnavailable,
    );
  });

  it('goes on where it ended, at its limit and when the budget was used up', async () => {
    const { proof, asked, provider } = ancestry([1_000]);
    const low = at('a', 1_000 - ANCESTRY_STEPS - 5);
    await expect(proof.prove(HEAD, low)).rejects.toThrow(EvmProviderUnavailable);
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
    expect(asked).toHaveLength(ANCESTRY_STEPS + 5);
    expect(new Set(asked).size).toBe(asked.length);
  });
});
