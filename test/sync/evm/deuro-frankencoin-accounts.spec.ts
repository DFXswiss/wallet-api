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
import type { AccountState, AddressPage } from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import {
  ADDRESSES_PER_READ,
  DeuroFrankencoinAccountsDependencies,
  DeuroFrankencoinAccountsJob,
  readAccountStates,
} from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { NODE_BEHIND_PAUSES_MS } from '../../../src/sync/evm/evm-account-run';
import { EvmBlock, EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import { SyncMetrics } from '../../../src/sync/metrics';
import { TestKey, startSimulator } from '../../evm/support/evm.fixtures';
import { MemoryLogger } from '../support/fakes';
import { MAINNET_ACCOUNTS, MAINNET_BLOCK } from './support/deuro-frankencoin-accounts.fixtures';

const UNLIMITED = 1n << 255n;
const addressOf = (index: number): Hex => `0x${index.toString(16).padStart(40, '0')}`;
const [A, B, C] = [addressOf(1), addressOf(2), addressOf(3)];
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

/** A provider at this block that answers `of` for each address. */
const providerOf = (block: () => EvmBlock, of: (address: Hex) => MulticallResult[] = () => NOTHING.map(answered)) => ({
  read: jest.fn(async (_contract: Hex, data: Hex) => {
    const calls = decodeAggregate3Calls(data).filter((_, index) => index % NOTHING.length === 0);
    const addresses = calls.map((call): Hex => `0x${call.data.slice(34, 74)}`);
    return { result: encodeAggregate3Results(addresses.flatMap(of)), block: block() };
  }),
});

describe('what the contracts of dEUROFrankencoin hold of an address', () => {
  it.each(MAINNET_ACCOUNTS)('is read as Ethereum answered it: $name', async ({ answers, state }) => {
    const provider = providerOf(
      () => MAINNET_BLOCK,
      () => answers.map((data) => ({ success: true, data })),
    );
    expect(await readAccountStates(provider, [A])).toEqual({
      block: MAINNET_BLOCK,
      states: [{ address: A, ...state }],
    });
  });

  it('is asked for with one call for all addresses, the allowances with who may take the tokens', async () => {
    const provider = providerOf(() => blockAt(1));
    const { states } = await readAccountStates(provider, [A, B]);
    expect(states.map(({ address }) => address)).toEqual([A, B]);
    expect(provider.read).toHaveBeenCalledTimes(1);
    const [contract, data] = provider.read.mock.calls[0];
    expect(contract).toBe(MULTICALL3);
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
    ] as const;
    expect(calls).toHaveLength(22);
    expect(calls.slice(11, 16)).toEqual(
      expected.map(([target, selector, spender]) => ({
        target: target.address.toLowerCase(),
        data: `${selector}${word(B)}${spender ? word(spender.address) : ''}`,
      })),
    );
    expect(calls.slice(16).map(({ target }) => target)).toEqual(
      [savingsV2, savingsV2, savingsV3, savingsV3, savingsV3, savingsV3].map(({ address }) => address.toLowerCase()),
    );
  });

  it('is left out for an address with a failed or malformed answer, and read for the others', async () => {
    const broken: Record<Hex, MulticallResult> = {
      [A]: { success: false, data: '0x' },
      [B]: { success: true, data: '0x' },
    };
    const provider = providerOf(
      () => blockAt(1),
      (address) => NOTHING.map((words, index) => (index === 4 && broken[address]) || answered(words)),
    );
    const { states } = await readAccountStates(provider, [A, B, C]);
    expect(states.map(({ address }) => address)).toEqual([C]);
  });

  it('is an error when answers are missing', async () => {
    const provider = providerOf(
      () => blockAt(1),
      () => NOTHING.slice(1).map(answered),
    );
    await expect(readAccountStates(provider, [A])).rejects.toThrow('incomplete');
  });
});

describe('the job of the state per address', () => {
  let head: EvmBlock | null;
  /** The newest block of the asked node. */
  let block: EvmBlock;
  let open: Hex[];
  let others: Hex[];
  let stored: Map<Hex, EvmBlock>;
  let reloads: { key: string; address: Hex | null }[];
  let provider: ReturnType<typeof providerOf>;
  let restProvider: ReturnType<typeof providerOf>;
  let broken: Set<Hex>;
  let confirmed: boolean;
  let log: MemoryLogger;
  let metrics: SyncMetrics;
  let waited: number[];
  let onMore: jest.Mock;
  let job: DeuroFrankencoinAccountsJob;

  const pageOf = (addresses: Hex[], { after, limit }: AddressPage) =>
    addresses.filter((address) => address > after).slice(0, limit);
  const missed = (addresses: number) => ({
    level: 'warn',
    message: 'evm account state event missed',
    fields: { job: 'evm.Ethereum.deuro-frankencoin-accounts', addresses },
  });
  const nextHead = () => {
    block = blockAt(block.height + 1);
    head = block;
  };

  beforeEach(() => {
    head = block = blockAt(100);
    [open, others, reloads] = [[], [], []];
    stored = new Map();
    broken = new Set();
    confirmed = true;
    log = new MemoryLogger();
    metrics = new SyncMetrics();
    waited = [];
    onMore = jest.fn();
    const answers = (address: Hex) =>
      NOTHING.map((words) => (broken.has(address) ? { success: false, data: '0x' as Hex } : answered(words)));
    provider = providerOf(() => block, answers);
    restProvider = providerOf(() => block, answers);
    job = new DeuroFrankencoinAccountsJob({
      network: EVM_NETWORKS.Ethereum,
      store: { head: async () => head },
      states: {
        openAddresses: async (at: EvmBlock, page: AddressPage) =>
          pageOf(
            open.filter((address) => stored.get(address)?.hash !== at.hash),
            page,
          ),
        outdatedAddresses: async (page: AddressPage) =>
          pageOf(
            others.filter((address) => !stored.has(address)),
            page,
          ),
        reloads: async (keys: readonly string[]) => reloads.filter(({ key }) => keys.includes(key)),
        save: async (at: EvmBlock, states: readonly AccountState[]) =>
          states.forEach(({ address }) => stored.set(address, at)),
      },
      provider,
      restProvider,
      isConfirmed: () => confirmed,
      metrics,
      log,
      wait: async (ms: number) => void waited.push(ms),
      onMore,
    } as unknown as DeuroFrankencoinAccountsDependencies);
  });

  it('has its interval only as the safety net', () => {
    expect([job.name, job.intervalMs]).toEqual(['evm.Ethereum.deuro-frankencoin-accounts', 60_000]);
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

  it('reads every open wallet with each head, however many there are, and asks nothing when none is left', async () => {
    open = Array.from({ length: ADDRESSES_PER_READ + 1 }, (_, index) => addressOf(index + 1));
    await job.run();
    expect(provider.read).toHaveBeenCalledTimes(2);
    expect([...stored.keys()]).toEqual(open);
    await job.run();
    expect(provider.read).toHaveBeenCalledTimes(2);
    nextHead();
    job.eventRaised();
    await job.run();
    expect([...stored.values()].every(({ height }) => height === 101)).toBe(true);
    expect(restProvider.read).not.toHaveBeenCalled();
    expect(log.entries).toEqual([]);
  });

  it('reads one batch of the other wallets a run, asks for the next one, and begins again at the end', async () => {
    others = Array.from({ length: ADDRESSES_PER_READ + 1 }, (_, index) => addressOf(index + 1));
    // One that cannot be read holds nothing up.
    broken = new Set([others[0]]);
    await job.run();
    expect([stored.size, onMore.mock.calls.length]).toEqual([ADDRESSES_PER_READ - 1, 1]);
    await job.run();
    expect([stored.size, onMore.mock.calls.length]).toEqual([ADDRESSES_PER_READ, 1]);
    broken.clear();
    await job.run();
    expect(stored.size).toBe(ADDRESSES_PER_READ + 1);
    expect([restProvider.read.mock.calls.length, provider.read.mock.calls.length]).toEqual([3, 0]);
  });

  it('stores nothing of a node that is behind the head, and asks it again after a moment', async () => {
    open = [A];
    block = blockAt(99);
    provider.read
      .mockImplementationOnce(provider.read.getMockImplementation())
      .mockImplementationOnce(async (...call) => {
        block = head;
        return provider.read.getMockImplementation()(...call);
      });
    await job.run();
    expect(waited).toEqual([NODE_BEHIND_PAUSES_MS[0]]);
    expect(stored.get(A).height).toBe(100);
  });

  it('gives up on such a node until the next head, and calls no event missed for it', async () => {
    await job.run();
    open = [A];
    job.eventRaised();
    block = blockAt(99);
    await job.run();
    expect(waited).toEqual([...NODE_BEHIND_PAUSES_MS]);
    expect(stored.size).toBe(0);
    block = head;
    await job.run();
    expect(stored.size).toBe(1);
    expect(log.messages()).not.toContain('evm account state event missed');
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

  it('ends without a failure when the budget is used up', async () => {
    open = [A];
    provider.read.mockRejectedValueOnce(new EvmBudgetUsedUp('no budget'));
    await job.run();
    expect(stored.size).toBe(0);
    expect(metrics.render()).toContain('wallet_sync_evm_budget_stops_total');
  });

  it('keeps the state of an address that cannot be read, stores the others, and says how many failed', async () => {
    open = [A, B];
    await job.run();
    nextHead();
    broken.add(A);
    job.eventRaised();
    await job.run();
    expect([A, B].map((address) => stored.get(address).height)).toEqual([100, 101]);
    const fields = { job: 'evm.Ethereum.deuro-frankencoin-accounts', addresses: 1 };
    expect(log.entries).toEqual([{ level: 'warn', message: 'evm account state not readable', fields }]);
    // The next interval finds the address again: no event was lost.
    await job.run();
    expect(log.messages()).not.toContain('evm account state event missed');
  });

  it('says when it finds an open wallet to read although no event came', async () => {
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
    // The interval finds the wallet before the notification arrives.
    provider.read.mockImplementationOnce(async (...call) => {
      job.eventRaised();
      return provider.read.getMockImplementation()(...call);
    });
    await job.run();
    open = [A, B];
    await job.run();
    expect(log.entries).toEqual([]);
  });

  describe('lets a reload end', () => {
    it('once the address of the account that asked is read, also when its wallet is not open', async () => {
      reloads = [
        { key: '1', address: A },
        { key: '2', address: A },
        { key: '3', address: null },
        { key: '4', address: B },
      ];
      broken.add(B);
      // The key 5 is done or was replaced meanwhile: ending it again changes nothing.
      expect(await job.reload(['1', '2', '3', '4', '5'])).toEqual(['1', '2', '3', '5']);
      expect([...stored.keys()]).toEqual([A]);
      expect(provider.read).toHaveBeenCalledTimes(1);
    });

    it('at once when no account that asked has an address', async () => {
      reloads = [{ key: '1', address: null }];
      expect(await job.reload(['1'])).toEqual(['1']);
      expect(provider.read).not.toHaveBeenCalled();
    });

    it('not while no head is stored, the node is behind or the budget is used up', async () => {
      reloads = [{ key: '1', address: A }];
      head = null;
      expect(await job.reload(['1'])).toEqual([]);
      head = blockAt(101);
      expect(await job.reload(['1'])).toEqual([]);
      head = block;
      provider.read.mockRejectedValueOnce(new EvmBudgetUsedUp('no budget'));
      expect(await job.reload(['1'])).toEqual([]);
      expect(await job.reload(['1'])).toEqual(['1']);
    });

    it('not when the provider does not answer: the run that wanted to end it fails', async () => {
      reloads = [{ key: '1', address: A }];
      provider.read.mockRejectedValueOnce(new EvmProviderUnavailable('no answer'));
      await expect(job.reload(['1'])).rejects.toThrow('no answer');
      expect(stored.size).toBe(0);
    });

    it('in parts when many accounts asked', async () => {
      reloads = Array.from({ length: ADDRESSES_PER_READ + 1 }, (_, index) => ({
        key: String(index),
        address: addressOf(index + 1),
      }));
      const keys = reloads.map(({ key }) => key);
      expect(await job.reload(keys)).toEqual(keys);
      expect(provider.read).toHaveBeenCalledTimes(2);
    });
  });
});

describe('the state per address in the simulator', () => {
  it('is that of an address without a position, on Ethereum only', async () => {
    const { simulator, provider } = await startSimulator();
    try {
      const { address } = new TestKey(1);
      const { block, states } = await readAccountStates(provider('Ethereum'), [address]);
      const none = { saved: 0n, ticks: 0n, accruedInterest: 0n, claimableInterest: 0n, nonCompounding: false };
      expect(states).toEqual([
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
      expect((await readAccountStates(provider('Base'), [address])).states).toEqual([]);
    } finally {
      await simulator.close();
    }
  });

  it('has the contracts of the feature, which the simulator may not import', () => {
    const read = Object.entries(CONTRACTS).filter(([name]) => name !== 'wfps');
    expect(Object.keys(ACCOUNT_VIEWS).sort()).toEqual(read.map(([, { address }]) => address.toLowerCase()).sort());
  });
});
