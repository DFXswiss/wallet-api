import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { EvmNonceReads, NONCES_AGAIN_MS, NONCES_AT_ONCE } from '../../../src/sync/evm/evm-nonce-reads';
import { EvmBlockUnknown, EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import { MemoryLogger } from '../support/fakes';

const addressOf = (at: number): Hex => `0x${at.toString(16).padStart(40, '0')}`;
const headAt = (height: number) => ({
  height,
  hash: `0x${height.toString(16).padStart(64, '0')}` as Hex,
  time: new Date(0),
});

/** Addresses with a payment that waits, each with the height its nonce was read at; `answer` is that of the provider. */
function reads(count: number, answer: (address: Hex, height: number) => Promise<number>) {
  const readAt = new Map<Hex, number>(Array.from({ length: count }, (_, at): [Hex, number] => [addressOf(at + 1), 0]));
  const asked: [Hex, number][] = [];
  const saved: [Hex, number, number][] = [];
  const wakes: number[] = [];
  const waited: number[] = [];
  const log = new MemoryLogger();
  const onBudgetStop = jest.fn();
  const own = new EvmNonceReads({
    network: EVM_NETWORKS.Base,
    store: {
      unreadNonces: async (_network: string, height: number, limit: number, without: readonly Hex[]) =>
        [...readAt]
          .filter(([address, at]) => at < height && !without.includes(address))
          .sort(([, one], [, other]) => one - other)
          .slice(0, limit)
          .map(([address]) => address),
      saveNonce: async (_network: string, head: { height: number }, address: Hex, nonce: number) => {
        readAt.set(address, head.height);
        saved.push([address, head.height, nonce]);
      },
    } as never,
    provider: {
      nonce: async (address, hash) => {
        const height = parseInt(hash, 16);
        asked.push([address, height]);
        return answer(address, height);
      },
    },
    log,
    wake: { in: (ms) => void wakes.push(ms) },
    onBudgetStop,
    wait: async (ms) => void waited.push(ms),
  });
  /** As the job does: every read that lands starts it again. */
  const run = async (height: number) => {
    let before = -1;
    while (asked.length !== before) {
      before = asked.length;
      await own.start(headAt(height));
      await own.flights.landed();
    }
  };
  return { own, run, asked, saved, wakes, waited, log, onBudgetStop };
}

describe('the nonces of the addresses with a payment that waits', () => {
  afterEach(() => jest.restoreAllMocks());

  it('are read at each head, once, however many there are', async () => {
    const count = NONCES_AT_ONCE * 2 + 1;
    const { run, asked, saved, wakes } = reads(count, async () => 3);
    for (const height of [7, 7, 8]) {
      await run(height);
    }
    expect(saved).toHaveLength(2 * count);
    expect(new Set(asked.map(([address, height]) => `${address} ${height}`)).size).toBe(asked.length);
    expect(saved.at(-1)).toEqual([expect.any(String), 8, 3]);
    // Each read wakes the job, which makes the payment due where the nonce is used.
    expect(wakes).toEqual(saved.map(() => 0));
  });

  it('hold nobody up: the others are read at this head and the next one while one is not answered', async () => {
    let open: (nonce: number) => void = () => undefined;
    const slow = addressOf(1);
    const { own, asked, saved } = reads(2, (address) =>
      address === slow ? new Promise((resolve) => (open = resolve)) : Promise.resolve(3),
    );
    for (const height of [7, 8]) {
      await own.start(headAt(height));
      await new Promise((resolve) => setImmediate(resolve));
      expect(saved.at(-1)).toEqual([addressOf(2), height, 3]);
    }
    expect(asked.filter(([address]) => address === slow)).toHaveLength(1);
    open(4);
    await own.flights.landed();
    expect(saved.at(-1)).toEqual([slow, 7, 4]);
  });

  it('are asked for again with the next head, and not before, when they were not answered', async () => {
    let fails = true;
    const { run, asked, saved, log, onBudgetStop } = reads(1, async () => {
      if (fails) {
        throw new EvmProviderUnavailable('no answer');
      }
      return 3;
    });
    await run(7);
    await run(7);
    expect(asked).toHaveLength(1);
    expect(log.messages('warn')).toEqual(['evm nonce of a payment not read']);
    expect(JSON.stringify(log.entries)).not.toContain(addressOf(1));
    expect(onBudgetStop).not.toHaveBeenCalled();
    fails = false;
    await run(8);
    expect(saved).toEqual([[addressOf(1), 8, 3]]);
  });

  it('wait a moment for a node that does not have the head yet', async () => {
    let refusals = 2;
    const { run, saved, waited, log } = reads(1, async () => {
      if (refusals-- > 0) {
        throw new EvmBlockUnknown('not yet');
      }
      return 3;
    });
    await run(7);
    expect(saved).toEqual([[addressOf(1), 7, 3]]);
    expect(waited).toEqual([100, 250]);
    expect(log.entries).toEqual([]);
  });

  it('go on after a second at the same head when the requests were used up', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    let left = 1;
    const { own, run, asked, saved, wakes, log, onBudgetStop } = reads(3, async () => {
      if (left-- <= 0) {
        throw new EvmBudgetUsedUp('used up');
      }
      return 3;
    });
    await run(7);
    expect(saved).toHaveLength(1);
    expect(onBudgetStop).toHaveBeenCalledTimes(1);
    const { length } = asked;
    wakes.length = 0;
    await own.start(headAt(7));
    expect(asked).toHaveLength(length);
    expect(wakes).toEqual([NONCES_AGAIN_MS]);
    now += NONCES_AGAIN_MS;
    left = 2;
    await run(7);
    expect(saved).toHaveLength(3);
    expect(log.entries).toEqual([]);
  });

  it('fail the job on a defect', async () => {
    const { own, run } = reads(1, async () => Promise.reject(new Error('a defect')));
    await run(7);
    expect(() => own.flights.rethrow()).toThrow('a defect');
  });
});
