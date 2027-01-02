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
import { EvmBlock, EvmBlockUnknown, EvmProvider } from '../../../src/sync/evm/evm-provider';
import type { ContractState, StoredBlock } from '../../../src/sync/evm/deuro-frankencoin-store';
import {
  ANNOUNCED_MAX,
  DeuroFrankencoinJob,
  READ_GAP_MS,
  readContractState,
} from '../../../src/sync/evm/deuro-frankencoin.job';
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
const NO_RELOAD = {
  head: async (): Promise<EvmBlock> => BLOCK,
  pendingReloads: async (): Promise<string[]> => [],
  completeReloads: jest.fn(),
};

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
    expect(await readContractState(provider, BLOCK)).toEqual({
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
    const [contract, data, at] = provider.read.mock.calls[0] as unknown as Parameters<EvmProvider['read']>;
    expect([contract, at]).toEqual([MULTICALL3, BLOCK]);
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
    const { savings } = await readContractState(answering(answers), BLOCK);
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
      store: { ...NO_RELOAD, save, pendingReloads: async () => ['1'], completeReloads },
      confirmChain: async () => undefined,
      log: new MemoryLogger(),
    });
    await expect(job.run()).rejects.toThrow(message);
    expect(save).not.toHaveBeenCalled();
    expect(completeReloads).not.toHaveBeenCalled();
  });

  describe('is read at the hash of the stored head', () => {
    const OTHER: EvmBlock = { ...BLOCK, hash: `0x${'cd'.repeat(32)}` };
    let heads: (EvmBlock | null)[];
    let asked: unknown[];
    let waited: number[];
    let saved: ContractState[];
    /** Runs the job with a provider whose node does not have the block for so many calls. */
    const run = (behind: number) => {
      const provider = answering(ANSWERS);
      const read: EvmProvider['read'] = async (_contract, _data, at) => {
        asked.push(at);
        if (asked.length <= behind) {
          throw new EvmBlockUnknown('no such block');
        }
        return provider.read();
      };
      return new DeuroFrankencoinJob({
        provider: { read },
        store: {
          ...NO_RELOAD,
          // Each look finds the next one, and the last one stays.
          head: async () => (heads.length > 1 ? heads.shift() : heads[0]),
          save: async (state) => {
            saved.push(state);
            return state.block;
          },
        },
        confirmChain: async () => undefined,
        log: new MemoryLogger(),
        now: () => TIME * 1000,
        wait: async (ms) => void waited.push(ms),
      }).run();
    };

    beforeEach(() => {
      [heads, asked, waited, saved] = [[BLOCK], [], [], []];
    });

    it('and not at all before one is stored', async () => {
      heads = [null];
      expect(await run(0)).toEqual({});
      expect([asked, saved]).toEqual([[], []]);
    });

    it('again after a moment from a node without it, and then at the head a reorg stored meanwhile', async () => {
      heads = [BLOCK, BLOCK, OTHER];
      expect(await run(2)).toEqual({ lagSeconds: 0 });
      expect([asked, waited]).toEqual([
        [BLOCK, BLOCK, OTHER],
        [100, 250],
      ]);
      expect(saved).toMatchObject([{ block: OTHER }]);
    });

    it('and is an error when no node has it in the end', async () => {
      await expect(run(Infinity)).rejects.toThrow('no such block');
      expect([asked.length, waited, saved]).toEqual([4, [100, 250, 500], []]);
    });
  });
});

describe('the runs of the job of dEUROFrankencoin', () => {
  let stored: StoredBlock;
  let now: number;
  let log: MemoryLogger;
  let job: DeuroFrankencoinJob;
  /** The pending reload of each account, named by its last request, and what each run ended. */
  let pending: Record<string, string>;
  let completed: string[][];
  /** What happens while a run is about to store its state. */
  let duringSave: () => void;
  const missed = (reloads: number) => ({
    level: 'warn',
    message: 'evm reload event missed',
    fields: { job: 'evm.Ethereum.deuro-frankencoin', reloads },
  });
  /** An account asks, and the notification arrives. */
  const ask = (account: string, key: string) => {
    pending[account] = key;
    job.reloadRequested(key);
  };

  beforeEach(() => {
    stored = { height: 100, time: BLOCK.time };
    now = BLOCK.time.getTime();
    log = new MemoryLogger();
    pending = {};
    completed = [];
    duringSave = () => undefined;
    // Every run comes long after the last read, so none waits for its turn.
    let clock = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => (clock += READ_GAP_MS));
    job = new DeuroFrankencoinJob({
      provider: answering(ANSWERS),
      store: {
        head: async () => BLOCK,
        save: async () => {
          duringSave();
          return stored;
        },
        pendingReloads: async () => Object.values(pending),
        completeReloads: async (keys) => {
          completed.push([...keys]);
          const ended = Object.values(pending).filter((key) => keys.includes(key));
          pending = Object.fromEntries(Object.entries(pending).filter(([, key]) => !keys.includes(key)));
          return ended;
        },
      },
      confirmChain: async () => undefined,
      log,
      now: () => now,
    });
    // The listener is connected before every request of these tests.
    job.listening('0');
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

  it('store nothing and end no reload when a reorg came during the read, until the run of its head', async () => {
    const { height, time } = stored;
    ask('1', '1');
    stored = null;
    expect(await job.run()).toEqual({});
    expect(completed).toEqual([]);
    stored = { height, time };
    job.headStored(height);
    expect(await job.run()).toEqual({ lagSeconds: 0 });
    expect(completed).toEqual([['1']]);
    expect(log.entries).toEqual([]);
  });

  it('report a newer block that no stored head announced, as a missed event', async () => {
    // The first run of a process has nothing to compare with.
    await job.run();
    job.headStored(101);
    stored = { ...stored, height: 101 };
    await job.run();
    // The interval of the job, with the same block and then with a newer one.
    await job.run();
    expect(log.entries).toEqual([]);
    stored = { ...stored, height: 103 };
    await job.run();
    const fields = { job: 'evm.Ethereum.deuro-frankencoin', from: 101, height: 103 };
    expect(log.entries).toEqual([{ level: 'warn', message: 'evm head event missed', fields }]);
    job.headStored(104);
    stored = { ...stored, height: 104 };
    await job.run();
    expect(log.entries).toHaveLength(1);
  });

  it('tell of every stored state, and of none that could not be stored', async () => {
    const onStored = jest.fn();
    const save = jest.fn(async () => stored);
    const provider = answering(ANSWERS);
    const run = new DeuroFrankencoinJob({
      provider,
      store: { save, pendingReloads: async () => [], completeReloads: async () => undefined },
      confirmChain: async () => undefined,
      onStored,
      log,
      now: () => now,
    });
    await run.run();
    // With the state of FPS it stored, which tells this state from another of the same block time.
    const [[time, state]] = onStored.mock.calls;
    expect(time).toBe(stored.time);
    expect(state).toEqual({ price: expect.any(BigInt), equity: expect.any(BigInt), totalSupply: expect.any(BigInt) });
    save.mockRejectedValueOnce(new Error('database down'));
    await expect(run.run()).rejects.toThrow('database down');
    expect(onStored).toHaveBeenCalledTimes(1);
    // The stored state is that of a later block, which this run did not read: it tells of the time alone.
    save.mockResolvedValueOnce({ height: BLOCK.height + 1, time: stored.time });
    await run.run();
    expect(onStored.mock.calls[1]).toEqual([stored.time, undefined]);
  });

  it('count a head that is stored during a run for the next one', async () => {
    await job.run();
    job.headStored(101);
    stored = { ...stored, height: 101 };
    const run = job.run();
    job.headStored(102);
    await run;
    stored = { ...stored, height: 102 };
    await job.run();
    expect(log.entries).toEqual([]);
  });

  it.each([100, 99])('take no stored head of block %i for news of a block after 100', async (height) => {
    await job.run();
    // The provider answers a block again that is stored already, or an older one after a reorg; the news of 101 are lost.
    job.headStored(height);
    await job.run();
    expect(log.entries).toEqual([]);
    stored = { ...stored, height: 101 };
    await job.run();
    const fields = { job: 'evm.Ethereum.deuro-frankencoin', from: 100, height: 101 };
    expect(log.entries).toEqual([{ level: 'warn', message: 'evm head event missed', fields }]);
  });

  it('miss no head that is stored while a run of the interval is in flight', async () => {
    await job.run();
    // The run of the interval began before the head and finds its block.
    duringSave = () => {
      job.headStored(101);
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
    ask('a', '1');
    stored = { ...stored, height: 101 };
    await job.run();
    job.headStored(101);
    await job.run();
    expect(log.entries).toEqual([]);
  });

  it('report a head that never came although a reload found its block', async () => {
    await job.run();
    ask('a', '1');
    stored = { ...stored, height: 101 };
    await job.run();
    expect(log.entries).toEqual([]);
    // The interval of the job, with the block the reload found.
    await job.run();
    const fields = { job: 'evm.Ethereum.deuro-frankencoin', from: 100, height: 101 };
    expect(log.entries).toEqual([{ level: 'warn', message: 'evm head event missed', fields }]);
  });

  it('end the reloads they found at their start and no later one, also of the same account', async () => {
    await job.run();
    expect(completed).toEqual([]);
    ask('a', '1');
    ask('b', '2');
    // One account asks again and another for the first time while the run is in flight: both wait for the next run.
    duringSave = () => {
      ask('a', '3');
      ask('c', '4');
    };
    await job.run();
    expect(completed).toEqual([['1', '2']]);
    expect(pending).toEqual({ a: '3', c: '4' });
    duringSave = () => undefined;
    await job.run();
    expect(completed).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
    expect(pending).toEqual({});
    expect(log.entries).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ['its interval', () => undefined],
    ['a stored head', () => job.headStored(101)],
    ['the reload of another account', () => ask('b', '2')],
  ])('end a reload that no notification named, started by %s, and report it as missed', async (_case, start) => {
    await job.run();
    pending.a = '1';
    start();
    await job.run();
    expect(pending).toEqual({});
    expect(log.entries).toEqual([missed(1)]);
    // Once, and not again for the next one, whose notification arrives.
    ask('a', '3');
    await job.run();
    await job.run();
    expect(pending).toEqual({});
    expect(log.entries).toHaveLength(1);
  });

  it('report a missed reload with the run that ends it, also after failed ones', async () => {
    await job.run();
    Object.assign(pending, { a: '1', b: '2' });
    ask('c', '3');
    now += 60_001;
    await expect(job.run()).rejects.toThrow('stale');
    expect([completed, log.entries]).toEqual([[], []]);
    stored = { ...stored, time: new Date(now) };
    await job.run();
    expect(completed).toEqual([['1', '2', '3']]);
    expect(log.entries).toEqual([missed(2)]);
  });

  it('miss no reload whose notification arrives while a run that found it is in flight, or with a head', async () => {
    await job.run();
    pending.a = '1';
    duringSave = () => job.reloadRequested('1');
    await job.run();
    expect(completed).toEqual([['1']]);
    // The run the notification asked for finds nothing left.
    duringSave = () => undefined;
    await job.run();
    job.headStored(101);
    ask('a', '2');
    await job.run();
    expect(completed).toEqual([['1'], ['2']]);
    expect(log.entries).toEqual([]);
  });

  it('miss no reload that was asked for before the start of the service or of a connection of the listener', async () => {
    const connect = (at: string) => {
      job.listening(at);
      job.reloadRequested(undefined);
    };
    // Nobody listened yet.
    job['judgedAfter'] = Infinity;
    pending.a = '1';
    await job.run();
    pending.a = '20';
    connect('20');
    await job.run();
    // The listener connects while a run is in flight that found the request.
    pending.a = '25';
    duringSave = () => connect('30');
    await job.run();
    expect(completed).toEqual([['1'], ['20'], ['25']]);
    expect(log.entries).toEqual([]);
    // Such a run judges what was asked for after the connection, and so does every later one.
    Object.assign(pending, { a: '35', b: '41' });
    duringSave = () => connect('40');
    await job.run();
    expect(log.entries).toEqual([missed(1)]);
    duringSave = () => undefined;
    pending.a = '42';
    await job.run();
    expect(log.entries).toEqual([missed(1), missed(1)]);
  });

  it('judge a reload that replaced another one while the run was in flight, and not the replaced one', async () => {
    await job.run();
    // No notification named the first request; that of the next one arrives.
    pending.a = '1';
    duringSave = () => ask('a', '2');
    await job.run();
    expect([completed, pending]).toEqual([[['1']], { a: '2' }]);
    duringSave = () => undefined;
    await job.run();
    expect(pending).toEqual({});
    expect(log.entries).toEqual([]);
    // Neither is named: one reload is missed, not two.
    pending.a = '3';
    duringSave = () => (pending.a = '4');
    await job.run();
    expect(log.entries).toEqual([]);
    duringSave = () => undefined;
    await job.run();
    expect(log.entries).toEqual([missed(1)]);
  });

  it('miss the silent one of two reloads asked for at once, also when the announced one is replaced', async () => {
    await job.run();
    // No two requests share a name (deuro-frankencoin-store.db-spec.ts), so no notification vouches for another one.
    ask('a', '1');
    pending.b = '2';
    duringSave = () => ask('a', '3');
    await job.run();
    expect(pending).toEqual({ a: '3' });
    expect(log.entries).toEqual([missed(1)]);
    // The same when it is replaced before a run looks for the requests.
    duringSave = () => undefined;
    ask('a', '4');
    pending.b = '5';
    ask('a', '6');
    await job.run();
    expect(pending).toEqual({});
    expect(log.entries).toEqual([missed(1), missed(1)]);
  });

  it('tell two reloads of the same time apart, also when one of them has the time another one had before', async () => {
    await job.run();
    ask('a', 'a1:5');
    // The run has found the request of a. It asks again, which frees its time, and b asks at that one; nobody hears of b.
    duringSave = () => {
      ask('a', 'a2:6');
      pending.b = 'b1:5';
    };
    await job.run();
    expect([completed, pending]).toEqual([[['a1:5']], { a: 'a2:6', b: 'b1:5' }]);
    expect(log.entries).toEqual([]);
    duringSave = () => undefined;
    await job.run();
    expect(pending).toEqual({});
    expect(log.entries).toEqual([missed(1)]);
    // Whether a request is judged follows from its time.
    job.listening('7');
    Object.assign(pending, { a: 'a3:7', b: 'b2:8' });
    await job.run();
    expect(log.entries).toEqual([missed(1), missed(1)]);
  });

  it('store the state also while the pending reloads cannot be read, and end them once they can', async () => {
    const { store } = job['deps'];
    const { pendingReloads } = store;
    const save = jest.spyOn(store, 'save');
    store.pendingReloads = () => Promise.reject(new Error('column "request_id" does not exist'));
    ask('a', '1');
    for (const height of [101, 102]) {
      job.headStored(height);
      stored = { ...stored, height };
      await expect(job.run()).rejects.toThrow('"request_id"');
    }
    expect([save.mock.calls.length, completed]).toEqual([2, []]);
    store.pendingReloads = pendingReloads;
    await job.run();
    expect([completed, pending, log.entries]).toEqual([[['1']], {}, []]);
  });

  it('serve the reloads of a database without their IDs, and go on when the migration gives them one', async () => {
    await job.run();
    const askBefore = (account: string, time: string) => {
      pending[account] = time;
      expect(job.reloadRequestedAt(time)).toBe(true);
    };
    askBefore('a', '1');
    await job.run();
    expect([completed, pending]).toEqual([[['1']], {}]);
    askBefore('b', '3');
    askBefore('a', '2');
    // The migration commits while the run is in flight that found both by their times.
    duringSave = () => (pending = { a: 'a1:2', b: 'b1:3' });
    await job.run();
    expect(pending).toEqual({ a: 'a1:2', b: 'b1:3' });
    duringSave = () => undefined;
    await job.run();
    expect(completed).toEqual([['1'], ['2', '3'], ['a1:2', 'b1:3']].map((keys) => expect.arrayContaining(keys)));
    expect([pending, log.entries]).toEqual([{}, []]);
    // From now on a request names itself, and its time alone neither starts a run nor hides the loss of another one.
    pending.b = 'b2:4';
    ask('a', 'a2:5');
    expect(job.reloadRequestedAt('5')).toBe(false);
    await job.run();
    expect(pending).toEqual({});
    expect(log.entries).toEqual([missed(1)]);
  });

  it('report a reload that no notification told of also while the database gives none an ID', async () => {
    await job.run();
    job.reloadRequestedAt('1');
    pending.a = '2';
    await job.run();
    expect(log.entries).toEqual([missed(1)]);
  });

  it.each([
    ['before the migration of their IDs', false],
    ['across it', true],
  ])('report the lost one of two reloads also when the later one is heard, %s', async (_case, isMigrated) => {
    await job.run();
    // The notification of a is lost, that of b arrives.
    Object.assign(pending, { a: '1', b: '2' });
    job.reloadRequestedAt('2');
    if (isMigrated) {
      // The migration commits while the run is in flight that found both by their times, so it ends none.
      duringSave = () => (pending = { a: 'a1:1', b: 'b1:2' });
      await job.run();
      expect([Object.keys(pending), log.entries]).toEqual([['a', 'b'], []]);
      duringSave = () => undefined;
    }
    await job.run();
    expect([pending, log.entries]).toEqual([{}, [missed(1)]]);
    expect(job['announced'].size).toBe(0);
  });

  it('let the time of a reload tell of no other one once its ID is heard too', async () => {
    await job.run();
    // After the migration a request sends both, here the time first.
    pending.a = 'a1:5';
    job.reloadRequestedAt('5');
    job.reloadRequested('a1:5');
    // It asks again, which frees its time, and b gets that one; nobody hears of b.
    ask('a', 'a2:6');
    pending.b = 'b1:5';
    await job.run();
    expect([pending, log.entries]).toEqual([{}, [missed(1)]]);
  });

  it('start for a notification without a time, and go on judging the others', async () => {
    await job.run();
    expect(job.reloadRequestedAt('soon')).toBe(true);
    expect(job.reloadRequested('a1:soon')).toBe(true);
    expect(job['announced'].size).toBe(0);
    pending.a = '1';
    await job.run();
    expect([pending, log.entries]).toEqual([{}, [missed(1)]]);
  });

  it('keep a limited number of names, and judge no request as old as a forgotten one', async () => {
    for (let key = 1; key <= ANNOUNCED_MAX; key += 1) {
      job.reloadRequested(String(key));
    }
    // Named again it is the most recent one, so the second goes.
    job.reloadRequested('1');
    job.reloadRequested(String(ANNOUNCED_MAX + 1));
    const names = job['announced'];
    expect([names.size, names.has('1'), names.has('2'), names.has('3')]).toEqual([ANNOUNCED_MAX, true, false, true]);
    Object.assign(pending, { a: '1', b: '2', c: '3', d: String(ANNOUNCED_MAX + 2) });
    await job.run();
    expect(pending).toEqual({});
    expect(log.entries).toEqual([missed(1)]);
    expect(names.size).toBe(0);
  });

  it('leave out what was asked for before a connection also when a later run ends it', async () => {
    await job.run();
    pending.a = '1';
    job.listening('1');
    job.reloadRequested(undefined);
    now += 60_001;
    await expect(job.run()).rejects.toThrow('stale');
    stored = { ...stored, time: new Date(now) };
    await job.run();
    expect(completed).toEqual([['1']]);
    expect(log.entries).toEqual([]);
  });

  it('leave a reload pending while the node answers an older block than the stored one', async () => {
    pending.a = '1';
    stored = { ...stored, height: BLOCK.height + 1 };
    expect(await job.run()).toEqual({ lagSeconds: 0 });
    expect(completed).toEqual([]);
    // The block that is stored already is a comparison with the chain of now.
    stored = { ...stored, height: BLOCK.height };
    await job.run();
    expect(completed).toEqual([['1']]);
  });

  describe('that hand the reloads over', () => {
    let handed: string[][];

    beforeEach(() => {
      handed = [];
      job['deps'].onCompared = (keys, block) => {
        // Always with the block the state was compared at, its hash included.
        expect(block).toEqual(BLOCK);
        handed.push([...keys]);
      };
    });

    it('end without waiting for what is read for them, and end none themselves', async () => {
      await job.run();
      expect(handed).toEqual([]);
      ask('a', '1');
      expect(await job.run()).toEqual({ lagSeconds: 0 });
      // Still pending, so the next run hands it over again.
      ask('b', '2');
      await job.run();
      expect([handed, completed]).toEqual([[['1'], ['1', '2']], []]);
      await job.endReloads(['1', '2']);
      expect([completed, pending, log.entries]).toEqual([[['1', '2']], {}, []]);
      expect(job['announced'].size).toBe(0);
    });

    it('judge what whoever took them over ended, and nothing of what that left pending', async () => {
      await job.run();
      ask('a', '1');
      pending.b = '2';
      pending.c = '3';
      await job.run();
      await job.endReloads(handed[0], async (keys) => keys.filter((key) => key !== '3'));
      // The own statement of the job ended none of them.
      expect([completed, log.entries]).toEqual([[], [missed(1)]]);
    });

    it('hand none over from a node that is behind, and none after a failure', async () => {
      pending.a = '1';
      stored = { ...stored, height: BLOCK.height + 1 };
      await job.run();
      stored = { ...stored, height: BLOCK.height };
      now += 60_001;
      await expect(job.run()).rejects.toThrow('stale');
      expect(handed).toEqual([]);
    });

    it('miss only what no notification named, also when a run forgets the names while the reloads end', async () => {
      await job.run();
      ask('a', '1');
      pending.b = '2';
      await job.run();
      const { store } = job['deps'];
      const complete = store.completeReloads;
      store.completeReloads = async (keys) => {
        const ended = await complete(keys);
        // The next run looks for the pending requests before this one is judged, and finds neither of them.
        await job.run();
        expect(job['announced'].size).toBe(0);
        return ended;
      };
      await job.endReloads(handed[0]);
      expect(log.entries).toEqual([missed(1)]);
    });
  });
});

describe('the reads of the chain that events start', () => {
  /** When each read of the chain began and how long each takes, in milliseconds since the start of the service. */
  let begun: number[];
  let duration: number;
  /** The newest block of the chain. */
  let height: number;
  /** How long the look for pending reloads waits for a connection of the pool. */
  let queued: number;
  /** The newest reload that is pending, named by the time it was asked for, and what each run ended. */
  let pending: string | null;
  let completed: string[];
  let confirmChain: () => Promise<void>;
  let log: MemoryLogger;
  let job: DeuroFrankencoinJob;
  let runner: JobRunner;
  let startedAt: number;

  const elapsed = () => Math.round(performance.now() - startedAt);
  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  // What the module does with a notification and with a stored head.
  const startIf = (isNeeded: boolean) => (isNeeded ? runner.trigger(job.name) : undefined);
  const reload = () => {
    pending = String(elapsed());
    startIf(job.reloadRequested(pending));
  };
  const head = (stored = height) => startIf(job.headStored(stored));
  // The listener connected, at the time of now.
  const connect = () => {
    job.listening(String(elapsed()));
    startIf(job.reloadRequested(undefined));
  };

  beforeEach(() => {
    jest.useFakeTimers();
    startedAt = performance.now();
    begun = [];
    duration = 100;
    height = BLOCK.height;
    queued = 0;
    pending = null;
    completed = [];
    confirmChain = async () => undefined;
    log = new MemoryLogger();
    job = new DeuroFrankencoinJob({
      provider: {
        read: async () => {
          begun.push(elapsed());
          await new Promise((resolve) => setTimeout(resolve, duration));
          return answering(ANSWERS).read();
        },
      },
      store: {
        head: async () => ({ ...BLOCK, height }),
        save: async (state) => state.block,
        pendingReloads: async () => {
          if (queued > 0) {
            await new Promise((resolve) => setTimeout(resolve, queued));
          }
          return pending === null ? [] : [pending];
        },
        completeReloads: async (keys) => {
          completed.push(...keys);
          const ended = keys.filter((key) => key === pending);
          pending = ended.length > 0 ? null : pending;
          return ended;
        },
      },
      confirmChain: () => confirmChain(),
      log,
      now: () => BLOCK.time.getTime(),
    });
    const state = new JobStateStore(new RecordingDb());
    runner = new JobRunner([job], state, new SyncMetrics(), new MemoryLogger(), 60_000);
    job.listening('0');
    // The run of the start reads at 0.
    runner.start();
  });

  afterEach(() => {
    // Every event of the other tests arrives.
    expect(log.entries).toEqual([]);
    jest.useRealTimers();
  });

  it('come at the latest with the interval of the job for a reload whose notification was lost', async () => {
    await pass(5_000);
    pending = '5000';
    await pass(60_000);
    expect([pending, completed]).toEqual([null, ['5000']]);
    expect(log.messages('warn')).toEqual(['evm reload event missed']);
    log.entries.length = 0;
  });

  it.each([
    ['before the listener connected', 200, 300, []],
    ['after it, while the run waited for its turn', 400, 300, ['evm reload event missed']],
  ])('judge a reload without a notification that was asked for %s', async (_case, askedAt, connectedAt, warnings) => {
    for (const time of [askedAt, connectedAt].sort((a, b) => a - b)) {
      await pass(time - elapsed());
      if (time === askedAt) {
        pending = String(askedAt);
      } else {
        connect();
      }
    }
    await pass(999 - elapsed());
    expect([begun, completed]).toEqual([[0], []]);
    await pass(1 + duration);
    expect([begun, completed]).toEqual([[0, 1_000], [String(askedAt)]]);
    expect(log.messages('warn')).toEqual(warnings);
    log.entries.length = 0;
  });

  it('judge a reload asked for after the connection while the look for the pending ones waits for the pool', async () => {
    await pass(5_000);
    queued = 300;
    connect();
    await pass(100);
    // Its notification is lost, and the read that began before it finds it.
    pending = String(elapsed());
    await pass(200 + duration);
    expect(completed).toEqual(['5100']);
    expect(log.messages('warn')).toEqual(['evm reload event missed']);
    log.entries.length = 0;
  });

  it('report a missing head a minute after a reload found its block, whatever comes meanwhile or later', async () => {
    await pass(10_000);
    height += 1;
    reload();
    await pass(duration);
    const found = elapsed();
    const until = (ms: number) => pass(found + ms - elapsed());
    // The reload puts off the interval of the job, to about 119 seconds after the block was found.
    await until(59_000);
    reload();
    await until(59_999);
    expect(log.entries).toEqual([]);
    await until(60_000);
    const fields = { job: job.name, from: BLOCK.height, height };
    const warning = { level: 'warn', message: 'evm head event missed', fields };
    expect(log.entries).toEqual([warning]);
    await until(80_000);
    head();
    await until(119_000);
    reload();
    await until(200_000);
    expect(log.entries).toEqual([warning]);
    log.entries.length = 0;
  });

  it('wait for the head of a block a reload found, each block for a minute of its own', async () => {
    for (let block = 0; block < 2; block += 1) {
      await pass(10_000);
      height += 1;
      reload();
      await pass(50_000);
      reload();
      await pass(9_000);
      head();
      await pass(duration);
    }
    await pass(200_000);
    expect(log.entries).toEqual([]);
  });

  it.each([0, 1])('go on waiting for the head of a new block when one %i blocks older comes again', async (older) => {
    await pass(10_000);
    const from = height;
    height += 1;
    reload();
    await pass(duration);
    // The head job asks the provider every 15 seconds, which answers a block that is stored already. Each starts a read.
    for (let count = 0; count < 3; count += 1) {
      await pass(15_000);
      head(from - older);
    }
    await pass(14_999);
    expect([begun.length, log.entries]).toEqual([5, []]);
    await pass(1);
    const fields = { job: job.name, from, height };
    expect(log.entries).toEqual([{ level: 'warn', message: 'evm head event missed', fields }]);
    log.entries.length = 0;
  });

  it('report no head after the service ended', async () => {
    await pass(10_000);
    height += 1;
    reload();
    await pass(duration);
    await Promise.all([runner.stop(), pass(0)]);
    job.stop();
    await pass(60_000);
    expect(log.entries).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('end a reload that is asked for again and again with its last request', async () => {
    duration = 900;
    // The budget of an account: ten requests, here half a second apart.
    for (let count = 0; count < 10; count += 1) {
      await pass(500);
      reload();
    }
    const last = pending;
    await pass(3_000);
    expect(pending).toBeNull();
    expect(completed.at(-1)).toBe(last);
  });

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
        head: () => provider.block('latest'),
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
    job.headStored(block.height + 1);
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
      const base = started.provider('Base');
      await expect(readContractState(base, await base.block('latest'))).rejects.toThrow();
    } finally {
      await started.simulator.close();
    }
  });
});
