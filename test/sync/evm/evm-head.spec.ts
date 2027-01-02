import type { EvmSimulator } from '../../../simulators/evm/server';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { EvmHeadJob, LINK_HOPS } from '../../../src/sync/evm/evm-head.job';
import { EvmHeadSubscription } from '../../../src/sync/evm/evm-head-subscription';
import {
  EvmBlock,
  EvmBlockUnknown,
  EvmFeeData,
  EvmHeadListener,
  EvmProvider,
  EvmProviderUnavailable,
} from '../../../src/sync/evm/evm-provider';
import type { EvmCheckpoint, EvmStore } from '../../../src/sync/evm/evm-store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { startSimulator } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';

const NETWORK = EVM_NETWORKS.Optimism;
/** The part of the subscription that says a request of a user was notified, as each of these runs is woken by one. */
const NOTIFIED = { takeAsked: () => true, foundRequest: () => undefined };

/** `EvmStore` in memory: the rules of its SQL are tested in evm-store.db-spec.ts. */
class MemoryStore implements Pick<EvmStore, keyof EvmStore> {
  readonly blocks = new Map<number, Hex>();
  head: (EvmBlock & { syncedAt: Date }) | null = null;
  fees: (EvmFeeData & { transferL1Fee: bigint }) | null = null;
  changes: { forkHeight: number | null; anchor: EvmBlock | null }[] = [];
  /** For each stored head whether the hashes lead down to the block its reorg ends at. */
  proven: boolean[] = [];
  /** For each stored head the time after which the provider was asked for it, null for one it only told. */
  checked: (string | null)[] = [];
  /** A user asked, and no head answers that yet. */
  isWaiting = false;
  private asks = 0;
  pruned = 0;
  /** Every checkpoint is as old as the pruning needs, so only what it keeps whatever its age stays. */
  isAged = false;
  private unlinked: number | null = null;

  constructor(private readonly now: () => number) {}

  async unlinkedHeight() {
    return this.unlinked;
  }

  async waitingRequests() {
    this.asks += 1;
    return { now: `time ${this.asks}`, isWaiting: this.isWaiting };
  }

  async syncedAt() {
    return this.head?.syncedAt ?? null;
  }

  async newestCheckpoint() {
    return (await this.checkpoints())[0] ?? null;
  }

  async checkpoints(): Promise<EvmCheckpoint[]> {
    return [...this.blocks].map(([height, hash]) => ({ height, hash })).sort((a, b) => b.height - a.height);
  }

  async saveHead(
    _network: string,
    chainId: bigint,
    head: EvmBlock,
    { checkedAt, unlinkedTo, isProven, ...change }: Parameters<EvmStore['saveHead']>[3],
  ) {
    this.proven.push(isProven);
    expect(chainId).toBe(NETWORK.simulatedChainId);
    this.unlinked = unlinkedTo ?? null;
    this.changes.push(change);
    this.checked.push(checkedAt);
    for (const height of [...this.blocks.keys()]) {
      if (change.forkHeight !== null && height > change.forkHeight) {
        this.blocks.delete(height);
      }
    }
    for (const block of [change.anchor, head]) {
      if (block) {
        this.blocks.set(block.height, block.hash);
      }
    }
    this.head = { ...head, syncedAt: new Date(this.now()) };
  }

  async pruneCheckpoints(_network: string, confirmations: number) {
    expect(confirmations).toBe(30);
    this.pruned += 1;
    const heights = [...this.blocks.keys()];
    const kept = Math.max(...heights.filter((height) => height <= Math.max(...heights) - confirmations));
    for (const height of this.isAged ? heights.filter((each) => each < kept) : []) {
      this.blocks.delete(height);
    }
  }

  async saveFees(_network: string, fees: EvmFeeData, transferL1Fee: bigint) {
    this.fees = { ...fees, transferL1Fee };
  }
}

describe('the head job of an EVM network', () => {
  let simulator: EvmSimulator;
  let provider: EvmProvider;
  let store: MemoryStore;
  let job: EvmHeadJob;
  let metrics: SyncMetrics;
  let log: MemoryLogger;
  let now: number;

  beforeEach(async () => {
    const started = await startSimulator();
    simulator = started.simulator;
    provider = started.provider('Optimism');
    now = chain().block(chain().height()).time * 1000;
    store = new MemoryStore(() => now);
    metrics = new SyncMetrics();
    log = new MemoryLogger();
    job = jobWith(provider);
  });

  afterEach(() => simulator.close());

  const chain = () => simulator.chain('Optimism');

  function jobWith(source: EvmProvider, confirmChain = async () => undefined) {
    return new EvmHeadJob({
      network: NETWORK,
      chainId: NETWORK.simulatedChainId,
      provider: source,
      store: store as unknown as EvmStore,
      confirmChain,
      metrics,
      log,
      now: () => now,
    });
  }

  /** The provider with another answer for the newest block: a node that is behind. */
  const lagging = (height: number): EvmProvider =>
    Object.assign(Object.create(provider), {
      block: (at: 'latest' | number) =>
        at === 'latest' || at <= height ? provider.block(at === 'latest' ? height : at) : null,
    });

  it('is named after its network and runs every 15 s', () => {
    expect(job).toMatchObject({ name: 'evm.Optimism.head', intervalMs: 15_000 });
  });

  it('stores the head with its checkpoint, one of confirmed depth, and the fees', async () => {
    now += 7_000;
    expect(await job.run()).toEqual({ lagSeconds: 7 });
    const height = chain().height();
    expect(store.head).toMatchObject({ height, hash: chain().block(height).hash });
    expect([...store.blocks.keys()]).toEqual([height - 30, height]);
    expect(store.fees).toMatchObject(await provider.fees());
    expect(store.fees.transferL1Fee).toBe(await provider.l1DataFee(120, 21_000n));
    expect(store.pruned).toBe(1);
    expect(metrics.get('wallet_sync_evm_head_height', { network: 'Optimism' })).toBe(height);
    chain().mine(8);
    // The clock of the job is behind the block: the lag is never negative.
    expect(await job.run()).toEqual({ lagSeconds: 0 });
    expect(store.changes.at(-1)).toEqual({ forkHeight: null, anchor: null });
    expect(store.blocks.size).toBe(3);
    expect(await job.run()).toEqual({ lagSeconds: 0 });
    expect(store.blocks.size).toBe(3);
  });

  it('asks nothing before the chain id is confirmed', async () => {
    const guarded = jobWith(provider, async () => {
      throw new Error('not confirmed');
    });
    await expect(guarded.run()).rejects.toThrow('not confirmed');
    expect(simulator.requests).toEqual([]);
    expect(store.head).toBeNull();
  });

  it.each([1, 3, 5, 12, 27])('ends a reorg of %i blocks at the last checkpoint that holds', async (depth) => {
    for (let run = 0; run < 15; run += 1) {
      await job.run();
      chain().mine(2);
    }
    const before = [...store.blocks.keys()];
    await job.run();
    chain().reorg(depth);
    await job.run();
    const height = chain().height();
    const fork = Math.max(...before.filter((at) => at <= height - depth));
    expect(store.changes.at(-1)).toEqual({ forkHeight: fork, anchor: null });
    expect([...store.blocks.keys()].sort((a, b) => a - b)).toEqual([...before.filter((at) => at <= fork), height]);
    for (const [at, hash] of store.blocks) {
      expect(hash).toBe(chain().block(at).hash);
    }
    expect(metrics.get('wallet_sync_evm_reorgs_total', { network: 'Optimism' })).toBe(1);
    expect(log.messages('warn')).toEqual(['evm reorg']);
  });

  it('finds the end of a deep reorg with few requests', async () => {
    for (let run = 0; run < 200; run += 1) {
      const height = chain().height();
      store.blocks.set(height, chain().block(height).hash);
      chain().mine(1);
    }
    chain().reorg(150);
    const asked = simulator.requests.length;
    await job.run();
    expect(store.changes.at(-1).forkHeight).toBe(chain().height() - 150);
    const blocks = simulator.requests.slice(asked).filter((request) => request.method === 'eth_getBlockByNumber');
    expect(blocks.length).toBeLessThan(20);
  });

  it('survives a reorg of the very first head', async () => {
    await job.run();
    chain().reorg(1);
    await job.run();
    expect(store.changes.at(-1).forkHeight).toBe(chain().height() - 30);
  });

  it('stores the first head only with its checkpoint of confirmed depth', async () => {
    const height = chain().height();
    const without = Object.assign(Object.create(provider), {
      block: async (at: 'latest' | number) => (at === height - 30 ? null : provider.block(at)),
    });
    await expect(jobWith(without).run()).rejects.toThrow('Optimism: the provider has no block of confirmed depth');
    expect({ head: store.head, blocks: store.blocks.size, fees: store.fees }).toEqual({
      head: null,
      blocks: 0,
      fees: null,
    });
    await job.run();
    expect([...store.blocks.keys()]).toEqual([height - 30, height]);
    chain().reorg(1);
    await job.run();
    expect(store.changes.at(-1).forkHeight).toBe(height - 30);
  });

  it('fails and changes nothing when no checkpoint is on the chain', async () => {
    await job.run();
    chain().reorg(31);
    const before = { head: store.head, blocks: new Map(store.blocks), fees: store.fees };
    await expect(job.run()).rejects.toThrow('Optimism: no stored block is on the chain of the provider');
    expect({ head: store.head, blocks: store.blocks, fees: store.fees }).toEqual(before);
  });

  it('changes nothing for a node that is behind, and fails once the head is stale', async () => {
    chain().mine(5);
    await job.run();
    const before = { head: store.head, blocks: new Map(store.blocks) };
    const behind = jobWith(lagging(chain().height() - 3));
    now += 60_000;
    await behind.run();
    expect({ head: store.head, blocks: store.blocks }).toEqual(before);
    now += 1;
    await expect(behind.run()).rejects.toThrow('Optimism: the provider is behind the stored head');
    expect({ head: store.head, blocks: store.blocks }).toEqual(before);
    store.head = null;
    await expect(behind.run()).rejects.toThrow('is behind');
  });

  it('keeps the fees and their time when a node that is behind answers', async () => {
    chain().mine(5);
    await job.run();
    const height = chain().height();
    const { fees, head } = store;
    const saveFees = jest.spyOn(store, 'saveFees');
    // The fees say that they are new enough: the checkpoint alone tells that the head is not.
    const oldFees = { fees: async () => ({ baseFee: 1n, slow: 1n, normal: 1n, fast: 1n, height: height + 2 }) };
    await jobWith(Object.assign(lagging(height - 3), oldFees)).run();
    // The newest block comes from a node that is ahead, the block of the last checkpoint from one that is behind.
    chain().mine(2);
    const mixed = {
      ...oldFees,
      block: async (at: 'latest' | number) => (at === height ? null : provider.block(at)),
    };
    await jobWith(Object.assign(Object.create(provider), mixed)).run();
    expect(saveFees).not.toHaveBeenCalled();
    expect(store.fees).toBe(fees);
    expect(store.head).toBe(head);
    await job.run();
    expect(saveFees).toHaveBeenCalledTimes(1);
    expect(store.fees).toMatchObject(await provider.fees());
  });

  it.each(['fees', 'l1DataFee'] as const)(
    'asks again shortly when the node that answers the %s does not have the head yet, and stores no older ones',
    async (read) => {
      const waited: number[] = [];
      let refusals = 2;
      const behind = Object.assign(Object.create(provider), {
        fees: async () => {
          const fees = await provider.fees();
          return read === 'fees' && refusals-- > 0 ? { ...fees, baseFee: 1n, height: fees.height - 1 } : fees;
        },
        l1DataFee: async (...args: Parameters<EvmProvider['l1DataFee']>) => {
          if (read === 'l1DataFee' && refusals-- > 0) {
            throw new EvmBlockUnknown('Optimism eth_call: error -32000');
          }
          return provider.l1DataFee(...args);
        },
      });
      const run = () =>
        new EvmHeadJob({
          network: NETWORK,
          chainId: NETWORK.simulatedChainId,
          provider: behind,
          store: store as unknown as EvmStore,
          confirmChain: async () => undefined,
          metrics,
          log,
          now: () => now,
          wait: async (ms) => void waited.push(ms),
        }).run();
      await run();
      expect(waited).toEqual([100, 250]);
      expect(store.fees).toMatchObject(await provider.fees());
      expect(log.entries).toEqual([]);

      const { fees } = store;
      chain().mine(1);
      refusals = Infinity;
      waited.length = 0;
      await run();
      expect(waited).toEqual([100, 250, 500]);
      expect(store.head.height).toBe(chain().height());
      expect(store.fees).toBe(fees);
      expect(log.entries).toEqual([
        {
          level: 'warn',
          message: 'evm fees not stored',
          fields: { network: 'Optimism', height: chain().height() },
        },
      ]);
    },
  );

  it('reads the L1 data fee at the head it stores', async () => {
    await job.run();
    const calls = simulator.requests.filter(({ method }) => method === 'eth_call');
    expect(calls.map(({ params }) => params[1])).toEqual([{ blockHash: store.head.hash, requireCanonical: true }]);
  });

  it('fails without a newest block', async () => {
    const empty = Object.assign(Object.create(provider), { block: async () => null });
    await expect(jobWith(empty).run()).rejects.toThrow('has no newest block');
  });

  it('says that a head is stored, before it asks for the fees, and nothing for a node that is behind', async () => {
    const stored: { height: number; fees: boolean }[] = [];
    const telling = (source: EvmProvider) =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: source,
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        onHead: (height) => {
          expect(height).toBe(store.head.height);
          stored.push({ height, fees: store.fees !== null });
        },
        metrics,
        log,
        now: () => now,
      });
    const height = chain().height();
    await telling(provider).run();
    expect(stored).toEqual([{ height, fees: false }]);
    await telling(lagging(height - 3)).run();
    expect(stored).toHaveLength(1);
    chain().mine(2);
    await telling(provider).run();
    expect(stored.slice(1)).toEqual([{ height: height + 2, fees: true }]);
  });

  it('takes the block it was told of without asking for the newest, and reports a new one it was not told of', async () => {
    let told: EvmBlock | null = null;
    const found = jest.fn();
    const take = () => {
      const head = told;
      told = null;
      return head;
    };
    const run = () =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider,
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads: { ...NOTIFIED, take, found, askAgain: jest.fn() },
        metrics,
        log,
        now: () => now,
      }).run();
    const first = chain().height();
    await run();
    const block = (height: number) => expect.objectContaining({ height, hash: chain().block(height).hash });
    expect(found.mock.calls).toEqual([[block(first)]]);
    // The same block again is no news.
    await run();
    expect(found).toHaveBeenCalledTimes(1);
    chain().mine(3);
    told = await provider.block(first + 2);
    const asked = simulator.requests.length;
    await run();
    expect(store.head).toMatchObject({ height: first + 2, hash: chain().block(first + 2).hash });
    expect(found).toHaveBeenCalledTimes(1);
    const latest = simulator.requests
      .slice(asked)
      .filter(({ method, params }) => method === 'eth_getBlockByNumber' && params[0] === 'latest');
    expect(latest).toEqual([]);
    await run();
    expect(found.mock.calls.slice(1)).toEqual([[block(first + 3)]]);
    // Another block of the same height is one, too.
    chain().reorg(1);
    expect(chain().height()).toBe(first + 3);
    await run();
    expect(found.mock.calls.slice(2)).toEqual([[block(first + 3)]]);
  });

  it('asks the provider itself for a waiting request, also when it was told of a block, and says since when', async () => {
    const run = (told: EvmBlock | null, source = provider) =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: source,
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads: { ...NOTIFIED, take: () => told, found: jest.fn(), askAgain: jest.fn() },
        metrics,
        log,
        now: () => now,
      }).run();
    const first = chain().height();
    await run(null);
    chain().mine(1);
    // Nobody waits: the told block is enough, and answers no later request.
    await run(await provider.block(first + 1));
    expect(store.checked).toEqual(['time 1', null]);
    store.isWaiting = true;
    const old = await provider.block(first + 1);
    chain().mine(1);
    await run(old);
    expect(store.head.height).toBe(first + 2);
    expect(store.checked.at(-1)).toBe('time 3');
    // The told block is the newest one: the answer confirms it.
    await run(await provider.block(first + 2));
    expect(store.checked.at(-1)).toBe('time 4');
    // A node that is behind the told block confirms nothing, so the request goes on waiting.
    chain().mine(1);
    const lagged = Object.assign(Object.create(provider), {
      block: (at: 'latest' | number) => provider.block(at === 'latest' ? first + 2 : at),
    });
    await run(await provider.block(first + 3), lagged);
    expect(store.head.height).toBe(first + 3);
    expect(store.checked.at(-1)).toBeNull();
  });

  describe('a told block while a request waits', () => {
    let told: EvmBlock | null;
    let waited: number[];
    const askAgain = jest.fn();
    const onHead = jest.fn();

    beforeEach(async () => {
      await job.run();
      told = null;
      waited = [];
      askAgain.mockClear();
      onHead.mockClear();
      store.isWaiting = true;
    });

    /** A job whose provider answers this for its newest block. */
    const asking = (latest: () => Promise<EvmBlock | null>) =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: Object.assign(Object.create(provider), {
          block: (at: 'latest' | number) => (at === 'latest' ? latest() : provider.block(at)),
        }),
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads: {
          ...NOTIFIED,
          take: () => {
            const head = told;
            told = null;
            return head;
          },
          found: jest.fn(),
          askAgain,
        },
        onHead,
        metrics,
        log,
        now: () => now,
        wait: async (ms) => void waited.push(ms),
      });
    const failures = () => metrics.get('wallet_sync_evm_reload_head_failures_total', { network: 'Optimism' });

    it('is stored and told when the newest one cannot be asked for, and the request is answered later', async () => {
      const error = new EvmProviderUnavailable('Optimism eth_getBlockByNumber: no answer');
      let isDown = true;
      const storedFirst: number[] = [];
      const run = asking(async () => {
        storedFirst.push(store.head.height);
        if (isDown) {
          throw error;
        }
        return provider.block('latest');
      });
      chain().mine(1);
      const height = chain().height();
      told = await provider.block(height);
      await run.run();
      // It did not even wait for the failure, which can take the whole time limit of a request.
      expect(storedFirst).toEqual([height]);
      expect(store.head).toMatchObject({ height, hash: chain().block(height).hash });
      expect(onHead).toHaveBeenCalledTimes(1);
      expect(store.checked).toEqual(['time 1', null]);
      expect(store.fees).toMatchObject(await provider.fees());
      expect(failures()).toBe(1);
      expect(log.entries).toEqual([
        { level: 'warn', message: 'evm newest block not answered', fields: { network: 'Optimism', height, error } },
      ]);
      // No event comes: the pause alone brings the next runs, and it grows.
      await expect(run.run()).rejects.toThrow(error);
      expect(askAgain.mock.calls).toEqual([[1_000], [2_000]]);
      expect(store.checked).toHaveLength(2);

      isDown = false;
      await run.run();
      expect(store.checked).toEqual(['time 1', null, 'time 4']);
      expect(onHead).toHaveBeenCalledTimes(2);
      expect(askAgain).toHaveBeenCalledTimes(2);
      // The next failure begins with the short pause again, and the pause never exceeds the interval.
      isDown = true;
      for (let count = 0; count < 6; count += 1) {
        await expect(run.run()).rejects.toThrow(error);
      }
      expect(askAgain.mock.calls.slice(2).flat()).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);
    });

    it('stays when a node still names the block it replaced, and answers the request once the two agree', async () => {
      const height = chain().height();
      let replaced = await provider.block(height);
      let stale = 2;
      const run = asking(async () => (stale-- > 0 ? replaced : provider.block('latest')));
      chain().reorg(1);
      told = await provider.block(height);
      await run.run();
      expect(waited).toEqual([100, 250]);
      expect(store.head.hash).toBe(chain().block(height).hash);
      expect(store.checked.slice(1)).toEqual([null, 'time 2']);
      expect(askAgain).not.toHaveBeenCalled();

      replaced = await provider.block(height);
      stale = Infinity;
      chain().reorg(1);
      told = await provider.block(height);
      await run.run();
      expect(waited.slice(2)).toEqual([100, 250, 500]);
      expect(store.head.hash).toBe(chain().block(height).hash);
      expect(store.checked.slice(3)).toEqual([null]);
      expect(askAgain.mock.calls).toEqual([[1_000]]);
      expect(log.entries.at(-1)).toEqual({
        level: 'warn',
        message: 'evm newest block differs from the told one',
        fields: { network: 'Optimism', height },
      });
      expect(failures()).toBeUndefined();
    });

    it('fails without a told block and without a subscription as before', async () => {
      const without = Object.assign(Object.create(provider), { block: async () => null });
      await expect(jobWith(without).run()).rejects.toThrow('has no newest block');
      expect(store.checked).toHaveLength(1);
    });
  });

  describe('a waiting request on each way out of a run', () => {
    const askAgain = jest.fn();
    let told: EvmBlock | null;
    let height: number;

    beforeEach(async () => {
      chain().mine(5);
      await job.run();
      height = chain().height();
      told = null;
      askAgain.mockClear();
      store.isWaiting = true;
    });

    /** A job with a subscription, whose provider answers with `source` where that names a method. */
    const waiting = (source: object = {}, confirmChain = async () => undefined) =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: Object.assign(Object.create(provider), source),
        store: store as unknown as EvmStore,
        confirmChain,
        heads: {
          ...NOTIFIED,
          take: () => {
            const head = told;
            told = null;
            return head;
          },
          found: jest.fn(),
          askAgain,
        },
        metrics,
        log,
        now: () => now,
        wait: async () => undefined,
      });
    /** The times of the heads that answer requests: those the provider was asked for. */
    const answers = () => store.checked.filter((time) => time !== null);

    it('is answered by a new head and by the same head, and nothing is asked again', async () => {
      const run = waiting();
      chain().mine(1);
      await run.run();
      expect(store.head.height).toBe(height + 1);
      expect(answers()).toEqual(['time 1', 'time 2']);
      await run.run();
      expect(store.head.height).toBe(height + 1);
      expect(answers()).toEqual(['time 1', 'time 2', 'time 3']);
      expect(askAgain).not.toHaveBeenCalled();
    });

    it('is asked for again after a growing pause while the node names a block below the stored one, and answered by the first head that is not', async () => {
      let isBehind = true;
      const run = waiting({
        block: (at: 'latest' | number) => (isBehind ? lagging(height - 3) : provider).block(at),
      });
      const { head } = store;
      await run.run();
      await run.run();
      await run.run();
      expect(askAgain.mock.calls).toEqual([[1_000], [2_000], [4_000]]);
      expect(store.head).toBe(head);
      expect(answers()).toEqual(['time 1']);

      isBehind = false;
      await run.run();
      expect(answers()).toEqual(['time 1', 'time 5']);
      expect(askAgain).toHaveBeenCalledTimes(3);
      // The next request begins with the short pause again.
      isBehind = true;
      await run.run();
      expect(askAgain.mock.calls.slice(3)).toEqual([[1_000]]);
    });

    type Unanswered = { run: EvmHeadJob; error: string | null };
    const unanswered: [string, () => Unanswered | Promise<Unanswered>][] = [
      [
        'the node does not answer',
        () => ({
          run: waiting({
            block: async (at: 'latest' | number) => {
              if (at === 'latest') {
                throw new EvmProviderUnavailable('Optimism eth_getBlockByNumber: no answer');
              }
              return provider.block(at);
            },
          }),
          error: 'no answer',
        }),
      ],
      [
        'the provider has no newest block',
        () => ({ run: waiting({ block: async () => null }), error: 'has no newest block' }),
      ],
      [
        'the node is behind the stored head for so long that it is stale',
        () => {
          now += 60_001;
          return { run: waiting(lagging(height - 3)), error: 'is behind the stored head' };
        },
      ],
      [
        'the node that names a newer block lacks the stored one',
        () => {
          chain().mine(2);
          return {
            run: waiting({ block: async (at: 'latest' | number) => (at === height ? null : provider.block(at)) }),
            error: null,
          };
        },
      ],
      [
        'the node lacks the block of confirmed depth below the first head',
        () => {
          store.blocks.clear();
          return {
            run: waiting({ block: async (at: 'latest' | number) => (at === height - 30 ? null : provider.block(at)) }),
            error: 'has no block of confirmed depth',
          };
        },
      ],
      [
        'no checkpoint is on the chain of the provider',
        () => {
          chain().reorg(31);
          return { run: waiting(), error: 'no stored block is on the chain' };
        },
      ],
      [
        'the head cannot be stored',
        () => {
          chain().mine(1);
          jest.spyOn(store, 'saveHead').mockRejectedValue(new Error('no database'));
          return { run: waiting(), error: 'no database' };
        },
      ],
      [
        'the chain id is not confirmed',
        () => ({
          run: waiting({}, async () => {
            throw new Error('not confirmed');
          }),
          error: 'not confirmed',
        }),
      ],
      [
        'the requests cannot be read, which counts as one that waits',
        () => {
          store.isWaiting = false;
          jest.spyOn(store, 'waitingRequests').mockRejectedValue(new Error('no database'));
          return { run: waiting(), error: 'no database' };
        },
      ],
      [
        'a node that is behind confirms a late told block below the stored one',
        async () => {
          told = await provider.block(height - 1);
          return { run: waiting(lagging(height - 1)), error: null };
        },
      ],
      [
        'the node is behind the told block',
        async () => {
          chain().mine(1);
          told = await provider.block(height + 1);
          return { run: waiting(lagging(height)), error: null };
        },
      ],
    ];

    it.each(unanswered)('is asked for again, and answered by no head, when %s', async (_name, build) => {
      const { run, error } = await build();
      if (error === null) {
        await run.run();
      } else {
        await expect(run.run()).rejects.toThrow(error);
      }
      expect(askAgain.mock.calls).toEqual([[1_000]]);
      expect(answers()).toEqual(['time 1']);
      // Nothing changed for the next run, which the pause alone starts: it answers nothing either, and the pause grows.
      await run.run().catch(() => undefined);
      expect(askAgain.mock.calls).toEqual([[1_000], [2_000]]);
      expect(answers()).toEqual(['time 1']);
    });

    it('is reported once when no notification told of it, at an unchanged head, and not while its notification is known', async () => {
      const foundRequest = jest.fn();
      let isNotified = false;
      let isBehind = false;
      const run = new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: Object.assign(Object.create(provider), {
          block: (at: 'latest' | number) => (isBehind ? lagging(height - 3) : provider).block(at),
        }),
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads: { take: () => null, found: jest.fn(), askAgain, takeAsked: () => isNotified, foundRequest },
        metrics,
        log,
        now: () => now,
      });
      const { head } = store;
      // The interval starts the run: no block came and no notification. It answers the request, and says what it found.
      await run.run();
      expect(store.head).toMatchObject({ height: head.height, hash: head.hash });
      expect(answers()).toEqual(['time 1', 'time 2']);
      expect(foundRequest).toHaveBeenCalledTimes(1);
      // Nobody waits: nothing to report.
      store.isWaiting = false;
      await run.run();
      expect(foundRequest).toHaveBeenCalledTimes(1);
      // The next request without a notification is another loss, reported once however often the run asks again for it.
      store.isWaiting = true;
      isBehind = true;
      await run.run();
      await run.run();
      await run.run();
      expect(foundRequest).toHaveBeenCalledTimes(2);
      expect(askAgain).toHaveBeenCalledTimes(3);
      isBehind = false;
      await run.run();
      expect(foundRequest).toHaveBeenCalledTimes(2);
      // A request whose notification came is none.
      isNotified = true;
      await run.run();
      await run.run();
      expect(foundRequest).toHaveBeenCalledTimes(2);
    });

    it('is not asked for again once a head answered it, though the run fails after that', async () => {
      chain().mine(1);
      const run = waiting({
        fees: async () => {
          throw new Error('no fees');
        },
      });
      await expect(run.run()).rejects.toThrow('no fees');
      expect(answers()).toEqual(['time 1', 'time 2']);
      expect(askAgain).not.toHaveBeenCalled();
    });

    it('asks nothing again when no request waits, whether the node is behind or the run fails', async () => {
      store.isWaiting = false;
      await waiting(lagging(height - 3)).run();
      await expect(waiting({ block: async () => null }).run()).rejects.toThrow('has no newest block');
      chain().mine(1);
      told = await provider.block(height + 1);
      await waiting(lagging(height)).run();
      expect(store.head.height).toBe(height + 1);
      expect(askAgain).not.toHaveBeenCalled();
    });
  });

  it('stores a block mined while the subscription was down with its opening, though an older one was still pending', async () => {
    let listener: EvmHeadListener;
    const wakes: number[] = [];
    const heads = new EvmHeadSubscription(
      {
        network: NETWORK.id,
        provider: { subscribeHeads: (added) => ((listener = added), () => undefined) },
        wake: () => wakes.push(1),
        metrics,
        log,
      },
      { minBackoffMs: 1, maxBackoffMs: 1 },
    );
    const run = () =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider,
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads,
        metrics,
        log,
        now: () => now,
      }).run();
    try {
      heads.start();
      listener.onOpen();
      await run();
      chain().mine(1);
      const before = listener;
      // Told, but the connection breaks before a run takes it.
      before.onHead(await provider.block('latest'));
      before.onEnd(new EvmProviderUnavailable('Optimism eth_subscribe: connection closed'));
      chain().mine(1);
      await pollUntil(() => listener !== before);
      listener.onOpen();
      // The one wake-up of the opening is all there is: no further event comes.
      await pollUntil(() => wakes.length >= 2);
      await run();
      expect(store.head.height).toBe(chain().height());
    } finally {
      heads.stop();
    }
  });

  it('asks a node that lacks the stored block again shortly for a told head, and logs one it had to drop', async () => {
    const waited: number[] = [];
    const wait = async (ms: number) => void waited.push(ms);
    const run = (told: EvmBlock, source: EvmProvider, waits?: typeof wait) =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: source,
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads: { ...NOTIFIED, take: () => told, found: jest.fn(), askAgain: jest.fn() },
        metrics,
        log,
        now: () => now,
        wait: waits,
      }).run();
    await job.run();
    const first = chain().height();
    chain().mine(1);
    let missing = 1;
    const behind = Object.assign(Object.create(provider), {
      block: async (at: 'latest' | number) => (at === first && missing-- > 0 ? null : provider.block(at)),
    });
    // Once with the real pause.
    await run(await provider.block(first + 1), behind);
    expect(store.head.height).toBe(first + 1);
    expect(log.entries).toEqual([]);

    chain().mine(1);
    await run(await provider.block(first + 2), lagging(first), wait);
    expect(store.head.height).toBe(first + 1);
    expect(waited).toEqual([100, 250, 500]);
    // A told block below the stored one: nothing to wait for, and no node is behind.
    await run(await provider.block(first), provider, wait);
    expect(waited).toHaveLength(3);
    expect(log.entries).toEqual([
      {
        level: 'warn',
        message: 'evm told head not stored',
        fields: { network: 'Optimism', height: first + 2, stored: first + 1 },
      },
    ]);
  });

  describe('two nodes of the provider that disagree', () => {
    let told: EvmBlock | null;
    /** The blocks a node that is behind still has: it answers a height from here on `lags`, and by its header on both. */
    let old: Map<number, EvmBlock>;
    let lags: 'never' | 'blocks' | 'both';
    let mixed: EvmHeadJob;
    const onHead = jest.fn();

    /** A new service on the same store. */
    const start = () => {
      const source = Object.assign(Object.create(provider), {
        block: async (at: 'latest' | number) =>
          (lags !== 'never' && at !== 'latest' && old.get(at)) || provider.block(at),
        header: async (at: number) => (lags === 'both' && old.get(at)) || provider.header(at),
      });
      return new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: source,
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads: {
          ...NOTIFIED,
          take: () => {
            const head = told;
            told = null;
            return head;
          },
          found: jest.fn(),
          askAgain: jest.fn(),
        },
        onHead,
        metrics,
        log,
        now: () => now,
        wait: async () => undefined,
      });
    };
    /** A reorg of this many blocks, which the node that is behind has not seen, then new blocks. */
    const reorg = async (depth: number, mined: number) => {
      const top = chain().height();
      for (let at = top - depth + 1; at <= top; at += 1) {
        old.set(at, await provider.block(at));
      }
      chain().reorg(depth);
      chain().mine(mined);
      return top;
    };
    const tell = async (height = chain().height()) => {
      told = await provider.block(height);
      await mixed.run();
    };
    const isOnChain = () =>
      expect([...store.blocks]).toEqual([...store.blocks.keys()].map((at) => [at, chain().block(at).hash]));

    beforeEach(async () => {
      told = null;
      old = new Map();
      lags = 'never';
      onHead.mockClear();
      mixed = start();
      for (let run = 0; run < 10; run += 1) {
        await tell();
        chain().mine(1);
      }
      await tell();
    });

    it.each([1, 3])('removes a checkpoint the parents of a new head contradict, %i blocks later', async (mined) => {
      const top = await reorg(1, mined);
      // By its height the node that is behind still says what is stored.
      lags = 'blocks';
      await tell();
      expect(store.changes.at(-1)).toEqual({ forkHeight: top - 1, anchor: null });
      expect(store.head.height).toBe(top + mined);
      expect(store.blocks.has(top)).toBe(false);
      isOnChain();
    });

    it('removes every one of them when two heads have the same height', async () => {
      const top = await reorg(3, 0);
      lags = 'blocks';
      await tell();
      expect(store.changes.at(-1)).toEqual({ forkHeight: top - 3, anchor: null });
      expect(store.head).toMatchObject({ height: top, hash: chain().block(top).hash });
      isOnChain();
    });

    it('takes no block from before a reorg for one: the parents lead to what is stored', async () => {
      await reorg(2, 1);
      await tell();
      const { length } = store.changes;
      const top = chain().height();
      chain().mine(1);
      old.set(top, old.values().next().value);
      lags = 'blocks';
      await tell();
      expect(store.changes.slice(length)).toEqual([{ forkHeight: null, anchor: null }]);
      isOnChain();
    });

    it('stores nothing while a parent is missing, and the head once it is there', async () => {
      const top = await reorg(2, 1);
      const before = new Map(store.blocks);
      const { length } = onHead.mock.calls;
      lags = 'both';
      await tell();
      expect(store.blocks).toEqual(before);
      expect(onHead).toHaveBeenCalledTimes(length);
      expect(log.messages('warn')).toEqual(['evm told head not stored']);
      lags = 'never';
      await tell();
      expect(store.changes.at(-1)).toEqual({ forkHeight: top - 2, anchor: null });
      isOnChain();
    });

    it('removes a checkpoint that was left below newer ones, with all above it, after a start', async () => {
      const top = chain().height();
      // As an earlier version of the service could leave it.
      store.blocks.set(top - 4, `0x${'ab'.repeat(32)}`);
      onHead.mockClear();
      mixed = start();
      await tell();
      expect(store.changes.at(-1)).toEqual({ forkHeight: top - 5, anchor: null });
      expect([top - 5, top - 4, top - 1, top].map((at) => store.blocks.has(at))).toEqual([true, false, false, true]);
      isOnChain();
      // Whoever reads the head is told again: what was decided above the fork is open.
      expect(onHead.mock.calls).toEqual([[top], [top]]);
      await tell();
      expect(metrics.get('wallet_sync_evm_reorgs_total', { network: 'Optimism' })).toBe(1);
    });

    it('goes on comparing below a deep reorg until every checkpoint is on the chain of the head', async () => {
      for (let run = 0; run < 200; run += 1) {
        chain().mine(1);
        store.blocks.set(chain().height(), chain().block(chain().height()).hash);
      }
      const top = await reorg(150, 1);
      // The node that is behind says of the lower blocks of the reorg that they are still there.
      [...old.keys()].filter((at) => at > top - 100).forEach((at) => old.delete(at));
      lags = 'blocks';
      await tell();
      expect(store.changes.at(-1).forkHeight).toBe(top - 100);
      lags = 'never';
      for (let run = 0; run < 5; run += 1) {
        await tell();
      }
      expect(store.changes.find(({ forkHeight }) => forkHeight === top - 150)).toBeDefined();
      isOnChain();
      // Then it is done, and a head costs no header anymore.
      const asked = simulator.requests.length;
      chain().mine(1);
      await tell();
      const headers = simulator.requests.slice(asked).filter(({ method }) => method === 'eth_getBlockByNumber');
      expect(headers.length).toBeLessThanOrEqual(2);
    });

    // A reorg took the last checkpoint, then no block came for longer than the parents are compared one by one.
    it.each([1_300, 5_000])(
      'removes a checkpoint a reorg took before a gap of %i blocks, though a node still names it by its height',
      async (gap) => {
        const top = await reorg(1, gap);
        const { hash } = old.get(top);
        lags = 'blocks';
        const fork = { forkHeight: top - 1, anchor: null as null };
        let runs = 0;
        while (store.changes.every(({ forkHeight }) => forkHeight === null) && runs < 10) {
          const asked = simulator.requests.length;
          await tell();
          runs += 1;
          // The head is stored at once, and a run asks for a bounded part of the way.
          expect(store.head.height).toBe(top + gap);
          expect(simulator.requests.length - asked).toBeLessThanOrEqual(20);
          if (runs === 1) {
            expect(store.blocks.get(top)).toBe(hash);
          }
        }
        expect(runs).toBeGreaterThan(1);
        expect(runs).toBeLessThanOrEqual(Math.ceil((gap / 250 + 1) / LINK_HOPS));
        expect(store.changes.at(-1)).toEqual(fork);
        expect(store.blocks.has(top)).toBe(false);
        await tell();
        isOnChain();
        // A way that is not finished is no failure.
        expect(log.messages('warn')).toEqual(['evm reorg']);
        // And then it is done.
        const { length } = store.changes;
        for (let run = 0; run < 3; run += 1) {
          chain().mine(1);
          await tell();
        }
        expect(store.changes.slice(length)).toEqual(Array(3).fill({ forkHeight: null, anchor: null }));
        expect(await store.unlinkedHeight()).toBeNull();
      },
    );

    it('goes on with it after a start, also once the heads above the gap have the confirmed depth', async () => {
      const top = await reorg(1, 5_000);
      lags = 'blocks';
      await tell();
      chain().mine(40);
      await tell();
      expect(store.blocks.has(top)).toBe(true);
      mixed = start();
      const { pruned } = store;
      await tell();
      // Nothing is pruned while one of them is not compared yet.
      expect(store.pruned).toBe(pruned);
      for (let run = 0; run < 8 && store.blocks.has(top); run += 1) {
        await tell();
      }
      expect(store.changes.at(-1)).toEqual({ forkHeight: top - 1, anchor: null });
      await tell();
      isOnChain();
    });

    // The first head left a checkpoint of confirmed depth; the two after it are gone, and the pruning is due all the time.
    it.each([
      ['in the same service', false],
      ['also when it starts again on the way', true],
    ])('ends at the only checkpoint left on the chain, however old it is, %s', async (_name, isStarted) => {
      const top = chain().height();
      const anchor = Math.min(...store.blocks.keys());
      [...store.blocks.keys()].filter((at) => at > anchor && at < top - 1).forEach((at) => store.blocks.delete(at));
      expect([...store.blocks.keys()]).toEqual([anchor, top - 1, top]);
      store.isAged = true;
      await reorg(2, 1_300);
      lags = 'blocks';
      const { pruned } = store;
      for (let run = 0; run < 12 && (run === 0 || (await store.unlinkedHeight()) !== null); run += 1) {
        mixed = isStarted && run === 1 ? start() : mixed;
        now += 15_000;
        await tell();
        expect(store.blocks.has(anchor) || store.pruned > pruned).toBe(true);
        chain().mine(1);
      }
      expect(await store.unlinkedHeight()).toBeNull();
      expect(store.changes.map(({ forkHeight }) => forkHeight)).toContain(anchor);
      expect([top - 1, top].map((at) => store.blocks.has(at))).toEqual([false, false]);
      isOnChain();
      // Then the pruning goes on.
      now += 15_000;
      await tell();
      expect(store.pruned).toBeGreaterThan(pruned);
    });

    it('takes every checkpoint of a reorg before a gap back, one part after the other', async () => {
      const top = await reorg(4, 1_300);
      lags = 'blocks';
      for (let run = 0; run < 12; run += 1) {
        await tell();
      }
      for (let at = top - 3; at <= top; at += 1) {
        expect(store.blocks.has(at)).toBe(false);
      }
      expect(store.blocks.has(top - 4)).toBe(true);
      isOnChain();
      expect(await store.unlinkedHeight()).toBeNull();
    });
  });

  describe('a told block after a reorg, while a node still answers the blocks it replaced', () => {
    let fork: number;
    let waited: number[];
    /** The blocks a node that is behind answers for their heights, and how often it names one of them by its header. */
    let replaced: Map<number, EvmBlock>;
    let answers: number;

    /** Stores a head, then `lost` more blocks each as a head; a reorg replaces them, and `gap` blocks follow. */
    async function reorgBelowTold(lost: number, gap: number): Promise<EvmBlock> {
      await job.run();
      fork = chain().height();
      replaced = new Map();
      for (let count = 0; count < lost; count += 1) {
        chain().mine(1);
        await job.run();
        replaced.set(chain().height(), await provider.block('latest'));
      }
      chain().reorg(lost);
      chain().mine(gap);
      waited = [];
      return provider.block('latest');
    }

    const behind = (): EvmProvider =>
      Object.assign(Object.create(provider), {
        block: async (at: 'latest' | number) => (answers > 0 && replaced.get(at as number)) || provider.block(at),
        header: async (at: number) => (replaced.has(at) && answers-- > 0 ? replaced.get(at) : provider.header(at)),
      });

    const run = (told: EvmBlock) =>
      new EvmHeadJob({
        network: NETWORK,
        chainId: NETWORK.simulatedChainId,
        provider: behind(),
        store: store as unknown as EvmStore,
        confirmChain: async () => undefined,
        heads: { ...NOTIFIED, take: () => told, found: jest.fn(), askAgain: jest.fn() },
        metrics,
        log,
        now: () => now,
        wait: async (ms) => void waited.push(ms),
      }).run();

    it('ends at the newest checkpoint that holds when the node names the new blocks', async () => {
      const told = await reorgBelowTold(3, 1);
      answers = 0;
      await run(told);
      expect(store.changes.at(-1)).toEqual({ forkHeight: fork, anchor: null });
      expect([...store.blocks.keys()]).toEqual([fork - 30, fork, fork + 4]);
      expect(waited).toEqual([]);
    });

    it('asks again when the blocks between are the replaced ones, and rolls back once the node caught up', async () => {
      const told = await reorgBelowTold(3, 0);
      // The newest checkpoint is two blocks below the told one, so one block is between them.
      store.blocks.delete(fork + 3);
      store.blocks.delete(fork + 2);
      answers = 2;
      await run(told);
      expect(waited).toEqual([100, 250]);
      expect(store.changes.at(-1)).toEqual({ forkHeight: fork, anchor: null });
      expect([...store.blocks.keys()]).toEqual([fork - 30, fork, fork + 3]);
    });

    it('does not store the told block on top of a checkpoint while the blocks between stay the replaced ones', async () => {
      const told = await reorgBelowTold(3, 0);
      store.blocks.delete(fork + 3);
      store.blocks.delete(fork + 2);
      const before = new Map(store.blocks);
      answers = Infinity;
      await run(told);
      expect(waited).toEqual([100, 250, 500]);
      expect(store.blocks).toEqual(before);
      expect(log.messages('warn')).toEqual(['evm told head not stored']);
    });
  });

  describe('on Ethereum, whose chain is proven for 400 blocks', () => {
    const ETHEREUM = EVM_NETWORKS.Ethereum;
    const ethereum = () => simulator.chain('Ethereum');
    const hashOf = (height: number) => ethereum().block(height).hash;
    let own: MemoryStore;
    let source: EvmProvider;
    /** The heights the provider was asked for, and the blocks a node on a replaced chain still answers for theirs. */
    let asked: number[];
    let replaced: Map<number, EvmBlock>;

    /** The last stored head is `gap` blocks below the newest one, with a checkpoint at each of these depths below it. */
    async function stopped(gap: number, depths: readonly number[]): Promise<number> {
      ethereum().mine(20);
      const last = ethereum().height();
      for (const depth of [0, ...depths]) {
        own.blocks.set(last - depth, hashOf(last - depth));
      }
      own.head = { ...(await source.block(last)), syncedAt: new Date() };
      ethereum().mine(gap);
      return last;
    }
    const run = () =>
      new EvmHeadJob({
        network: ETHEREUM,
        chainId: NETWORK.simulatedChainId,
        provider: Object.assign(Object.create(source), {
          block: async (at: 'latest' | number) => {
            if (at !== 'latest') {
              asked.push(at);
            }
            return replaced.get(at as number) ?? source.block(at);
          },
          header: async (at: number) => {
            asked.push(at);
            return replaced.get(at) ?? source.header(at);
          },
        }),
        store: Object.assign(Object.create(own), { pruneCheckpoints: async () => undefined }) as EvmStore,
        confirmChain: async () => undefined,
        metrics,
        log,
        now: () => Date.now(),
      }).run();

    beforeEach(async () => {
      const started = await startSimulator();
      await simulator.close();
      simulator = started.simulator;
      source = started.provider('Ethereum');
      own = new MemoryStore(() => Date.now());
      [asked, replaced] = [[], new Map()];
    });

    it.each([41, 100, 400])('keeps what is stored after %i blocks, each proven by the one above it', async (gap) => {
      const last = await stopped(gap, [15]);
      await run();
      expect(own.changes).toEqual([{ forkHeight: null, anchor: null }]);
      // The head names its own parent, so that one costs no request.
      expect(asked.filter((at) => at > last)).toEqual(
        Array.from({ length: gap - 1 }, (_, below) => last + gap - 1 - below),
      );
    });

    it.each([1, 41, 400])(
      'finds a reorg below %i blocks although a node still answers the replaced one',
      async (gap) => {
        ethereum().mine(20);
        const last = ethereum().height();
        const old = await source.block(last);
        for (const depth of [0, 3, 15]) {
          own.blocks.set(last - depth, hashOf(last - depth));
        }
        own.head = { ...old, syncedAt: new Date() };
        ethereum().reorg(1);
        ethereum().mine(gap);
        replaced.set(last, old);
        expect((await source.block(last)).hash).not.toBe(old.hash);
        await run();
        // That node proves nothing below it either, so the end is the newest checkpoint of confirmed depth.
        expect([own.changes, own.proven]).toEqual([[{ forkHeight: last - 15, anchor: null }], [false]]);
        expect(log.messages('warn')).toEqual(['evm reorg']);
      },
    );

    it('stores no head while a node does not answer the blocks between', async () => {
      const last = await stopped(100, [15]);
      replaced.set(last + 30, { ...(await source.block(last + 30)), hash: `0x${'ab'.repeat(32)}` });
      await run();
      expect(own.changes).toEqual([]);
      replaced.clear();
      await run();
      expect(own.changes).toEqual([{ forkHeight: null, anchor: null }]);
    });

    it.each<[string, number[], number]>([
      ['of confirmed depth', [3, 12, 15], 12],
      ['that is the oldest one', [3], 3],
    ])('goes back to the newest checkpoint %s after more than 400 blocks', async (_case, depths, depth) => {
      const last = await stopped(401, depths);
      // The answer for the height agrees with the last checkpoint, and proves nothing.
      expect((await source.block(last)).hash).toBe(own.blocks.get(last));
      await run();
      expect([own.changes, own.proven]).toEqual([[{ forkHeight: last - depth, anchor: null }], [false]]);
      expect(log.entries).toEqual([
        {
          level: 'warn',
          message: 'evm checkpoint not proven',
          fields: { network: 'Ethereum', from: last, fork: last - depth },
        },
      ]);
      expect(metrics.render()).not.toContain('wallet_sync_evm_reorgs_total');
      expect(asked.length).toBeLessThan(10);
    });

    it.each<[string, number[], number]>([
      ['of confirmed depth', [3, 12, 15], 12],
      ['that is the oldest one', [3], 3],
    ])(
      'never counts the checkpoint %s as proven after more than 400 blocks when a reorg took it and a node hides that',
      async (_case, depths, depth) => {
        ethereum().mine(20);
        const last = ethereum().height();
        for (const each of [0, ...depths]) {
          const block = await source.block(last - each);
          own.blocks.set(block.height, block.hash);
          replaced.set(block.height, block);
        }
        own.head = { ...(await source.block(last)), syncedAt: new Date() };
        ethereum().reorg(depth + 1);
        ethereum().mine(401);
        expect((await source.block(last - depth)).hash).not.toBe(own.blocks.get(last - depth));
        await run();
        expect([own.changes[0], own.proven[0]]).toEqual([{ forkHeight: last - depth, anchor: null }, false]);
      },
    );

    it('counts the end of a reorg as proven when the hashes lead there', async () => {
      const last = await stopped(0, [3, 15]);
      ethereum().reorg(2);
      ethereum().mine(5);
      await run();
      expect([own.changes, own.proven]).toEqual([[{ forkHeight: last - 3, anchor: null }], [true]]);
    });
  });

  it('prunes the checkpoints at most every 15 s', async () => {
    for (const [step, pruned] of [
      [0, 1],
      [14_999, 1],
      [1, 2],
    ]) {
      now += step;
      await job.run();
      expect(store.pruned).toBe(pruned);
    }
  });

  it('keeps the head when the fees cannot be read', async () => {
    const without = Object.assign(Object.create(provider), {
      fees: async () => {
        throw new Error('no fees');
      },
    });
    await expect(jobWith(without).run()).rejects.toThrow('no fees');
    expect(store.head).not.toBeNull();
    expect(store.fees).toBeNull();
  });
});
