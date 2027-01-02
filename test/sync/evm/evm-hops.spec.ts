import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../../src/evm/evm-networks';
import { PROOFS_PER_MINUTE } from '../../../src/sync/evm/compute-budget';
import { ANCESTRY_STEPS } from '../../../src/sync/evm/evm-ancestry';
import { EvmHops, EvmUnfinished } from '../../../src/sync/evm/evm-hops';
import { EvmPaymentProof } from '../../../src/sync/evm/evm-payment-proof';
import { ANCESTOR_BLOCKS, EvmBudgetUsedUp, EvmProvider } from '../../../src/sync/evm/evm-provider';
import { EVM_METHOD_COSTS } from '../../../src/sync/evm/evm-rpc-client';

const TOP = 500_000_123;
const blockHash = (height: number, chain = 'a'): Hex => `0x${chain}${height.toString(16).padStart(63, '0')}`;
const heightOf = (hash: Hex) => parseInt(hash.slice(3), 16);
const headAt = (height: number, chain = 'a') => ({ height, hash: blockHash(height, chain), time: new Date(0) });
const FROM: Hex = `0x${'a1'.repeat(20)}`;
const WINNER: Hex = `0x${'9'.repeat(64)}`;

/**
 * A chain on which the address used its nonce 4 in the block `usedAt`. Every request about an old block is counted, and
 * only `left` of them are answered until somebody sets it again.
 */
function chain(usedAt = Infinity) {
  const asked = { ancestor: 0, nonce: 0, nonceUser: 0 };
  const budget = { left: Infinity };
  const count = (what: keyof typeof asked) => {
    if (budget.left <= 0) {
      throw new EvmBudgetUsedUp('used up');
    }
    budget.left -= 1;
    asked[what] += 1;
  };
  const far = {
    ancestor: async (hash: Hex, height: number) => {
      count('ancestor');
      const distance = heightOf(hash) - height;
      if (distance < 1 || distance > ANCESTOR_BLOCKS) {
        throw new Error('no network keeps the hash of this block');
      }
      return blockHash(height, hash[2]);
    },
    nonce: async (_address: Hex, hash: Hex) => {
      count('nonce');
      return heightOf(hash) >= usedAt ? 5 : 4;
    },
    nonceUser: async (height: number) => {
      // The block, and how many transactions it has.
      count('nonceUser');
      count('nonceUser');
      const user = height === usedAt ? WINNER : null;
      return { hash: blockHash(height), transactions: [WINNER], user, next: null as null };
    },
  };
  const headers: number[] = [];
  const near = {
    receipt: async (): Promise<null> => null,
    header: async (height: number) => {
      headers.push(height);
      return { hash: blockHash(height), parentHash: blockHash(height - 1) };
    },
    nonce: async (_address: Hex, hash: Hex) => (heightOf(hash) >= usedAt ? 5 : 4),
  };
  const requests = () => asked.ancestor + asked.nonce + asked.nonceUser;
  return { asked, budget, far, near, headers, requests };
}

/** What a stop of this many blocks costs at most, as docs/evm-foundation.md has it in section 9, "Proof of a block". */
function worstCase(blocks: number) {
  const depth = Math.ceil(Math.log2(blocks));
  const hops = Math.ceil((2 * blocks) / ANCESTOR_BLOCKS) + 2 * depth + 4;
  const nonces = 2 * depth + 3;
  return { known: Math.ceil(blocks / ANCESTOR_BLOCKS) + 1, requests: hops + nonces + 2, hops, nonces };
}

describe('the way to a block far below the head', () => {
  it.each([28_800, 1_500_000])(
    'takes a request per 250 blocks for one %i blocks below, and is known then',
    async (blocks) => {
      const { asked, far } = chain();
      const hops = new EvmHops(EVM_NETWORKS.Arbitrum, far);
      expect(await hops.hashAt(headAt(TOP), TOP - blocks)).toBe(blockHash(TOP - blocks));
      expect(asked.ancestor).toBeLessThanOrEqual(worstCase(blocks).known);
      // A later head costs the hops down to where the two walks meet.
      const before = asked.ancestor;
      expect(await hops.hashAt(headAt(TOP + 300), TOP - blocks)).toBe(blockHash(TOP - blocks));
      expect(asked.ancestor - before).toBeLessThanOrEqual(2);
    },
  );

  it('ends after any stop: each attempt goes on where the budget ended the one before, whatever head it has', async () => {
    const { asked, budget, far } = chain();
    const hops = new EvmHops(EVM_NETWORKS.Arbitrum, far);
    // More hops than are remembered one by one.
    const target = TOP - 3_000_000;
    let found: Hex | null = null;
    let attempts = 0;
    while (found === null && attempts < 100) {
      budget.left = PROOFS_PER_MINUTE;
      found = await hops.hashAt(headAt(TOP + attempts * 200), target).catch((error) => {
        expect(error).toBeInstanceOf(EvmUnfinished);
        return null;
      });
      attempts += 1;
    }
    expect(found).toBe(blockHash(target));
    // At most three hops of each attempt lead from its head to what is known, with those that were forgotten meanwhile.
    expect(attempts).toBeLessThanOrEqual(Math.ceil(12_001 / (PROOFS_PER_MINUTE - 3)));
    expect(asked.ancestor).toBeLessThanOrEqual(12_001 + 3 * attempts);
  });

  it('asks for no more than it may, over as many calls as share the limit, and goes on with the next one', async () => {
    const { asked, far } = chain();
    const hops = new EvmHops(EVM_NETWORKS.Arbitrum, far);
    const head = headAt(TOP);
    const limit = { left: 5 };
    expect(await hops.hashAt(head, TOP - 500, limit)).toBe(blockHash(TOP - 500));
    await expect(hops.hashAt(head, TOP - 2_000, limit)).rejects.toThrow(EvmUnfinished);
    expect([asked.ancestor, limit.left]).toEqual([5, 0]);
    // What is known costs nothing.
    expect(await hops.hashAt(head, TOP - 500, limit)).toBe(blockHash(TOP - 500));
    expect(await hops.hashAt(head, TOP - 2_000, { left: 7 })).toBe(blockHash(TOP - 2_000));
  });

  it('is that of the chain of the head, and asked for once by all who need it at the same time', async () => {
    const { asked, far } = chain();
    const hops = new EvmHops(EVM_NETWORKS.Base, far);
    const both = await Promise.all([1, 2].map(() => hops.hashAt(headAt(TOP), TOP - 1_000)));
    expect(both).toEqual([blockHash(TOP - 1_000), blockHash(TOP - 1_000)]);
    expect(asked.ancestor).toBe(5);
    expect(await hops.hashAt(headAt(TOP, 'b'), TOP - 1_000)).toBe(blockHash(TOP - 1_000, 'b'));
  });
});

describe('who used a nonce far below the head', () => {
  const stops: [EvmNetworkId, number, number, number][] = [
    // Network, blocks, requests and compute units at most: the table of docs/evm-foundation.md.
    ['Ethereum', 600, 54, 1_254],
    ['BinanceSmartChain', 16_000, 193, 4_820],
    ['Polygon', 4_800, 100, 2_414],
    ['Arbitrum', 28_800, 300, 7_590],
    ['Optimism', 3_600, 86, 2_062],
    ['Base', 36_000, 361, 9_164],
    ['Ethereum', 7_200, 119, 2_908],
    ['BinanceSmartChain', 192_000, 1_617, 41_796],
    ['Polygon', 57_600, 534, 13_662],
    ['Arbitrum', 345_600, 2_850, 73_842],
    ['Optimism', 43_200, 419, 10_672],
    ['Base', 432_000, 3_541, 91_808],
  ];
  const versions = [{ id: '1', hash: `0x${'1'.repeat(64)}` as Hex, from: FROM, nonce: '4', callTo: FROM }];

  it.each(stops)(
    'on %s after %i blocks is proven within %i requests and %i units',
    async (id, blocks, requests, units) => {
      const { eth_call: call, eth_getTransactionCount: count, eth_getBlockByNumber: block } = EVM_METHOD_COSTS;
      const { eth_getBlockTransactionCountByHash: length } = EVM_METHOD_COSTS;
      const { hops, nonces, ...most } = worstCase(blocks);
      expect(most.requests).toBe(requests);
      expect(hops * call.units + nonces * count.units + block.units + length.units).toBe(units);
      const network = EVM_NETWORKS[id];
      const usedAt = TOP - blocks;
      const own = chain(usedAt);
      const proof = new EvmPaymentProof(network, own.near as never, undefined, own.far as unknown as EvmProvider);
      let attempts = 0;
      // A new head for each attempt, as it is after the minute of the budget.
      for (let head = headAt(TOP); ; head = headAt(head.height + 200)) {
        own.budget.left = PROOFS_PER_MINUTE;
        attempts += 1;
        const user = await proof
          .userOfNonce(head, head.height - network.confirmations + 1, versions[0], async () => versions)
          .catch((error) => {
            expect(error).toBeInstanceOf(EvmUnfinished);
            return null;
          });
        if (user !== null) {
          const at = { height: usedAt, hash: blockHash(usedAt), provenBelow: head.hash };
          expect(user).toEqual({ by: 'other', transaction: { hash: WINNER, block: at } });
          break;
        }
      }
      // Each further attempt has two hops from its head to what the one before knows.
      expect(own.requests()).toBeLessThanOrEqual(requests + 2 * attempts);
      expect(attempts).toBeLessThanOrEqual(Math.ceil((requests + 2 * attempts) / PROOFS_PER_MINUTE));
      // What is asked in the share of the follower does not grow with the stop.
      expect(own.headers.length).toBeLessThanOrEqual(attempts * (ANCESTRY_STEPS + 10));
    },
  );

  it('is proven with no more requests where the nonce passed without a transaction', async () => {
    const usedAt = TOP - 28_800;
    const own = chain(usedAt);
    const read = own.far.nonceUser;
    own.far.nonceUser = async (height) => ({ ...(await read(height)), user: null });
    const proof = new EvmPaymentProof(
      EVM_NETWORKS.Arbitrum,
      own.near as never,
      undefined,
      own.far as unknown as EvmProvider,
    );
    const user = await proof.userOfNonce(headAt(TOP), TOP - 30, versions[0], async () => versions);
    const block = { height: usedAt, hash: blockHash(usedAt), provenBelow: blockHash(TOP) };
    expect(user).toEqual({ by: 'passed', passed: { absent: [versions[0].hash], block } });
    expect(own.requests()).toBeLessThanOrEqual(worstCase(28_800).requests);
  });
});
