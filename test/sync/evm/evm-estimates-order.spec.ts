import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { ESTIMATES_AT_ONCE, ESTIMATE_AGAIN_MS, EvmEstimatesJob } from '../../../src/sync/evm/evm-estimates.job';
import type { EvmEstimating } from '../../../src/sync/evm/evm-payment-store';
import { EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import { SyncMetrics } from '../../../src/sync/metrics';
import { TestKey, recipientOf } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';

// Which payment is estimated when, with the store in memory. The statement that orders them and the estimates themselves
// run against Postgres and the simulator in evm-payments.db-spec.ts.

type Answer = () => Promise<{ gas: bigint }>;
const unanswered: Answer = async () => Promise.reject(new EvmProviderUnavailable('Base eth_estimateGas: no answer'));
const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => from + at);

/** The job of one network; each payment is named by a number, its amount, and waits since its turn. */
function estimates() {
  const waiting: EvmEstimating[] = [];
  const answers = new Map<number, Answer>();
  /** The payments the chain was asked about, in order. */
  const asked: number[] = [];
  const saved: number[] = [];
  const wakes: number[] = [];
  const log = new MemoryLogger();
  const time = { ms: 0 };
  const store = {
    // As the statement does it.
    estimating: async (_network: string, limit: number, held: string[], tried: string[]) =>
      waiting
        .filter(({ id }) => !held.includes(id))
        .map((payment) => ({ payment, turn: tried.indexOf(payment.id) }))
        .sort((one, other) => one.turn - other.turn)
        .slice(0, limit)
        .map(({ payment }) => payment),
    funds: async () => ({
      nativeAssetId: 'Base:ETH',
      balances: new Map([['Base:ETH', 10n ** 18n]]),
      unread: new Set<string>(),
      open: [] as never[],
      contracts: new Map([['Base:ETH', null]]),
    }),
    saveEstimate: async (_network: string, { id }: EvmEstimating) => {
      saved.push(Number(id));
      end(Number(id));
      return 'stored';
    },
  };
  const provider = {
    estimateGas: async ({ value }: { value: bigint }) => {
      asked.push(Number(value));
      return (answers.get(Number(value)) ?? (async () => ({ gas: 21_000n })))();
    },
    l1DataFee: async () => 0n,
  };
  const end = (id: number) => {
    waiting.splice(0, waiting.length, ...waiting.filter((payment) => payment.id !== String(id)));
  };
  const job = new EvmEstimatesJob({
    network: EVM_NETWORKS.Base,
    chainId: 1n,
    store: store as never,
    provider: provider as never,
    isConfirmed: () => true,
    wake: { in: (ms) => void wakes.push(ms) },
    metrics: new SyncMetrics(),
    log,
    now: () => time.ms,
  });
  return {
    job,
    answers,
    asked,
    saved,
    wakes,
    time,
    end,
    gaps: () => log.messages('warn').filter((message) => message === 'evm prepare event gap').length,
    add: (ids: number[], ageMs = 0, answer?: Answer) => {
      for (const id of ids) {
        waiting.push({
          id: String(id),
          from: new TestKey(1).address,
          nonce: '0',
          kind: 'payment',
          action: 'transfer',
          params: { assetId: 'Base:ETH', recipient: recipientOf('aaaaaa'), amount: String(id) },
          maxFee: '1',
          priorityFee: '1',
          replacedCall: null,
          replacedResult: null,
          ageMs,
        });
        if (answer !== undefined) {
          answers.set(id, answer);
        }
      }
    },
    /** One run and the end of all it started; what it asked about. */
    async round(): Promise<number[]> {
      const before = asked.length;
      await job.run();
      await job.flights.landed();
      return asked.slice(before);
    },
  };
}

describe('the order of the estimates', () => {
  const full = numbers(1, ESTIMATES_AT_ONCE);
  const next = ESTIMATES_AT_ONCE + 1;

  it('comes to a payment in its turn although as many before it as have a place get no answer', async () => {
    const own = estimates();
    own.add(full, 0, unanswered);
    own.add([next]);
    expect(await own.round()).toEqual(full);
    // The landing wakes the job at once, and those that were just asked about have to wait.
    expect(own.wakes).toContain(0);
    expect(await own.round()).toEqual([next]);
    expect(own.saved).toEqual([next]);
  });

  it('gives the place of the first one that ends to the next, while the others still hang', async () => {
    const own = estimates();
    const gates = new Map<number, () => void>();
    for (const id of full) {
      own.add([id], 0, async () => {
        await new Promise<void>((resolve) => gates.set(id, resolve));
        return unanswered();
      });
    }
    own.add([next]);
    await own.job.run();
    await pollUntil(() => gates.size === full.length);
    // No place, so this run asks for nothing and wants no moment of its own: a landing wakes it.
    await own.job.run();
    expect(own.asked).toEqual(full);
    expect(own.wakes).toEqual([]);
    gates.get(4)();
    await pollUntil(() => own.wakes.length === 1);
    expect(own.wakes).toEqual([0]);
    await own.job.run();
    await pollUntil(() => own.saved.length === 1);
    expect(own.saved).toEqual([next]);
    gates.forEach((open) => open());
    await own.job.flights.landed();
  });

  it('asks again after the pause, whoever was never asked about first, then the longest ago', async () => {
    const own = estimates();
    own.add([1, 2], 0, unanswered);
    await own.round();
    own.time.ms += ESTIMATE_AGAIN_MS / 2;
    own.add([3], 0, unanswered);
    expect(await own.round()).toEqual([3]);
    own.wakes.length = 0;
    expect(await own.round()).toEqual([]);
    expect(own.wakes).toEqual([ESTIMATE_AGAIN_MS / 2]);
    own.time.ms += ESTIMATE_AGAIN_MS / 2;
    expect(await own.round()).toEqual([1, 2]);
    own.time.ms += ESTIMATE_AGAIN_MS;
    own.add([4, 5]);
    expect(await own.round()).toEqual([4, 5, 3, 1, 2]);
  });

  it('forgets one that has ended, and is not woken for it', async () => {
    const own = estimates();
    own.add([1], 0, unanswered);
    await own.round();
    own.end(1);
    own.time.ms += ESTIMATE_AGAIN_MS;
    own.wakes.length = 0;
    expect(await own.round()).toEqual([]);
    expect(own.wakes).toEqual([]);
  });

  it('tells of a lost notification only for a payment it did not know', async () => {
    const own = estimates();
    await own.round();
    own.add([1], 60_000, unanswered);
    await own.round();
    expect(own.gaps()).toBe(1);
    own.time.ms += ESTIMATE_AGAIN_MS;
    expect(await own.round()).toEqual([1]);
    expect(own.gaps()).toBe(1);
  });

  it('fails the next run with a defect, which keeps neither the others nor the payment itself back', async () => {
    const own = estimates();
    own.add([1], 0, async () => Promise.reject(new Error('a defect')));
    own.add([2]);
    await own.round();
    expect(own.saved).toEqual([2]);
    await expect(own.job.run()).rejects.toThrow('a defect');
    own.answers.delete(1);
    own.time.ms += ESTIMATE_AGAIN_MS;
    await own.round();
    expect(own.saved).toEqual([2, 1]);
  });

  it('starts nothing after the stop, which waits for what is open', async () => {
    const own = estimates();
    let open: () => void = null;
    own.add([1], 0, async () => {
      await new Promise<void>((resolve) => (open = resolve));
      return { gas: 21_000n };
    });
    await own.job.run();
    await pollUntil(() => open !== null);
    const stopped = own.job.flights.stop().then(() => [...own.saved]);
    own.add([2]);
    await own.job.run();
    open();
    expect(await stopped).toEqual([1]);
    expect(own.asked).toEqual([1]);
  });
});
