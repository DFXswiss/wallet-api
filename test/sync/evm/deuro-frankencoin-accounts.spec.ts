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
import { AccountReadUse, AccountReadsCap } from '../../../src/sync/evm/account-reads-cap';
import type { AccountState } from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import {
  ADDRESSES_PER_READ,
  AccountStatesDependencies,
  CLOSED_PAGES_PER_RUN,
  DeuroFrankencoinAccountsJob,
  DeuroFrankencoinClosedAccountsJob,
  DeuroFrankencoinReloadsJob,
  READS_AT_ONCE,
  readAccountStates,
} from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { NODE_BEHIND_PAUSES_MS } from '../../../src/sync/evm/evm-account-run';
import {
  EvmBlock,
  EvmBlockUnknown,
  EvmBudgetUsedUp,
  EvmProviderUnavailable,
} from '../../../src/sync/evm/evm-provider';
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

/** The words of the eleven answers for an address without a position. */
const NOTHING: readonly (readonly bigint[])[] = [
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
    const provider = providerOf(() => answers.map((data) => ({ success: true, data })));
    expect(await readAccountStates(provider, MAINNET_BLOCK, [A])).toEqual([{ address: A, ...state }]);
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
    expect(calls).toHaveLength(22);
    expect(calls.slice(11)).toEqual(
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
      NOTHING.map((words, index) => (index === 4 && broken[address]) || answered(words)),
    );
    const states = await readAccountStates(provider, blockAt(1), [A, B, C]);
    expect(states.map(({ address }) => address)).toEqual([C]);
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
  let provider: ReturnType<typeof providerOf>;
  let broken: Set<Hex>;
  let confirmed: boolean;
  /** Whether a reorg took the head back. */
  let gone: boolean;
  let log: MemoryLogger;
  let metrics: SyncMetrics;
  let waited: number[];
  let takeRead: jest.Mock;
  let deps: AccountStatesDependencies;

  const NAME = 'evm.Ethereum.deuro-frankencoin-accounts';
  /** The addresses of each read so far. */
  const reads = () => provider.read.mock.calls.map(([, data]) => askedIn(data));
  const answer = () => provider.read.getMockImplementation();
  const nextHead = () => {
    head = chain = blockAt(head.height + 1);
  };
  /** As the table answers: what is not of the head or of a later block, those without a state first, then the oldest. */
  const openAddresses = async (at: EvmBlock, { except, limit }: { except: Iterable<Hex>; limit: number }) => {
    const height = (address: Hex) => stored.get(address)?.height ?? -1;
    const skipped = new Set(except);
    return open
      .filter((address) => !skipped.has(address) && height(address) < at.height)
      .sort((a, b) => height(a) - height(b) || (a < b ? -1 : 1))
      .slice(0, limit);
  };

  beforeEach(() => {
    head = chain = blockAt(100);
    [open, closed, pending] = [[], [], []];
    stored = new Map();
    broken = new Set();
    confirmed = true;
    gone = false;
    log = new MemoryLogger();
    metrics = new SyncMetrics();
    waited = [];
    takeRead = jest.fn();
    provider = providerOf((address) =>
      NOTHING.map((words) => (broken.has(address) ? { success: false, data: '0x' as Hex } : answered(words))),
    );
    deps = {
      network: EVM_NETWORKS.Ethereum,
      store: { head: async () => head },
      states: {
        openAddresses: jest.fn(openAddresses),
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
      provider,
      headProvider: { block: async () => chain },
      takeRead,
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

    it('leaves none out for long when the budget ends every run: the longest unread comes first', async () => {
      open = addressesOf(ADDRESSES_PER_READ * 5);
      for (let run = 0; run < 5; run += 1) {
        // Two reads for each head, where five are needed.
        takeRead.mockImplementation(() => {
          throw new EvmBudgetUsedUp('no budget');
        });
        takeRead.mockImplementationOnce(() => undefined).mockImplementationOnce(() => undefined);
        await job.run();
        nextHead();
      }
      expect(stored.size).toBe(open.length);
      const heights = [...stored.values()].map(({ height }) => height);
      // 10 reads for 5 parts: each part was read twice, the last time at most three heads ago.
      expect(Math.min(...heights)).toBe(102);
      const count = new Map<Hex, number>();
      reads()
        .flat()
        .forEach((address) => count.set(address, (count.get(address) ?? 0) + 1));
      expect([...new Set(count.values())]).toEqual([2]);
      expect(metrics.render()).toContain('wallet_sync_evm_budget_stops_total');
    });

    it('reads 4,000 of them within the cap, each at least every half minute at five heads a minute', async () => {
      open = addressesOf(4_000);
      let now = 0;
      const cap = new AccountReadsCap(() => now);
      // The order of the reads and the cap are what counts here, so the reads themselves only store.
      let count = 0;
      const readPart = async (at: EvmBlock, addresses: Hex[]) => {
        cap.take('open');
        count += 1;
        addresses.forEach((address) => stored.set(address, at));
        return { stored: addresses, unreadable: [] as Hex[] };
      };
      Object.assign(job, { readPart });
      const oldest: number[] = [];
      for (let run = 0; run < 15; run += 1) {
        await job.run();
        const age = open.map((address) => head.height - (stored.get(address)?.height ?? 0));
        oldest.push(Math.max(...age));
        nextHead();
        now += 12_000;
      }
      // All that the cap allows in three minutes, and no state is ever older than two heads.
      expect(count).toBe(3 * 320);
      expect(Math.max(...oldest)).toBe(2);
    });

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
      // The next interval finds the address again: no event was lost.
      await job.run();
      expect(log.messages()).not.toContain('evm account state event missed');
    });

    it('reads one that failed after all others, so it takes the place of none, and as the others once it answers', async () => {
      open = [A, B];
      broken.add(A);
      await job.run();
      provider.read.mockClear();
      nextHead();
      await job.run();
      expect(reads()).toEqual([[B], [A]]);
      broken.clear();
      nextHead();
      await job.run();
      provider.read.mockClear();
      nextHead();
      await job.run();
      expect(reads()).toEqual([[A, B]]);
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
      takeRead.mockImplementationOnce(() => {
        throw new EvmBudgetUsedUp('no budget');
      });
      await job.run();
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
    let now: number;
    let ended: string[][];
    let job: DeuroFrankencoinReloadsJob;
    const reload = async (...keys: string[]) => {
      job.compared(keys);
      await job.run();
    };

    beforeEach(() => {
      now = head.time.getTime();
      ended = [];
      job = new DeuroFrankencoinReloadsJob({
        ...deps,
        now: () => now,
        endReloads: async (keys) => void ended.push([...keys]),
      });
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
      now = head.time.getTime();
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

    it('ends one only when the block of its address is not older than 60 seconds at that moment', async () => {
      pending = [{ key: '1', address: A }];
      // Fresh when the read begins, and too old when it is over.
      now += 59_000;
      const plain = answer();
      provider.read.mockImplementationOnce(async (...call) => {
        now += 1_001;
        return plain(...call);
      });
      await reload('1');
      expect([ended, stored.has(A)]).toEqual([[], true]);
      now -= 1;
      await reload('1');
      expect(ended).toEqual([['1']]);
    });

    it('fails when the provider does not answer, and still ends what was read', async () => {
      pending = addressesOf(ADDRESSES_PER_READ + 1).map((address, index) => ({ key: `${index}`, address }));
      const plain = answer();
      provider.read
        .mockImplementationOnce(plain)
        .mockRejectedValueOnce(new EvmProviderUnavailable('no answer'));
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

  it('take every read from the cap of their use before they ask the chain', async () => {
    const cap = new AccountReadsCap(() => 0);
    const use = (name: AccountReadUse) => ({ ...deps, takeRead: () => cap.take(name) });
    for (let read = 1; read < 320; read += 1) {
      cap.take('open');
    }
    // One read is left for the open wallets, and with it the share of the closed ones is gone as well.
    open = addressesOf(ADDRESSES_PER_READ + 1);
    closed = [addressOf(100)];
    await new DeuroFrankencoinAccountsJob(use('open')).run();
    await new DeuroFrankencoinClosedAccountsJob({ ...use('closed'), onMore: () => undefined }).run();
    expect(reads()).toEqual([open.slice(0, ADDRESSES_PER_READ)]);
    // The share of the reloads is not.
    pending = [{ key: '1', address: A }];
    const reloads = new DeuroFrankencoinReloadsJob({ ...use('reload'), endReloads: async () => undefined });
    reloads.compared(['1']);
    await reloads.run();
    expect(reads().slice(1)).toEqual([[A]]);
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

  it('has the contracts of the feature, which the simulator may not import', () => {
    const read = Object.entries(CONTRACTS).filter(([name]) => name !== 'wfps');
    expect(Object.keys(ACCOUNT_VIEWS).sort()).toEqual(read.map(([, { address }]) => address.toLowerCase()).sort());
  });
});
