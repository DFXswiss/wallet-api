import { CONTRACT_VIEWS } from '../../../simulators/evm/profiles';
import type { EvmSimulator } from '../../../simulators/evm/server';
import { CONTRACTS } from '../../../src/deuro-frankencoin/contracts';
import { spotPrice } from '../../../src/deuro-frankencoin/equity-math';
import {
  MULTICALL3,
  MulticallResult,
  decodeAggregate3Calls,
  encodeAggregate3Results,
  encodeWord,
  selectorOf,
} from '../../../src/evm/evm-abi';
import type { EvmBlock, EvmProvider } from '../../../src/sync/evm/evm-provider';
import type { ContractState } from '../../../src/sync/evm/deuro-frankencoin-store';
import { DeuroFrankencoinJob, READ_GAP_MS, readContractState } from '../../../src/sync/evm/deuro-frankencoin.job';
import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { startSimulator } from '../../evm/support/evm.fixtures';
import { MemoryLogger, RecordingDb } from '../support/fakes';

const ONE = 10n ** 18n;
const TIME = 1_798_647_743;
const BLOCK: EvmBlock = { height: 26_744_502, hash: `0x${'ab'.repeat(32)}`, time: new Date(TIME * 1000) };
/** A value, a call that failed, or one that succeeded without data. */
type Answer = bigint | 'fails' | 'empty';

// The state of Ethereum mainnet, equity and price as in test/deuro-frankencoin/exchange-quote.spec.ts, in the order the
// job asks for it; the last two are the simulated `applyChange()` of V2 and V3.
const ANSWERS: readonly Answer[] = [
  3749470758246899516121859n,
  8495386643587633223381n,
  1324061251906770474102n,
  82144488975368048719314n,
  ...[100_000n, 0n, 1_786_415_591n, 5_617_419_600_000n],
  ...[70_000n, 70_000n, 1_700_000_000n, 2_069_651_160_000n],
  'fails',
  'fails',
];
const at = (index: number, answer: Answer) => ANSWERS.map((value, i) => (i === index ? answer : value));

/** No account asked for a reload. */
const NO_RELOAD = { pendingReload: async (): Promise<string | null> => null, completeReloads: jest.fn() };

/** A provider whose calls answer these values. */
function answering(answers: readonly Answer[]) {
  const results = answers.map((answer): MulticallResult =>
    typeof answer === 'bigint'
      ? { success: true, data: encodeWord(answer) }
      : { success: answer === 'empty', data: '0x' },
  );
  return { read: jest.fn(async () => ({ result: encodeAggregate3Results(results), block: BLOCK })) };
}

describe('the contract state of dEUROFrankencoin', () => {
  it('is read with one call, the simulated changes of the rate after everything else', async () => {
    const provider = answering(ANSWERS);
    const deuroEquity = 82144488975368048719314n;
    expect(await readContractState(provider)).toEqual({
      block: BLOCK,
      frankencoin: {
        equity: 3749470758246899516121859n,
        totalSupply: 8495386643587633223381n,
        price: 1324061251906770474102n,
      },
      savings: [
        {
          version: 'v2',
          currentRatePpm: 100_000n,
          nextRatePpm: 0n,
          nextChange: 1_786_415_591n,
          applyChangeFails: true,
          currentTicks: 5_617_419_600_000n,
          deuroEquity,
        },
        {
          version: 'v3',
          currentRatePpm: 70_000n,
          nextRatePpm: 70_000n,
          nextChange: 1_700_000_000n,
          applyChangeFails: false,
          currentTicks: 2_069_651_160_000n,
          deuroEquity,
        },
      ],
    });
    expect(provider.read).toHaveBeenCalledTimes(1);
    const [contract, data] = provider.read.mock.calls[0] as unknown as Parameters<EvmProvider['read']>;
    expect(contract).toBe(MULTICALL3);
    const applyChange = selectorOf('applyChange()');
    expect(decodeAggregate3Calls(data).slice(-2)).toEqual([
      { target: CONTRACTS.savingsV2.address.toLowerCase(), data: applyChange },
      { target: CONTRACTS.savingsV3.address.toLowerCase(), data: applyChange },
    ]);
  });

  it.each<[string, bigint, bigint, bigint | 'fails', boolean]>([
    ['a change that is due and refused', 0n, BigInt(TIME), 'fails', true],
    ['a change that is due and possible', 0n, BigInt(TIME), 0n, false],
    ['a change that is not due yet', 0n, BigInt(TIME) + 1n, 'fails', false],
    ['no change', 70_000n, BigInt(TIME), 'fails', false],
  ])('marks %s', async (_case, next, from, applied, applyChangeFails) => {
    const answers = [...ANSWERS];
    answers.splice(9, 2, next, from);
    // An answer of `applyChange` has no value; what it holds is not read.
    answers[13] = applied;
    const { savings } = await readContractState(answering(answers));
    expect(savings[1]).toMatchObject({ version: 'v3', nextRatePpm: next, applyChangeFails });
  });

  it.each<[string, readonly Answer[], string]>([
    ['a view that failed', at(1, 'fails'), 'totalSupply() of fps failed'],
    ['a view of a savings contract that failed', at(11, 'fails'), 'currentTicks() of savingsV3 failed'],
    ['a value out of its range', at(8, 1n << 24n), 'Out of range for uint24'],
    ['a price that does not follow from the reserve', at(2, 1n), 'price() of fps does not follow'],
    ['a view answered with empty data, as an address without code does', at(1, 'empty'), 'Unexpected length'],
    ['fewer answers than calls', ANSWERS.slice(1), 'incomplete'],
  ])('is an error with %s, and nothing is stored', async (_case, answers, message) => {
    const [save, completeReloads] = [jest.fn(), jest.fn()];
    const job = new DeuroFrankencoinJob({
      provider: answering(answers),
      store: { save, pendingReload: async () => 'asked', completeReloads },
      confirmChain: async () => undefined,
      log: new MemoryLogger(),
    });
    await expect(job.run()).rejects.toThrow(message);
    expect(save).not.toHaveBeenCalled();
    expect(completeReloads).not.toHaveBeenCalled();
  });
});

describe('the runs of the job of dEUROFrankencoin', () => {
  let stored: ContractState['block'];
  let now: number;
  let log: MemoryLogger;
  let job: DeuroFrankencoinJob;
  let pending: string | null;
  let completed: string[];
  /** What happens while a run is about to store its state. */
  let duringSave: () => void;

  beforeEach(() => {
    stored = { height: 100, time: BLOCK.time };
    now = BLOCK.time.getTime();
    log = new MemoryLogger();
    pending = null;
    completed = [];
    duringSave = () => undefined;
    // Every run comes long after the last read, so none waits for its turn.
    let clock = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => (clock += READ_GAP_MS));
    job = new DeuroFrankencoinJob({
      provider: answering(ANSWERS),
      store: {
        save: async () => {
          duringSave();
          return stored;
        },
        pendingReload: async () => pending,
        completeReloads: async (upTo) => void completed.push(upTo),
      },
      confirmChain: async () => undefined,
      log,
      now: () => now,
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('fail once the stored state is older than 60 seconds, whatever block the provider answers', async () => {
    now += 60_000;
    expect(await job.run()).toEqual({ lagSeconds: 60 });
    now += 1;
    await expect(job.run()).rejects.toThrow('Ethereum: the stored contract state is stale');
    stored = { height: 101, time: new Date(now) };
    expect(await job.run()).toEqual({ lagSeconds: 0 });
  });

  it('report a newer block that no stored head announced, as a missed event', async () => {
    // The first run of a process has nothing to compare with.
    await job.run();
    job.headStored();
    stored = { ...stored, height: 101 };
    await job.run();
    // The interval of the job, with the same block and then with a newer one.
    await job.run();
    expect(log.entries).toEqual([]);
    stored = { ...stored, height: 103 };
    await job.run();
    const fields = { job: 'evm.Ethereum.deuro-frankencoin', from: 101, height: 103 };
    expect(log.entries).toEqual([{ level: 'warn', message: 'evm head event missed', fields }]);
    job.headStored();
    stored = { ...stored, height: 104 };
    await job.run();
    expect(log.entries).toHaveLength(1);
  });

  it('count a head that is stored during a run for the next one', async () => {
    await job.run();
    job.headStored();
    const run = job.run();
    job.headStored();
    await run;
    stored = { ...stored, height: 101 };
    await job.run();
    expect(log.entries).toEqual([]);
  });

  it('miss no head that is stored while a run of the interval is in flight', async () => {
    await job.run();
    // The run of the interval began before the head and finds its block.
    duringSave = () => {
      job.headStored();
      stored = { ...stored, height: 101 };
    };
    await job.run();
    expect(log.entries).toEqual([]);
    // The head started a run of its own, which finds the same block; then a newer one comes without a head.
    duringSave = () => undefined;
    await job.run();
    expect(log.entries).toEqual([]);
    stored = { ...stored, height: 102 };
    await job.run();
    expect(log.messages('warn')).toEqual(['evm head event missed']);
  });

  it('miss no head when a reload finds the block before the head job does', async () => {
    await job.run();
    job.reloadRequested();
    stored = { ...stored, height: 101 };
    await job.run();
    expect(log.entries).toEqual([]);
  });

  it('end the reloads that were asked for before they began, whatever started them', async () => {
    await job.run();
    expect(completed).toEqual([]);
    pending = '2026-12-31 00:00:00.000001+00';
    // One that comes while the run is in flight waits for the next run.
    duringSave = () => (pending = '2026-12-31 00:00:05.000001+00');
    await job.run();
    expect(completed).toEqual(['2026-12-31 00:00:00.000001+00']);
    await job.run();
    expect(completed).toEqual(['2026-12-31 00:00:00.000001+00', '2026-12-31 00:00:05.000001+00']);
  });

  it('leave a reload pending while the node answers an older block than the stored one', async () => {
    pending = '2026-12-31 00:00:00+00';
    stored = { ...stored, height: BLOCK.height + 1 };
    expect(await job.run()).toEqual({ lagSeconds: 0 });
    expect(completed).toEqual([]);
    // The block that is stored already is a comparison with the chain of now.
    stored = { ...stored, height: BLOCK.height };
    await job.run();
    expect(completed).toEqual([pending]);
  });

  it('leave a reload pending while the state is stale', async () => {
    pending = '2026-12-31 00:00:00+00';
    now += 60_001;
    await expect(job.run()).rejects.toThrow('stale');
    expect(completed).toEqual([]);
    stored = { height: 101, time: new Date(now) };
    await job.run();
    expect(completed).toEqual([pending]);
  });
});

describe('the reads of the chain that events start', () => {
  /** When each read of the chain began and how long each takes, in milliseconds since the start of the service. */
  let begun: number[];
  let duration: number;
  /** The newest reload that is pending, named by the time it was asked for, and what each run ended. */
  let pending: string | null;
  let completed: string[];
  let confirmChain: () => Promise<void>;
  let job: DeuroFrankencoinJob;
  let runner: JobRunner;
  let startedAt: number;

  const elapsed = () => Math.round(performance.now() - startedAt);
  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  // What the module does with a notification and with a stored head.
  const startIf = (isNeeded: boolean) => (isNeeded ? runner.trigger(job.name) : undefined);
  const reload = () => {
    pending = String(elapsed());
    startIf(job.reloadRequested());
  };
  const head = () => startIf(job.headStored());

  beforeEach(() => {
    jest.useFakeTimers();
    startedAt = performance.now();
    begun = [];
    duration = 100;
    pending = null;
    completed = [];
    confirmChain = async () => undefined;
    job = new DeuroFrankencoinJob({
      provider: {
        read: async () => {
          begun.push(elapsed());
          await new Promise((resolve) => setTimeout(resolve, duration));
          return answering(ANSWERS).read();
        },
      },
      store: {
        save: async (state) => state.block,
        pendingReload: async () => pending,
        completeReloads: async (upTo) => {
          completed.push(upTo);
          pending = pending === upTo ? null : pending;
        },
      },
      confirmChain: () => confirmChain(),
      log: new MemoryLogger(),
      now: () => BLOCK.time.getTime(),
    });
    const state = new JobStateStore(new RecordingDb());
    runner = new JobRunner([job], state, new SyncMetrics(), new MemoryLogger(), 60_000);
    // The run of the start reads at 0.
    runner.start();
  });

  afterEach(() => jest.useRealTimers());

  it('begin at once when none runs and none began within the last second', async () => {
    await pass(5_000);
    reload();
    await pass(0);
    expect(begun).toEqual([0, 5_000]);
    await pass(duration);
    expect(completed).toEqual(['5000']);
  });

  it('begin with the end of the run that could not know the reload, whatever time it took', async () => {
    duration = 3_000;
    await pass(500);
    reload();
    await pass(2_499);
    expect(begun).toEqual([0]);
    // The run ends at 3,000 and starts the next one; the fake clock counts a timer of 0 set by another timer as 1.
    await pass(2);
    expect(begun).toEqual([0, 3_001]);
    // The first run ended no reload: it had read them before this one was asked for.
    expect(completed).toEqual([]);
    await pass(duration);
    expect(completed).toEqual(['500']);
  });

  it('begin no less than a second after the last one began, and take the reloads of that wait along', async () => {
    duration = 900;
    await pass(100);
    reload();
    // The run ends at 900; the next one waits for its turn.
    await pass(850);
    reload();
    await pass(49);
    expect(begun).toEqual([0]);
    await pass(1);
    expect(begun).toEqual([0, 1_000]);
    // The read has begun, so this reload needs one of its own: a second after it, not after the end of the run.
    reload();
    await pass(900);
    expect(completed).toEqual(['950']);
    await pass(99);
    expect(begun).toEqual([0, 1_000]);
    await pass(1);
    expect(begun).toEqual([0, 1_000, 2_000]);
    await pass(900);
    expect(completed).toEqual(['950', '1000']);
    // Nothing waits any more: no further read before the interval of the job.
    await pass(30_000);
    expect(begun).toHaveLength(3);
  });

  it('come once a second however many reloads are asked for', async () => {
    duration = 10;
    for (let count = 0; count < 100; count += 1) {
      await pass(50);
      reload();
    }
    await pass(2_000);
    expect(begun).toEqual([0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000]);
  });

  it('do not wait for a stored head, which takes the waiting reload along', async () => {
    await pass(200);
    reload();
    await pass(100);
    expect(begun).toEqual([0]);
    head();
    await pass(0);
    expect(begun).toEqual([0, 300]);
    await pass(duration);
    expect(completed).toEqual(['200']);
    await pass(30_000);
    expect(begun).toHaveLength(2);
  });

  it('count from the first request to the provider, also while the chain id is not confirmed', async () => {
    const asked: number[] = [];
    await pass(200);
    confirmChain = async () => {
      asked.push(elapsed());
      throw new Error('no answer');
    };
    reload();
    await pass(800);
    reload();
    await pass(999);
    expect(asked).toEqual([1_000]);
    await pass(1);
    expect(asked).toEqual([1_000, 2_000]);
    expect(begun).toEqual([0]);
  });

  it('end with the service', async () => {
    await pass(200);
    reload();
    await pass(0);
    await Promise.all([runner.stop(), pass(2_000)]);
    expect(begun).toEqual([0, 1_000]);
    reload();
    await pass(60_000);
    expect(begun).toHaveLength(2);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('the job of dEUROFrankencoin against the simulator', () => {
  let simulator: EvmSimulator;
  let provider: EvmProvider;

  beforeEach(async () => {
    const started = await startSimulator();
    simulator = started.simulator;
    provider = started.provider('Ethereum');
  });

  afterEach(() => simulator.close());

  it('stores the state of the newest block and tells how old it is', async () => {
    const saved: ContractState[] = [];
    const block = await provider.block('latest');
    const job = new DeuroFrankencoinJob({
      provider,
      store: {
        ...NO_RELOAD,
        save: async (state) => {
          saved.push(state);
          return state.block;
        },
      },
      confirmChain: async () => undefined,
      log: new MemoryLogger(),
      now: () => block.time.getTime() + 7_000,
    });
    expect([job.name, job.intervalMs]).toEqual(['evm.Ethereum.deuro-frankencoin', 60_000]);
    expect(await job.run()).toEqual({ lagSeconds: 7 });
    expect(saved).toMatchObject([
      {
        block,
        frankencoin: { equity: 4_500_000n * ONE, totalSupply: 10_000n * ONE, price: 1_350n * ONE },
        savings: [
          { version: 'v2', currentRatePpm: 100_000n, nextRatePpm: 0n, applyChangeFails: true },
          { version: 'v3', currentRatePpm: 70_000n, nextRatePpm: 70_000n, applyChangeFails: false },
        ],
      },
    ]);
    expect(saved[0].frankencoin.price).toBe(spotPrice(saved[0].frankencoin));

    simulator.chain('Ethereum').mine();
    job.headStored();
    await job.run();
    expect(saved[1].block.height).toBe(block.height + 1);
    // The ticks of a block of 12 seconds.
    expect(saved[1].savings[1].currentTicks - saved[0].savings[1].currentTicks).toBe(12n * 70_000n);
  });

  it('asks nothing before the chain id is confirmed', async () => {
    const save = jest.fn();
    const job = new DeuroFrankencoinJob({
      provider,
      store: { ...NO_RELOAD, save },
      confirmChain: () => Promise.reject(new Error('another chain')),
      log: new MemoryLogger(),
    });
    await expect(job.run()).rejects.toThrow('another chain');
    expect(simulator.requests).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('has the contracts of the feature in the simulator, which may not import them', () => {
    // The job reads nothing of WFPS, so the simulator has no such contract.
    const read = Object.entries(CONTRACTS).filter(([name]) => name !== 'wfps');
    expect(Object.keys(CONTRACT_VIEWS).sort()).toEqual(read.map(([, { address }]) => address.toLowerCase()).sort());
  });

  it('answers them on Ethereum only', async () => {
    const started = await startSimulator();
    try {
      await expect(readContractState(started.provider('Base'))).rejects.toThrow();
    } finally {
      await started.simulator.close();
    }
  });
});
