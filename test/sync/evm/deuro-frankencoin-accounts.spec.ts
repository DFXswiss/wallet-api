import { ACCOUNT_VIEWS } from '../../../simulators/evm/profiles';
import { CONTRACTS } from '../../../src/deuro-frankencoin/contracts';
import {
  MULTICALL3,
  MulticallResult,
  decodeAggregate3Calls,
  encodeAggregate3Results,
  encodeWord,
} from '../../../src/evm/evm-abi';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { ACCOUNT_READS_PER_MINUTE, AccountReadUse, AccountReadsCap } from '../../../src/sync/evm/account-reads-cap';
import { ComputeBudget } from '../../../src/sync/evm/compute-budget';
import type { AccountState } from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import {
  ADDRESSES_PER_READ,
  AccountStatesDependencies,
  CLOSED_PAGES_PER_RUN,
  CHANGED_BLOCKS,
  CHANGED_MAX,
  DeuroFrankencoinAccountsJob,
  DeuroFrankencoinChangedAccountsJob,
  DeuroFrankencoinClosedAccountsJob,
  DeuroFrankencoinReloadsJob,
  READS_AT_ONCE,
  readAccountStates,
} from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { NODE_BEHIND_PAUSES_MS } from '../../../src/sync/evm/evm-account-run';
import { EvmBlocks } from '../../../src/sync/evm/evm-blocks';
import { createEvmProvider } from '../../../src/sync/evm/evm-module';
import { EvmBlock, EvmBlockUnknown, EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { TestKey, startSimulator } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { MAINNET_ACCOUNTS, MAINNET_BLOCK } from './support/deuro-frankencoin-accounts.fixtures';

const UNLIMITED = 1n << 255n;
const addressOf = (index: number): Hex => `0x${index.toString(16).padStart(40, '0')}`;
const addressesOf = (count: number) => Array.from({ length: count }, (_, index) => addressOf(index + 1));
const [A, B, C] = addressesOf(3);
const blockAt = (height: number): EvmBlock => ({ height, hash: encodeWord(height), time: new Date(height * 12_000) });

/** The words of the thirteen answers for an address without a position. */
const NOTHING: readonly (readonly bigint[])[] = [
  [0n],
  [0n],
  [UNLIMITED],
  [0n],
  [0n],
  [1n],
  [1_798_647_743n],
  [0n, 0n],
  [0n],
  [0n, 0n],
  [0n],
  [0n],
  [0n],
];
const answered = (words: readonly bigint[]): MulticallResult => ({
  success: true,
  data: `0x${words.map((word) => encodeWord(word).slice(2)).join('')}`,
});

/** The addresses a read asks for. */
const askedIn = (data: Hex): Hex[] =>
  decodeAggregate3Calls(data)
    .filter((_, index) => index % NOTHING.length === 0)
    .map((call): Hex => `0x${call.data.slice(34, 74)}`);

/** A provider that answers `of` for each address, at the block it is asked for. */
const providerOf = (of: (address: Hex) => MulticallResult[] = () => NOTHING.map(answered)) => ({
  read: jest.fn(async (_contract: Hex, data: Hex, block?: EvmBlock) => ({
    result: encodeAggregate3Results(askedIn(data).flatMap(of)),
    block,
  })),
});

describe('what the contracts of dEUROFrankencoin hold of an address', () => {
  it.each(MAINNET_ACCOUNTS)('is read as Ethereum answered it: $name', async ({ answers, state }) => {
    const recorded = answers.map((data) => ({ success: true, data }));
    const provider = providerOf(() => [answered([5n]), answered([7n]), ...recorded]);
    const [stored] = await readAccountStates(provider, MAINNET_BLOCK, [A]);
    expect(stored).toEqual({ address: A, fps: 5n, wfps: 7n, ...state });
  });

  it('is asked for with one call for all addresses at the block, the allowances with who may take the tokens', async () => {
    const provider = providerOf();
    const states = await readAccountStates(provider, blockAt(1), [A, B]);
    expect(states.map(({ address }) => address)).toEqual([A, B]);
    expect(provider.read).toHaveBeenCalledTimes(1);
    const [contract, data, block] = provider.read.mock.calls[0];
    expect([contract, block]).toEqual([MULTICALL3, blockAt(1)]);
    const calls = decodeAggregate3Calls(data);
    const word = (address: string) => address.slice(2).toLowerCase().padStart(64, '0');
    const { zchf, fps, wfps, deuro, savingsV2, savingsV3 } = CONTRACTS;
    // The selectors as the contracts have them on Ethereum.
    const expected = [
      [fps, '0x70a08231'],
      [wfps, '0x70a08231'],
      [zchf, '0xdd62ed3e', fps],
      [fps, '0xdd62ed3e', wfps],
      [deuro, '0xdd62ed3e', savingsV3],
      [fps, '0x151535b9'],
      [fps, '0xc9f72b67'],
      [savingsV2, '0x1f7cdd5f'],
      [savingsV2, '0x77267ec3'],
      [savingsV3, '0x1f7cdd5f'],
      [savingsV3, '0x77267ec3'],
      [savingsV3, '0x4f24d20a'],
      [savingsV3, '0xcdb95c3b'],
    ] as const;
    expect(calls).toHaveLength(26);
    expect(calls.slice(13)).toEqual(
      expected.map(([target, selector, spender]) => ({
        target: target.address.toLowerCase(),
        data: `${selector}${word(B)}${spender ? word(spender.address) : ''}`,
      })),
    );
  });

  it('is left out for an address with a failed or malformed answer, and read for the others', async () => {
    const broken: Record<Hex, MulticallResult> = {
      [A]: { success: false, data: '0x' },
      [B]: { success: true, data: '0x' },
    };
    const provider = providerOf((address) =>
      NOTHING.map((words, index) => (index === 6 && broken[address]) || answered(words)),
    );
    const states = await readAccountStates(provider, blockAt(1), [A, B, C]);
    expect(states.map(({ address }) => address)).toEqual([C]);
  });

  it('is read without a balance whose contract does not answer, and says that it is not known', async () => {
    const malformed: MulticallResult = { success: true, data: '0x' };
    const refused: MulticallResult = { success: false, data: '0x' };
    const balances: Record<Hex, MulticallResult[]> = {
      [A]: [refused, answered([7n])],
      [B]: [answered([5n]), malformed],
      [C]: [answered([5n]), answered([7n])],
    };
    const provider = providerOf((address) => [...balances[address], ...NOTHING.slice(2).map(answered)]);
    expect(await readAccountStates(provider, blockAt(1), [A, B, C])).toMatchObject([
      { address: A, fps: null, wfps: 7n, canRedeem: true },
      { address: B, fps: 5n, wfps: null, canRedeem: true },
      { address: C, fps: 5n, wfps: 7n, canRedeem: true },
    ]);
  });

  it('is an error when answers are missing', async () => {
    const provider = providerOf(() => NOTHING.slice(1).map(answered));
    await expect(readAccountStates(provider, blockAt(1), [A])).rejects.toThrow('incomplete');
  });
});

describe('the jobs of the state per address', () => {
  let head: EvmBlock | null;
  /** The block at the height of the head that the nodes have; null while none has it. */
  let chain: EvmBlock | null;
  let open: Hex[];
  let closed: Hex[];
  let stored: Map<Hex, EvmBlock>;
  let pending: { key: string; address: Hex | null }[];
  /** What the events of a block name, by its hash. */
  let named: Map<Hex, Hex[]>;
  let eventAddresses: jest.Mock<Promise<Hex[]>, [readonly Hex[], Hex]>;
  let provider: ReturnType<typeof providerOf>;
  let broken: Set<Hex>;
  let confirmed: boolean;
  /** Whether a reorg took the head back. */
  let gone: boolean;
  let log: MemoryLogger;
  let metrics: SyncMetrics;
  let waited: number[];
  let deps: AccountStatesDependencies;

  const NAME = 'evm.Ethereum.deuro-frankencoin-accounts';
  /** The addresses of each read so far. */
  const reads = () => provider.read.mock.calls.map(([, data]) => askedIn(data));
  const answer = () => provider.read.getMockImplementation();
  const nextHead = () => {
    head = chain = blockAt(head.height + 1);
  };
  /** Lets this many reads through from now on, and then has no budget. */
  const budgetOf = (count: number) => {
    const plain = answer();
    let left = count;
    provider.read.mockImplementation(async (...call) => {
      if (left === 0) {
        throw new EvmBudgetUsedUp('no budget');
      }
      left -= 1;
      return plain(...call);
    });
    return () => provider.read.mockImplementation(plain);
  };

  beforeEach(() => {
    head = chain = blockAt(100);
    [open, closed, pending] = [[], [], []];
    stored = new Map();
    named = new Map();
    eventAddresses = jest.fn(async (_contracts, hash) => named.get(hash) ?? []);
    broken = new Set();
    confirmed = true;
    gone = false;
    log = new MemoryLogger();
    metrics = new SyncMetrics();
    waited = [];
    provider = providerOf((address) =>
      NOTHING.map((words) => (broken.has(address) ? { success: false, data: '0x' as Hex } : answered(words))),
    );
    deps = {
      network: EVM_NETWORKS.Ethereum,
      store: { head: async () => head },
      states: {
        // As the tables answer: every open wallet was asked for since any time.
        requestedSince: async (since: string) => ({ addresses: open, until: since }),
        openDue: async (at: EvmBlock, addresses: readonly Hex[]) => {
          const isOpen = new Set(open);
          return {
            closed: addresses.filter((address) => !isOpen.has(address)),
            due: addresses.filter((address) => isOpen.has(address) && (stored.get(address)?.height ?? -1) < at.height),
          };
        },
        closedAddresses: jest.fn(async (after: string, limit: number) => {
          const addresses = closed.filter((address) => address > after && !stored.has(address)).slice(0, limit);
          return { addresses, next: addresses.length === limit ? addresses.at(-1) : '' };
        }),
        reloads: async (keys: readonly string[]) => pending.filter(({ key }) => keys.includes(key)),
        save: async (at: EvmBlock, states: readonly AccountState[]) => {
          if (gone) {
            return null;
          }
          const written = states
            .map(({ address }) => address)
            .filter((address) => (stored.get(address)?.height ?? 0) <= at.height);
          written.forEach((address) => stored.set(address, at));
          return written;
        },
      },
      provider: Object.assign(provider, { eventAddresses }),
      headProvider: { block: async () => chain },
      blocks: {
        knownHashes: ({ height, hash }: EvmBlock, count: number) =>
          Array.from({ length: count }, (_, below) => (below === 0 ? hash : blockAt(height - below).hash)),
      },
      isConfirmed: () => confirmed,
      metrics,
      log,
      wait: async (ms: number) => void waited.push(ms),
    } as unknown as AccountStatesDependencies;
  });

  describe('for the open wallets', () => {
    let job: DeuroFrankencoinAccountsJob;
    const missed = (addresses: number) => ({
      level: 'warn',
      message: 'evm account state event missed',
      fields: { job: NAME, addresses },
    });

    beforeEach(() => {
      job = new DeuroFrankencoinAccountsJob(deps);
    });

    it('has its interval only as the safety net', () => {
      expect([job.name, job.intervalMs]).toEqual([NAME, 60_000]);
    });

    it('asks nothing before the chain id is confirmed and before a head is stored', async () => {
      open = [A];
      confirmed = false;
      await job.run();
      confirmed = true;
      head = null;
      await job.run();
      expect(provider.read).not.toHaveBeenCalled();
    });

    it('reads every one with each head, however many there are, and asks nothing when none is left', async () => {
      const count = ADDRESSES_PER_READ * READS_AT_ONCE + 1;
      open = addressesOf(count);
      await job.run();
      expect(provider.read).toHaveBeenCalledTimes(READS_AT_ONCE + 1);
      expect([...stored.keys()].sort()).toEqual(open);
      await job.run();
      expect(provider.read).toHaveBeenCalledTimes(READS_AT_ONCE + 1);
      nextHead();
      job.eventRaised();
      await job.run();
      expect([...stored.values()].every(({ height }) => height === 101)).toBe(true);
      expect(stored.size).toBe(count);
      expect(log.entries).toEqual([]);
    });

    it('has several reads in flight at once, a bounded number of them', async () => {
      open = addressesOf(ADDRESSES_PER_READ * (READS_AT_ONCE + 2));
      let inFlight = 0;
      let most = 0;
      const plain = answer();
      provider.read.mockImplementation(async (...call) => {
        most = Math.max(most, (inFlight += 1));
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return plain(...call);
      });
      await job.run();
      expect([provider.read.mock.calls.length, most]).toEqual([READS_AT_ONCE + 2, READS_AT_ONCE]);
    });

    it('leaves none out for long when the budget ends every run: the one whose turn was longest ago comes first', async () => {
      open = addressesOf(ADDRESSES_PER_READ * 5);
      for (let run = 0; run < 5; run += 1) {
        // Two reads for each head, where five are needed.
        const restore = budgetOf(2);
        await job.run();
        restore();
        nextHead();
      }
      expect(stored.size).toBe(open.length);
      const heights = [...stored.values()].map(({ height }) => height);
      // 10 reads for 5 parts: the last read of each part is at most three heads ago.
      expect(Math.min(...heights)).toBe(head.height - 3);
      expect(metrics.render()).toContain('wallet_sync_evm_budget_stops_total');
    });

    it('reads one that failed again in its turn, also while the budget ends every run', async () => {
      open = addressesOf(ADDRESSES_PER_READ * 3);
      broken.add(A);
      const failedAt: number[] = [];
      for (let run = 0; run < 9; run += 1) {
        // One read for each head, where three are needed: no run is ever complete.
        const restore = budgetOf(1);
        provider.read.mockClear();
        await job.run();
        restore();
        if (reads()[0].includes(A)) {
          failedAt.push(head.height);
        }
        nextHead();
      }
      expect(failedAt).toEqual([100, 103, 106]);
      expect([...stored.keys()].sort()).toEqual(open.slice(1));
      // It answers again: its next turn stores it, though that run ends early as well.
      broken.clear();
      budgetOf(1);
      await job.run();
      expect(stored.get(A)).toEqual(head);
    });

    it('reads a wallet that opens before those that had a turn, and one no more once it is closed', async () => {
      open = addressesOf(ADDRESSES_PER_READ * 2);
      await job.run();
      nextHead();
      const opened = addressOf(1_000);
      open = [...open.slice(1), opened];
      provider.read.mockClear();
      const restore = budgetOf(1);
      await job.run();
      restore();
      expect(reads()[0]).toEqual([opened, ...open.slice(0, ADDRESSES_PER_READ - 1)]);
      expect(stored.get(A).height).toBe(100);
      // Open again it is one that opens.
      nextHead();
      open = [A, ...open];
      provider.read.mockClear();
      await job.run();
      expect(reads()[0][0]).toBe(A);
    });

    it.each([
      ['no', 0],
      ['1,000', 200],
    ])(
      'reads 4,000 of them in turn within the cap, and %s changed ones a minute with their block',
      async (_, changes) => {
        open = addressesOf(4_000);
        let now = 0;
        const cap = new AccountReadsCap(() => now);
        // The order of the reads and the cap are what counts here, so the reads themselves only store.
        const counts = { open: 0, changed: 0 };
        const readPart = (use: 'open' | 'changed') => async (at: EvmBlock, addresses: Hex[]) => {
          cap.take(use);
          counts[use] += 1;
          addresses.forEach((address) => stored.set(address, at));
          return { asked: addresses, stored: addresses };
        };
        Object.assign(job, { readPart: readPart('open') });
        const changedJob = new DeuroFrankencoinChangedAccountsJob(deps);
        Object.assign(changedJob, { readPart: readPart('changed') });
        eventAddresses.mockImplementation(async (_contracts, hash) => {
          cap.take('changed', 60);
          return named.get(hash) ?? [];
        });
        let late = 0;
        const oldest: number[] = [];
        for (let run = 0; run < 15; run += 1) {
          await job.run();
          const behind = open.filter((address) => stored.get(address)?.height !== head.height);
          late += Math.min(behind.length, changes);
          // What the block of this head changed: first of all wallets the round has not come to.
          named.set(head.hash, [...behind, ...open].slice(0, changes));
          await changedJob.run();
          expect(named.get(head.hash).filter((address) => stored.get(address).height !== head.height)).toEqual([]);
          const age = open.map((address) => head.height - (stored.get(address)?.height ?? 0));
          oldest.push(Math.max(...age));
          nextHead();
          now += 12_000;
        }
        // The round takes what the cap leaves it, and no state is ever older than three heads.
        expect(late).toBeGreaterThanOrEqual(5 * changes);
        expect(counts.open).toBeGreaterThanOrEqual(3 * 230);
        expect(counts.open + counts.changed + 15 * 3).toBeLessThanOrEqual(3 * 320);
        expect(Math.max(...oldest)).toBeLessThanOrEqual(3);
      },
    );

    it('asks a node again after a moment that does not have the block yet', async () => {
      open = [A];
      chain = null;
      provider.read.mockRejectedValueOnce(new EvmBlockUnknown('no block')).mockImplementationOnce(answer());
      await job.run();
      expect(waited).toEqual([NODE_BEHIND_PAUSES_MS[0]]);
      expect(stored.get(A)).toEqual(head);
    });

    it('gives up on such a node until the next head, and calls no event missed for it', async () => {
      await job.run();
      open = [A];
      job.eventRaised();
      const plain = answer();
      provider.read.mockRejectedValue(new EvmBlockUnknown('no block'));
      await job.run();
      expect(waited).toEqual([...NODE_BEHIND_PAUSES_MS]);
      expect(stored.size).toBe(0);
      provider.read.mockImplementation(plain);
      await job.run();
      expect(stored.size).toBe(1);
      expect(log.messages()).not.toContain('evm account state event missed');
    });

    it('stores nothing at a block a reorg replaced, whether the node or the database says so, and reads the new one', async () => {
      open = [A];
      const replaced = head;
      chain = { ...head, hash: encodeWord(7n) };
      provider.read.mockRejectedValueOnce(new EvmBlockUnknown('no block'));
      await job.run();
      chain = head;
      gone = true;
      await job.run();
      expect([stored.size, waited, log.entries]).toEqual([0, [], []]);
      gone = false;
      head = chain = { ...replaced, hash: encodeWord(7n) };
      await job.run();
      expect(stored.get(A)).toEqual(head);
    });

    it('fails when the provider does not answer, and keeps what is stored', async () => {
      open = [A];
      await job.run();
      nextHead();
      provider.read.mockRejectedValueOnce(new EvmProviderUnavailable('no answer'));
      await expect(job.run()).rejects.toThrow('no answer');
      expect(stored.get(A).height).toBe(100);
      // The interval finds the wallet: the failure was the reason, not a lost event.
      await job.run();
      expect(stored.get(A).height).toBe(101);
      expect(log.entries).toEqual([]);
    });

    it('stores what the other reads answered when one fails', async () => {
      open = addressesOf(ADDRESSES_PER_READ * 3);
      const plain = answer();
      provider.read
        .mockRejectedValueOnce(new EvmProviderUnavailable('no answer'))
        .mockImplementationOnce(plain)
        .mockImplementationOnce(async (...call) => {
          await new Promise((resolve) => setImmediate(resolve));
          return plain(...call);
        });
      await expect(job.run()).rejects.toThrow('no answer');
      expect([...stored.keys()].sort()).toEqual(open.slice(ADDRESSES_PER_READ));
    });

    it('keeps the state of an address that cannot be read, stores the others, and says how many failed', async () => {
      open = [A, B];
      await job.run();
      nextHead();
      broken.add(A);
      job.eventRaised();
      await job.run();
      expect([A, B].map((address) => stored.get(address).height)).toEqual([100, 101]);
      const fields = { job: NAME, addresses: 1 };
      expect(log.entries).toEqual([{ level: 'warn', message: 'evm account state not readable', fields }]);
      // The next interval has nothing to say of it: no event was lost.
      await job.run();
      expect(log.messages()).not.toContain('evm account state event missed');
    });

    it('asks for one that failed once with each head', async () => {
      open = [A, B];
      broken.add(A);
      await job.run();
      await job.run();
      expect(reads()).toEqual([[A, B]]);
      nextHead();
      broken.clear();
      await job.run();
      expect(reads()).toEqual([
        [A, B],
        [A, B],
      ]);
      expect(stored.get(A)).toEqual(head);
    });

    it('says when it finds one to read although no event came', async () => {
      // The first run of a process has nothing to compare with.
      open = [A];
      await job.run();
      nextHead();
      await job.run();
      expect(log.entries).toEqual([missed(1)]);
      // Once, and not of what an event told.
      await job.run();
      nextHead();
      job.eventRaised();
      await job.run();
      expect(log.entries).toHaveLength(1);
    });

    it('misses no event that comes while a run is in flight, nor one the run before did not know', async () => {
      await job.run();
      open = [A];
      const plain = answer();
      // The interval finds the wallet before the notification arrives.
      provider.read.mockImplementationOnce(async (...call) => {
        job.eventRaised();
        return plain(...call);
      });
      await job.run();
      open = [A, B];
      await job.run();
      expect(log.entries).toEqual([]);
    });
  });

  describe('for the wallets that are not open', () => {
    let onMore: jest.Mock;
    let job: DeuroFrankencoinClosedAccountsJob;

    beforeEach(() => {
      onMore = jest.fn();
      job = new DeuroFrankencoinClosedAccountsJob({ ...deps, onMore });
    });

    it('reads one full batch a run, asks for the next one, and begins again at the end', async () => {
      expect([job.name, job.intervalMs]).toEqual([`${NAME}-closed`, 60_000]);
      closed = addressesOf(ADDRESSES_PER_READ + 1);
      // One that cannot be read holds nothing up.
      broken.add(closed[0]);
      await job.run();
      expect([stored.size, onMore.mock.calls.length]).toEqual([ADDRESSES_PER_READ - 1, 1]);
      await job.run();
      expect([stored.size, onMore.mock.calls.length]).toEqual([ADDRESSES_PER_READ, 1]);
      broken.clear();
      await job.run();
      expect(stored.size).toBe(ADDRESSES_PER_READ + 1);
      expect(provider.read).toHaveBeenCalledTimes(3);
    });

    it('looks through a bounded number of pages and goes on there, with what it could not read', async () => {
      const pages = deps.states.closedAddresses as jest.Mock;
      pages.mockImplementation(async (after: string) => {
        const page = Number(after) + 1;
        return { addresses: page === 2 || page === 12 ? [addressOf(page)] : [], next: page === 12 ? '' : `${page}` };
      });
      await job.run();
      expect(pages.mock.calls.map(([after]) => after)).toEqual(['', ...'123456789'.split('')]);
      expect(pages).toHaveBeenCalledTimes(CLOSED_PAGES_PER_RUN);
      expect(reads()).toEqual([[addressOf(2)]]);
      pages.mockClear();
      const restore = budgetOf(0);
      await job.run();
      restore();
      await job.run();
      expect(pages.mock.calls.map(([after]) => after)).toEqual(['10', '11', '11']);
      expect(stored.has(addressOf(12))).toBe(true);
      expect(onMore).not.toHaveBeenCalled();
    });

    it('asks nothing before a head is stored', async () => {
      head = null;
      closed = [A];
      await job.run();
      expect(deps.states.closedAddresses).not.toHaveBeenCalled();
    });

    it('holds up no open wallet while its own read does not end', async () => {
      closed = [A];
      let answerClosed: () => void;
      const blocked = new Promise<void>((resolve) => (answerClosed = resolve));
      const slow = providerOf();
      const plain = slow.read.getMockImplementation();
      slow.read.mockImplementation(async (...call) => {
        await blocked;
        return plain(...call);
      });
      const openJob = new DeuroFrankencoinAccountsJob(deps);
      const closedJob = new DeuroFrankencoinClosedAccountsJob({ ...deps, provider: slow as never, onMore });
      const runner = new JobRunner(
        [openJob, closedJob],
        new JobStateStore(new RecordingDb()),
        new SyncMetrics(),
        new MemoryLogger(),
        60_000,
      );
      runner.start();
      try {
        await pollUntil(() => slow.read.mock.calls.length === 1);
        // A wallet opens while the read of the closed one is in flight.
        open = [B];
        openJob.eventRaised();
        runner.trigger(openJob.name);
        runner.trigger(closedJob.name);
        await pollUntil(() => stored.has(B));
        expect(stored.has(A)).toBe(false);
      } finally {
        answerClosed();
        await runner.stop();
      }
      expect(stored.has(A)).toBe(true);
    });
  });

  describe('for the reloads', () => {
    let ended: string[][];
    /** The block the contracts were compared at, of each call of `endReloads`. */
    let endedAt: EvmBlock[];
    let job: DeuroFrankencoinReloadsJob;
    const COMPARED = blockAt(100);
    const reload = async (...keys: string[]) => {
      job.compared(keys, COMPARED);
      await job.run();
    };

    beforeEach(() => {
      [ended, endedAt] = [[], []];
      const endReloads = async (keys: readonly string[], block: EvmBlock) => {
        ended.push([...keys]);
        endedAt.push(block);
      };
      job = new DeuroFrankencoinReloadsJob({ ...deps, endReloads });
    });

    it('ends each with the block of the newest comparison, and not with the head it read the address at', async () => {
      pending = [
        { key: '1', address: A },
        { key: '2', address: null },
      ];
      job.compared(['1'], blockAt(99));
      // The next comparison hands over all that are pending, before a run took the first ones.
      job.compared(['1', '2'], COMPARED);
      nextHead();
      // One that comes while the run reads is for the next run.
      const plain = answer();
      provider.read.mockImplementationOnce(async (...call) => {
        job.compared(['1', '2'], blockAt(101));
        return plain(...call);
      });
      await job.run();
      expect(stored.get(A)).toEqual(blockAt(101));
      await job.run();
      expect(ended).toEqual(Array(2).fill(['1', '2']));
      expect(endedAt).toEqual([COMPARED, blockAt(101)]);
    });

    it('asks nothing until one is handed over', async () => {
      expect([job.name, job.intervalMs]).toEqual([`${NAME}-reload`, 60_000]);
      pending = [{ key: '1', address: A }];
      await job.run();
      expect([provider.read.mock.calls.length, ended]).toEqual([0, []]);
    });

    it('ends each once the address of its account is read, also when its wallet is not open', async () => {
      pending = [
        { key: '1', address: A },
        { key: '2', address: A },
        { key: '3', address: null },
        { key: '4', address: B },
      ];
      broken.add(B);
      // The key 5 is done or was replaced meanwhile: nobody has to end it.
      await reload('1', '2', '3', '4', '5');
      expect(ended).toEqual([['1', '2', '3']]);
      expect([...stored.keys()]).toEqual([A]);
      expect(reads()).toEqual([[A, B]]);
      // They were handed over once: what is left comes with the next run of the contract state.
      await job.run();
      expect(provider.read).toHaveBeenCalledTimes(1);
      broken.clear();
      await reload('4');
      expect(ended).toEqual([['1', '2', '3'], ['4']]);
    });

    it('ends one at once whose account has no address', async () => {
      pending = [{ key: '1', address: null }];
      await reload('1');
      expect([ended, provider.read.mock.calls.length]).toEqual([[['1']], 0]);
    });

    it('ends none while no head is stored, the nodes do not have it or the budget is used up', async () => {
      pending = [{ key: '1', address: A }];
      const block = head;
      head = null;
      await reload('1');
      head = block;
      const plain = answer();
      provider.read.mockRejectedValue(new EvmBlockUnknown('no block'));
      await reload('1');
      expect(waited).toEqual([...NODE_BEHIND_PAUSES_MS]);
      provider.read.mockRejectedValue(new EvmBudgetUsedUp('no budget'));
      await reload('1');
      expect(ended).toEqual([]);
      provider.read.mockImplementation(plain);
      await reload('1');
      expect(ended).toEqual([['1']]);
    });

    it('leaves one pending whose address holds the state of a later block: it stored nothing for it', async () => {
      // The head is at 101 and the state of A, which another run stored, already at 102.
      nextHead();
      stored.set(A, blockAt(102));
      pending = [
        { key: '1', address: A },
        { key: '2', address: B },
      ];
      await reload('1', '2');
      expect(ended).toEqual([['2']]);
      expect(stored.get(A)).toEqual(blockAt(102));
      nextHead();
      await reload('1');
      expect(ended).toEqual([['2'], ['1']]);
    });

    it('fails when the provider does not answer, and still ends what was read', async () => {
      pending = addressesOf(ADDRESSES_PER_READ + 1).map((address, index) => ({ key: `${index}`, address }));
      const plain = answer();
      provider.read.mockImplementationOnce(plain).mockRejectedValueOnce(new EvmProviderUnavailable('no answer'));
      const keys = pending.map(({ key }) => key);
      await expect(reload(...keys)).rejects.toThrow('no answer');
      expect(ended).toEqual([keys.slice(0, -1)]);
    });

    it('reads in parts when many accounts asked', async () => {
      const count = ADDRESSES_PER_READ * READS_AT_ONCE + 1;
      pending = addressesOf(count).map((address, index) => ({ key: `${index}`, address }));
      const keys = pending.map(({ key }) => key);
      await reload(...keys);
      expect(ended).toEqual([keys]);
      expect(provider.read).toHaveBeenCalledTimes(READS_AT_ONCE + 1);
    });
  });

  describe('for what a block changed', () => {
    let job: DeuroFrankencoinChangedAccountsJob;
    /** The block of the head changed something of these. */
    const changes = (...addresses: Hex[]) => named.set(head.hash, addresses);
    const askedFor = () => eventAddresses.mock.calls.map(([, hash]) => hash);

    beforeEach(() => {
      job = new DeuroFrankencoinChangedAccountsJob(deps);
    });

    it('reads the open wallets its events name at once, and no other', async () => {
      open = [A, B];
      changes(B, C);
      await job.run();
      expect(reads()).toEqual([[B]]);
      expect(stored.get(B)).toEqual(head);
      const contracts = [CONTRACTS.fps, CONTRACTS.wfps, CONTRACTS.savingsV2, CONTRACTS.savingsV3];
      expect(eventAddresses.mock.calls[0][0]).toEqual(contracts.map(({ address }) => address.toLowerCase()));
      expect([job.name, job.intervalMs]).toEqual([`${NAME}-changed`, 60_000]);
    });

    it('does not wait for the round of all open wallets, whose reads are in flight and whose part of the cap is used up', async () => {
      const count = ADDRESSES_PER_READ * READS_AT_ONCE;
      open = addressesOf(count + 1);
      const last = open.at(-1);
      changes(last);
      const plain = answer();
      const released: (() => void)[] = [];
      provider.read.mockImplementation(async (...call) => {
        if (!askedIn(call[1]).includes(last)) {
          await new Promise<void>((resolve) => released.push(resolve));
        }
        return plain(...call);
      });
      const round = new DeuroFrankencoinAccountsJob(deps).run();
      await pollUntil(() => released.length === READS_AT_ONCE);
      await job.run();
      expect([...stored]).toEqual([[last, head]]);
      released.forEach((release) => release());
      await round;
      expect(stored.size).toBe(count + 1);
    });

    it('asks for the events of the newest blocks after a start and a reorg, and of each block once', async () => {
      await job.run();
      const newest = Array.from({ length: CHANGED_BLOCKS }, (_, below) => blockAt(100 - below).hash);
      expect(askedFor()).toEqual(newest);
      await job.run();
      nextHead();
      await job.run();
      expect(askedFor().slice(CHANGED_BLOCKS)).toEqual([blockAt(101).hash]);
      head = { ...head, hash: encodeWord(7) };
      await job.run();
      expect(askedFor().slice(CHANGED_BLOCKS + 1)).toEqual([encodeWord(7)]);
    });

    it('goes on in the next run with what this one had no budget for', async () => {
      open = addressesOf(ADDRESSES_PER_READ + 1);
      changes(...open);
      const restore = budgetOf(1);
      await job.run();
      restore();
      expect(stored.size).toBe(ADDRESSES_PER_READ);
      nextHead();
      await job.run();
      expect(stored.get(open.at(-1))).toEqual(head);
      expect(reads().at(-1)).toEqual([open.at(-1)]);
    });

    it('fills each read but the last, however few of the named wallets are open', async () => {
      const all = addressesOf(1_000);
      // Every third one is open: 334 addresses, 53 or 54 of each page of 160.
      open = all.filter((_, index) => index % 3 === 0);
      changes(...all);
      await job.run();
      expect(reads().map(({ length }) => length)).toEqual([...Array(8).fill(ADDRESSES_PER_READ), 14]);
      expect([...stored.keys()].sort()).toEqual(open);
      // Nothing waits any more.
      nextHead();
      await job.run();
      expect(reads()).toHaveLength(9);
    });

    it('keeps a bounded number for the next run, and leaves the ones named first to the round, which reads them', async () => {
      // Three heads change 1,500 open wallets each, and no run has the budget to read one; the first two change again.
      const all = addressesOf(4_500);
      open = all;
      const restore = budgetOf(0);
      for (const from of [0, 1_500, 3_000]) {
        changes(...all.slice(from, from + 1_500), ...(from === 3_000 ? [A, B] : []));
        await job.run();
        expect(job['waiting'].size).toBe(Math.min(from + 1_500, CHANGED_MAX));
        nextHead();
      }
      restore();
      const fields = { job: `${NAME}-changed`, addresses: 500 };
      expect(log.entries).toEqual([{ level: 'warn', message: 'evm changed accounts left to the round', fields }]);
      await job.run();
      const left = all.slice(2, 502);
      expect([stored.size, left.some((address) => stored.has(address)), stored.has(A)]).toEqual([4_000, false, true]);
      expect(job['waiting'].size).toBe(0);
      await new DeuroFrankencoinAccountsJob(deps).run();
      expect(left.every((address) => stored.get(address) === head)).toBe(true);
    });

    it('asks again for the events of a block that were not answered, and keeps those of the others', async () => {
      open = [A, B];
      named.set(blockAt(99).hash, [A]);
      changes(B);
      eventAddresses.mockRejectedValueOnce(new EvmProviderUnavailable('no answer'));
      await expect(job.run()).rejects.toThrow('no answer');
      expect(stored.size).toBe(0);
      await job.run();
      expect([...stored.keys()].sort()).toEqual([A, B]);
      expect(askedFor()).toHaveLength(CHANGED_BLOCKS + 1);
    });

    it('asks a node again after a moment that does not have the block yet', async () => {
      open = [A];
      changes(A);
      eventAddresses.mockRejectedValueOnce(new EvmBlockUnknown('no block'));
      await job.run();
      expect(waited).toEqual([NODE_BEHIND_PAUSES_MS[0]]);
      expect(stored.get(A)).toEqual(head);
    });

    it('asks nothing before a head is stored, and reads one that could not be read no more than once', async () => {
      head = null;
      await job.run();
      expect(eventAddresses).not.toHaveBeenCalled();
      head = chain = blockAt(100);
      open = [A];
      broken.add(A);
      changes(A);
      await job.run();
      await job.run();
      expect(provider.read).toHaveBeenCalledTimes(1);
    });
  });

  describe('within their cap', () => {
    let now: number;
    let cap: AccountReadsCap;
    let budget: ComputeBudget;
    /** How often a request waited for the budget of the second. */
    let slept: number;
    /** When each request went out, and its method. */
    let sent: { at: number; method: string }[];
    /** Every how many calls of the contracts the asked node does not have the block. */
    let behindEvery: number;

    /** What the jobs of this use have in the service: both providers count every request at the moment it is sent. */
    const forUse = (use: AccountReadUse): AccountStatesDependencies => {
      const fetchImpl = async (_url: string, init: RequestInit) => {
        const { id, method, params } = JSON.parse(String(init.body));
        const reply = (outcome: object) => new Response(JSON.stringify({ jsonrpc: '2.0', id, ...outcome }));
        sent.push({ at: now, method });
        if (method === 'eth_getBlockByNumber') {
          const { height, hash, time } = head;
          const block = {
            number: `0x${height.toString(16)}`,
            hash,
            parentHash: encodeWord(height - 1),
            timestamp: `0x${(time.getTime() / 1000).toString(16)}`,
          };
          return reply({ result: block });
        }
        if (method === 'eth_getLogs') {
          const topics = [encodeWord(1), ...open.slice(0, 1_000).map((address) => encodeWord(BigInt(address)))];
          return reply({ result: [{ topics, data: '0x' }] });
        }
        if (sent.filter((request) => request.method === 'eth_call').length % behindEvery === 0) {
          return reply({ error: { code: -32_000, message: 'header not found' } });
        }
        const result = encodeAggregate3Results(askedIn(params[0].data).flatMap(() => NOTHING.map(answered)));
        return reply({ result });
      };
      const providerFor = (share: 'accounts' | 'head') =>
        createEvmProvider(EVM_NETWORKS.Ethereum, { kind: 'simulator', origin: 'http://simulator' }, share, budget, {
          fetchImpl,
          charge: (units) => cap.take(use, units),
        });
      return { ...deps, provider: providerFor('accounts'), headProvider: providerFor('head') };
    };
    /** The most that was sent in any time of this length, each request by its weight. */
    const most = (length: number, weights: Record<string, number>) =>
      Math.max(
        ...sent.map(({ at }) =>
          sent
            .filter((other) => other.at >= at && other.at < at + length)
            .reduce((sum, { method }) => sum + weights[method], 0),
        ),
      );

    beforeEach(() => {
      now = 0;
      cap = new AccountReadsCap(() => now);
      budget = new ComputeBudget(
        () => now,
        async (ms) => {
          slept += 1;
          now += ms;
        },
      );
      slept = 0;
      sent = [];
      behindEvery = Infinity;
    });

    it('send at most 400 requests in any minute, however long each waited for the budget and was asked again', async () => {
      behindEvery = 7;
      open = addressesOf(6_000);
      closed = Array.from({ length: 6_000 }, (_, index) => addressOf(10_000 + index));
      const jobs = [
        new DeuroFrankencoinAccountsJob(forUse('open')),
        new DeuroFrankencoinClosedAccountsJob({ ...forUse('closed'), onMore: () => undefined }),
        new DeuroFrankencoinReloadsJob({ ...forUse('reload'), endReloads: async () => undefined }),
        new DeuroFrankencoinChangedAccountsJob(forUse('changed')),
      ] as const;
      pending = Array.from({ length: 400 }, (_, index) => ({ key: `${index}`, address: addressOf(20_000 + index) }));
      while (now < 200_000) {
        // The other networks leave room for one read in this second, so the reads of the run wait.
        await budget.take('Base', { units: 0, throughput: 2_500 }, 'payment');
        jobs[2].compared(
          pending.map(({ key }) => key),
          head,
        );
        await Promise.all(jobs.map((job) => job.run()));
        nextHead();
        now += 1_000;
      }
      expect(new Set(sent.map(({ method }) => method))).toEqual(
        new Set(['eth_call', 'eth_getBlockByNumber', 'eth_getLogs']),
      );
      // Nearly all of it is used, and never more; the events of a block count as three requests.
      const counted = most(60_000, { eth_call: 1, eth_getBlockByNumber: 1, eth_getLogs: 3 });
      expect(counted).toBeGreaterThan(ACCOUNT_READS_PER_MINUTE * 0.95);
      expect(counted).toBeLessThanOrEqual(ACCOUNT_READS_PER_MINUTE);
      expect(most(60_000, { eth_call: 26, eth_getBlockByNumber: 20, eth_getLogs: 60 })).toBeLessThanOrEqual(10_400);
      expect(slept).toBeGreaterThan(0);
    });

    it('start no read of a block for what it changed, with an empty store of blocks and with a cap that is used up', async () => {
      // The blocks all jobs of the network share: their provider knows nothing of the cap.
      const blockTransactions = jest.fn(async () => null);
      const blocks = new EvmBlocks({ blockTransactions });
      const job = new DeuroFrankencoinChangedAccountsJob({ ...forUse('changed'), blocks });
      open = [A];
      await job.run();
      // Nothing is known below the head: its events alone are asked for, and the wallet they name is read.
      expect(sent.map(({ method }) => method)).toEqual(['eth_getLogs', 'eth_call']);
      for (let taken = 4; taken < 360; taken += 1) {
        cap.take('changed');
      }
      nextHead();
      await job.run();
      expect(sent).toHaveLength(2);
      expect(metrics.render()).toContain('wallet_sync_evm_budget_stops_total');
      // A minute later what the other jobs learned of the parents leads to the blocks below, each request in the cap.
      now += 60_000;
      nextHead();
      [102, 101, 100].forEach((height) => blocks.parents.note(blockAt(height).hash, blockAt(height - 1).hash));
      sent = [];
      await job.run();
      expect(sent.map(({ method }) => method)).toEqual([...Array(4).fill('eth_getLogs'), 'eth_call']);
      expect(stored.get(A)).toEqual(head);
      expect(blockTransactions).not.toHaveBeenCalled();
    });

    it('count the question whether the block is still on the chain, and end the run where there is no room for it', async () => {
      open = [A];
      behindEvery = 1;
      for (let read = 1; read < 275; read += 1) {
        cap.take('open');
      }
      await new DeuroFrankencoinAccountsJob(forUse('open')).run();
      expect(sent.map(({ method }) => method)).toEqual(['eth_call']);
      expect(metrics.render()).toContain('wallet_sync_evm_budget_stops_total');
      // A minute later there is room, and the question is one of the requests.
      now += 60_000;
      await new DeuroFrankencoinAccountsJob(forUse('open')).run();
      const attempts = NODE_BEHIND_PAUSES_MS.length + 1;
      expect(sent).toHaveLength(1 + 2 * attempts);
      let left = 0;
      for (; ; left += 1) {
        try {
          cap.take('open');
        } catch {
          break;
        }
      }
      expect(left).toBe(275 - 2 * attempts);
    });

    it.each([
      ['evenly', [200, 200, 200, 200, 200]],
      ['unevenly', [201, 201, 201, 201, 196]],
      ['one in each block but one', [1, 1, 1, 1, 996]],
    ])(
      'read 1,000 wallets that change within five blocks, spread %s, each with its block, while the round and the reloads take all they may',
      async (_case, sizes) => {
        const changedOnes = addressesOf(1_000);
        open = [...changedOnes, ...Array.from({ length: 6_000 }, (_, index) => addressOf(10_000 + index))];
        // Two of three addresses the events name belong to no open wallet.
        const nobody = (index: number) => addressOf(30_000 + index);
        eventAddresses.mockImplementation(async (_contracts, hash) => {
          cap.take('changed', 60);
          return named.get(hash) ?? [];
        });
        const own = forUse('changed');
        Object.assign(own.provider, { eventAddresses });
        const changedJob = new DeuroFrankencoinChangedAccountsJob(own);
        // The run of the start reads the events of five blocks at once; the minute after it is judged.
        await changedJob.run();
        now = 60_000;
        sent = [];
        const takeAll = (use: AccountReadUse) => {
          for (;;) {
            try {
              cap.take(use);
            } catch {
              return;
            }
          }
        };
        let from = 0;
        for (const size of sizes) {
          nextHead();
          const addresses = changedOnes.slice(from, (from += size));
          named.set(
            head.hash,
            addresses.flatMap((address, index) => [nobody(2 * index), address, nobody(2 * index + 1)]),
          );
          takeAll('open');
          takeAll('reload');
          await changedJob.run();
          expect(addresses.filter((address) => stored.get(address)?.height !== head.height)).toEqual([]);
          now += 11_000;
        }
        expect(sent.length).toBeLessThanOrEqual(29);
        expect(metrics.render()).not.toContain('wallet_sync_evm_budget_stops_total');
      },
    );

    it('read every closed wallet in the end, however many are open and ask for reloads', async () => {
      open = addressesOf(6_000);
      closed = Array.from({ length: 4_000 }, (_, index) => addressOf(10_000 + index));
      pending = Array.from({ length: 400 }, (_, index) => ({ key: `${index}`, address: addressOf(20_000 + index) }));
      const openJob = new DeuroFrankencoinAccountsJob(forUse('open'));
      const reloads = new DeuroFrankencoinReloadsJob({ ...forUse('reload'), endReloads: async () => undefined });
      let again = true;
      const closedJob = new DeuroFrankencoinClosedAccountsJob({ ...forUse('closed'), onMore: () => (again = true) });
      const readOf = () => closed.filter((address) => stored.has(address)).length;
      // The others always come first.
      const perMinute: number[] = [];
      for (let minute = 0; minute < 3; minute += 1) {
        const before = readOf();
        for (let run = 0; run < 5; run += 1) {
          reloads.compared(
            pending.map(({ key }) => key),
            head,
          );
          await openJob.run();
          await reloads.run();
          for (again = true; again;) {
            again = false;
            await closedJob.run();
          }
          nextHead();
          now = Math.max(now, (minute * 5 + run + 1) * 12_000);
        }
        perMinute.push(readOf() - before);
      }
      // 40 reads a minute are theirs alone.
      expect(perMinute).toEqual([1_600, 1_600, 800]);
    });
  });
});

describe('the state per address in the simulator', () => {
  it('is that of an address without a position, on Ethereum only', async () => {
    const { simulator, provider } = await startSimulator();
    try {
      const { address } = new TestKey(1);
      const block = await provider('Ethereum').block('latest');
      const none = { saved: 0n, ticks: 0n, accruedInterest: 0n, claimableInterest: 0n, nonCompounding: false };
      expect(await readAccountStates(provider('Ethereum'), block, [address])).toEqual([
        {
          address,
          fps: 0n,
          wfps: 0n,
          zchfAllowance: UNLIMITED,
          fpsAllowance: 0n,
          deuroAllowance: 0n,
          canRedeem: true,
          holdingDuration: BigInt(block.time.getTime() / 1000),
          savings: [
            { version: 'v2', ...none },
            { version: 'v3', ...none },
          ],
        },
      ]);
      const other = await provider('Base').block('latest');
      expect(await readAccountStates(provider('Base'), other, [address])).toEqual([]);
    } finally {
      await simulator.close();
    }
  });

  it('shows FPS and WFPS that arrived, in this state as in every other read of a token, and who got them', async () => {
    const { simulator, provider } = await startSimulator();
    try {
      const chain = simulator.chain('Ethereum');
      const rpc = provider('Ethereum');
      const { address } = new TestKey(1);
      const [fps, wfps] = [CONTRACTS.fps, CONTRACTS.wfps].map((contract) => contract.address.toLowerCase() as Hex);
      const before = await rpc.block('latest');
      chain.deposit(address, fps, 3n);
      chain.deposit(address, wfps, 4n);
      chain.mine();
      chain.deposit(address, fps, 2n);
      chain.mine();
      const after = await rpc.block('latest');
      for (const [block, amounts] of [
        [before, [0n, 0n]],
        [after, [5n, 4n]],
      ] as const) {
        const [state] = await readAccountStates(rpc, block, [address]);
        expect([state.fps, state.wfps]).toEqual(amounts);
        const { tokens } = (await rpc.balances([address], [fps, wfps], block.hash)).get(address);
        expect([tokens.get(fps), tokens.get(wfps)]).toEqual(amounts);
      }
      expect(await rpc.eventAddresses([fps, wfps], after.hash)).toContain(address);
      expect(await rpc.eventAddresses([wfps], after.hash)).toEqual([]);
    } finally {
      await simulator.close();
    }
  });

  it('has the contracts of the feature, which the simulator may not import', () => {
    const read = Object.values(CONTRACTS).map(({ address }) => address.toLowerCase());
    expect(Object.keys(ACCOUNT_VIEWS).sort()).toEqual(read.sort());
  });
});
