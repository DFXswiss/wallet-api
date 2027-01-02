import type { Hex } from '../../../src/evm/evm-hex';
import { EvmBlocks, MAX_READ_BLOCKS } from '../../../src/sync/evm/evm-blocks';
import { EvmBlockTransactions, EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';

describe('the newest blocks of a network', () => {
  /** The hash of a height on a branch of the chain. */
  const hashOf = (height: number, branch = 0): Hex => `0x${`${branch}${height}`.padStart(64, '0')}`;

  /** A node on one branch from height `fork` on; `answer` replaces what it says. */
  function node() {
    const read: number[] = [];
    const state = { branch: 0, fork: 0, answer: null as ((height: number) => Promise<null>) | null };
    const branchAt = (height: number) => (height >= state.fork ? state.branch : 0);
    const blocks = new EvmBlocks({
      async blockTransactions(height): Promise<EvmBlockTransactions | null> {
        read.push(height);
        if (state.answer !== null) {
          return state.answer(height);
        }
        const [hash, parentHash] = [height, height - 1].map((at) => hashOf(at, branchAt(at)));
        return { hash, parentHash, time: new Date(0), transactions: [] };
      },
    });
    const downTo = async (from: number, height: number) =>
      (await blocks.downTo(from, { height, hash: hashOf(height, branchAt(height)) })).map(({ hash }) => hash);
    return { read, state, blocks, downTo };
  }

  it('are asked for once, whoever needs them, and the newest only', async () => {
    const { read, downTo } = node();
    const [both] = await Promise.all([downTo(99, 100), downTo(98, 100)]);
    expect(both).toEqual([hashOf(100), hashOf(99)]);
    expect(read.sort()).toEqual([100, 98, 99]);
    expect(await downTo(0, 100)).toHaveLength(MAX_READ_BLOCKS);
    expect(read).toHaveLength(MAX_READ_BLOCKS);
    expect(await downTo(101, 100)).toEqual([]);
    expect(await downTo(0, 1)).toEqual([hashOf(1), hashOf(0)]);
  });

  it('follow a reorg: a replaced block is asked for again', async () => {
    const { read, state, downTo } = node();
    await downTo(97, 100);
    Object.assign(state, { branch: 1, fork: 99 });
    read.length = 0;
    expect(await downTo(97, 101)).toEqual([hashOf(101, 1), hashOf(100, 1), hashOf(99, 1), hashOf(98), hashOf(97)]);
    expect(read).toEqual([101, 100, 99]);
  });

  it('tell every job of the network which block is below which', async () => {
    const { blocks, downTo } = node();
    await downTo(98, 100);
    expect([100, 98, 97].map((height) => blocks.parents.parentOf(hashOf(height)))).toEqual([
      hashOf(99),
      hashOf(97),
      undefined,
    ]);
  });

  it('have hashes that are known without a request, as far down as the parents are', async () => {
    const { read, blocks, downTo } = node();
    const head = { height: 100, hash: hashOf(100) };
    expect(blocks.knownHashes(head, 5)).toEqual([hashOf(100)]);
    expect(read).toEqual([]);
    await downTo(98, 100);
    read.length = 0;
    expect(blocks.knownHashes(head, 2)).toEqual([hashOf(100), hashOf(99)]);
    expect(blocks.knownHashes(head, 5)).toEqual([hashOf(100), hashOf(99), hashOf(98), hashOf(97)]);
    // Nothing is below the first block of a chain, whose parent hash names no block.
    blocks.parents.note(hashOf(0), hashOf(0, 9));
    expect(blocks.knownHashes({ height: 0, hash: hashOf(0) }, 5)).toEqual([hashOf(0)]);
    expect(read).toEqual([]);
  });

  it('end above a block that is missing, which the next look asks for again', async () => {
    const { read, state, downTo } = node();
    await downTo(100, 100);
    for (const answer of [async () => null, () => Promise.reject(new EvmProviderUnavailable('no answer'))]) {
      state.answer = answer;
      expect(await downTo(98, 100)).toEqual([hashOf(100)]);
    }
    state.answer = () => Promise.reject(new EvmBudgetUsedUp('used up'));
    await expect(downTo(98, 100)).rejects.toThrow('used up');
    state.answer = null;
    expect(await downTo(98, 100)).toHaveLength(3);
    expect(read).toHaveLength(9);
  });

  it('are none when the node has another block at the height of the head', async () => {
    const { read, state, downTo } = node();
    state.answer = async () => null;
    expect(await downTo(99, 100)).toEqual([]);
    state.answer = null;
    Object.assign(state, { branch: 2, fork: 1_000 });
    expect(await downTo(99, 100)).toHaveLength(2);
    expect(read).toEqual([100, 99, 100, 99]);
  });
});
