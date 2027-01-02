import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { EvmAccountReader } from '../../../src/sync/evm/evm-account-reader';
import { EvmHeadMoved } from '../../../src/sync/evm/evm-account-run';
import { EvmBlocks, MAX_READ_BLOCKS } from '../../../src/sync/evm/evm-blocks';
import { EvmProvider, EvmProviderUnavailable, EvmReceipt } from '../../../src/sync/evm/evm-provider';

const NETWORK = EVM_NETWORKS.Arbitrum;
const hash = (chain: string, height: number): Hex => `0x${chain}${height.toString(16).padStart(63, '0')}`;
const HEAD = { height: 1_000, hash: hash('a', 1_000), parentHash: hash('a', 999), time: new Date(0) };
/** Older than the blocks that are read whole, and not final yet. */
const OPEN = HEAD.height - MAX_READ_BLOCKS - 50;
const FINAL = HEAD.height - NETWORK.confirmations;
const TX: Hex = `0x${'ee'.repeat(32)}`;
const FROM: Hex = `0x${'a1'.repeat(20)}`;

/**
 * A reader on the chain `a`, whose provider reaches two nodes: every block and receipt comes from the one that is on `b`,
 * the headers from the one `headers` names.
 */
function reader(headers: string) {
  const asked: number[] = [];
  const provider = {
    block: async (height: number) => ({ height, hash: hash('b', height), time: new Date(1) }),
    header: async (height: number) => {
      asked.push(height);
      return { hash: hash(headers, height), parentHash: hash(headers, height - 1) };
    },
    receipt: async (): Promise<Partial<EvmReceipt>> => ({ hash: TX, height: at, blockHash: hash('b', at), from: FROM }),
  } as unknown as EvmProvider;
  let at = OPEN;
  const store = { transactions: async () => [] as never[] };
  const blocks = new EvmBlocks({ blockTransactions: async () => null });
  const read = new EvmAccountReader({ network: NETWORK, provider, blocks, store: store as never }, HEAD);
  return {
    asked,
    timeOf: (height: number, chain: string) => read.timeOf({ height, blockHash: hash(chain, height) }),
    receiptAt: (height: number) => {
      at = height;
      return read.transactions(new Map([[TX, { height, time: new Date(1) }]]), { left: 5 });
    },
  };
}

describe('what the account data is read of, below the blocks that are read whole', () => {
  it('is no block of another chain while it is not final, though two answers agree on it', async () => {
    await expect(reader('a').timeOf(OPEN, 'b')).rejects.toThrow(EvmHeadMoved);
    await expect(reader('a').receiptAt(OPEN)).rejects.toThrow(EvmHeadMoved);
  });

  it('is nothing while the parents do not lead there', async () => {
    await expect(reader('b').timeOf(OPEN, 'b')).rejects.toThrow(EvmProviderUnavailable);
    await expect(reader('b').receiptAt(OPEN)).rejects.toThrow(EvmProviderUnavailable);
  });

  it('is asked for the headers once for all of a run, and not below the confirmed depth', async () => {
    const own = reader('a');
    await own.timeOf(OPEN, 'b').catch(() => undefined);
    const { length } = own.asked;
    expect(length).toBe(HEAD.height - OPEN - 1);
    await own.receiptAt(OPEN + 5).catch(() => undefined);
    expect(own.asked).toHaveLength(length);
    expect(await own.timeOf(FINAL, 'b')).toEqual(new Date(1));
    expect(own.asked).toHaveLength(length);
  });
});
