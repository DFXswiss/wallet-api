import type { EvmSimulator } from '../../simulators/evm/server';
import type { WalletEnvironment } from '../../src/config/environment';
import { ADDRESS_ASKED, EVM_ADDRESS_CHANNEL } from '../../src/evm/evm-channels';
import { EVM_NETWORK_IDS, EvmNetworkId } from '../../src/evm/evm-networks';
import { EVM_OUTGOING_CHANNEL, EVM_PREPARE_CHANNEL } from '../../src/evm/evm-payment';
import { ComputeBudget } from '../../src/sync/evm/compute-budget';
import { readEvmSyncConfig } from '../../src/sync/evm/evm-config';
import { evmModule } from '../../src/sync/evm/evm-module';
import { EVM_METHOD_COSTS } from '../../src/sync/evm/evm-rpc-client';
import type { EvmSocketFactory } from '../../src/sync/evm/evm-socket';
import { JobRunner, SyncJob } from '../../src/sync/job-runner';
import { SyncMetrics } from '../../src/sync/metrics';
import { CONTRACT_PRICE_JOB, CONTRACT_STATE_EVENT } from '../../src/sync/prices/contract-prices';
import type { FetchLike } from '../../src/sync/prices/http-json';
import { SyncContext, coreModule, runFromProcess } from '../../src/sync/sync-app';
import { withSwitches, withSwitchesAsync } from '../environment-switches.fixtures';
import { pollUntil } from '../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../sync/support/fakes';
import { TestKey, startSimulator } from './support/evm.fixtures';

const KEY = 'SYNC_EVM_ALCHEMY_KEY';
const ORIGIN = 'SYNC_EVM_SIMULATOR_ORIGIN';
const JOBS = ['head', 'changes', 'addresses', 'index', 'history', 'estimates', 'broadcast', 'follow'];
const jobsOf = (id: EvmNetworkId) => JOBS.map((job) => `evm.${id}.${job}`);
/** The channels every network listens on. */
const LISTENS = [EVM_ADDRESS_CHANNEL, EVM_PREPARE_CHANNEL, EVM_OUTGOING_CHANNEL].map((name) => `LISTEN "${name}"`);

const allNetworks = (on: boolean) =>
  Object.fromEntries(EVM_NETWORK_IDS.map((id) => [id, on])) as Record<EvmNetworkId, boolean>;

const switchedOn = <T>(
  environment: WalletEnvironment,
  work: () => Promise<T>,
  networks = allNetworks(true),
  dEUROFrankencoin = false,
) =>
  withSwitchesAsync(
    environment,
    { walletFamilies: { evm: true }, walletFeatures: { dEUROFrankencoin }, walletNetworks: networks },
    work,
  );

/** The block times the database answered as stored, of every start. */
const storedTimes: number[] = [];

/**
 * Pauses everything right after the commit of the first transaction with a statement like `at`: from then on neither the
 * database nor the provider answers until `open`. `onCommit` comes before the writer goes on.
 */
class CommitGate {
  at: RegExp | null = null;
  onCommit: () => void = () => undefined;
  open: () => void = () => undefined;
  private isWritten = false;
  private closed: Promise<void> | null = null;

  written(sql: string): void {
    this.isWritten ||= this.at?.test(sql) ?? false;
  }

  committed(): void {
    if (this.isWritten && this.closed === null) {
      this.at = null;
      this.closed = new Promise((resolve) => (this.open = resolve));
      this.onCommit();
    }
  }

  /** The answer, as soon as the gate is open. */
  pass<T>(answer: () => T): T | Promise<T> {
    return this.closed === null ? answer() : this.closed.then(answer);
  }
}

/** Starts the process of the sync service with the EVM module alone. */
async function start(
  environment: WalletEnvironment,
  variables: Record<string, string>,
  fetchImpl?: FetchLike,
  answer?: (sql: string, params: readonly unknown[]) => unknown[],
  openSocket?: EvmSocketFactory,
  gate = new CommitGate(),
) {
  const log = new MemoryLogger();
  let height = 0;
  /** The pending reloads of accounts without an address, named by their requests as `NOTIFY` names them. */
  const reloads = new Set<string>();
  // Every run of the contract state finds a newer block stored.
  const rowsOf = (sql: string, params: readonly unknown[]): unknown[] => {
    const [keys] = params;
    if (sql.includes('FROM "deuro_frankencoin_reload"')) {
      return [...reloads].map((key) => ({ key, address: null }));
    }
    if (sql.includes('UPDATE "deuro_frankencoin_reload"')) {
      return (keys as string[]).filter((key) => reloads.delete(key)).map((key) => ({ key }));
    }
    if (sql.includes('AS "oldestSeconds"')) {
      return [answer?.(sql, params)[0] ?? { queued: 0, oldestSeconds: 0, nextMs: null }];
    }
    if (sql.includes('min("next_look_at")')) {
      return [answer?.(sql, params)[0] ?? { broadcast: 0, nextMs: null }];
    }
    if (sql.includes('AS "waiting"')) {
      return [{ now: '2026-01-01 00:00:00+00', waiting: false }];
    }
    if (!/^SELECT .* FROM "frankencoin_state"/.test(sql)) {
      return answer?.(sql, params) ?? [];
    }
    const time = new Date();
    storedTimes.push(time.getTime());
    return [{ height: String(++height), block_time: time }];
  };
  const db = new RecordingDb((sql, params) => {
    gate.written(sql);
    return gate.pass(() => rowsOf(sql, params)) as unknown[];
  });
  const connect = () =>
    Object.assign(db, {
      close: async () => undefined,
      transaction: async (work: (tx: RecordingDb) => Promise<unknown>) => {
        const result = await work(db);
        gate.committed();
        return result;
      },
    }) as unknown as SyncContext['db'];
  const proc = {
    env: {
      ENVIRONMENT: environment,
      SYNC_DATABASE_URL: 'postgres://sync@db/wallet',
      SYNC_HEALTH_HOST: '127.0.0.1',
      SYNC_HEALTH_PORT: '0',
      ...variables,
    },
    exitCode: undefined as number | string | undefined,
    once: jest.fn(),
  };
  const listeners: (FakeListenClient & { url: string })[] = [];
  const listenClient = (url: string) => {
    listeners.push(Object.assign(new FakeListenClient(), { url }));
    return listeners.at(-1);
  };
  const modules = [coreModule, evmModule({ fetchImpl, openSocket, listenClient })];
  const running = await runFromProcess(proc, { connect, log, modules });
  const health = async () => {
    const response = await fetch(`http://127.0.0.1:${running.port}/health`);
    const { jobs, checks } = (await response.json()) as { jobs: { job: string }[]; checks: unknown[] };
    return { status: response.status, jobs, checks };
  };
  return { running, proc, log, db, reloads, listeners, health };
}

const refused = async (environment: WalletEnvironment, variables: Record<string, string>, fetchImpl?: FetchLike) => {
  const { running, proc, log } = await switchedOn(environment, () => start(environment, variables, fetchImpl));
  expect(running).toBeUndefined();
  expect(proc.exitCode).toBe(1);
  return (log.entries.at(-1).fields.error as Error).message;
};

/** A provider that answers every request with this chain id. */
const chainIdIs =
  (id: bigint): FetchLike =>
  async (_url, init) =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: requestId(init), result: `0x${id.toString(16)}` }));
const requestId = (init: RequestInit): number => JSON.parse(String(init.body)).id;

/** A database that has stored the newest block of this chain, knows it as a checkpoint and has no address. */
const atHeadOf = (chain: ReturnType<EvmSimulator['chain']>) => {
  const { height, hash, time } = chain.block(chain.height());
  return (sql: string): unknown[] => {
    if (sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')) {
      return [{ height: String(height), hash, block_time: new Date(time * 1000) }];
    }
    if (sql.startsWith('WITH page')) {
      return [{ addresses: [], last: null }];
    }
    return sql.includes('FROM "evm_block"') && sql.includes('FOR SHARE') ? [{}] : [];
  };
};

/** How many subscriptions to new blocks have opened so far. Each one wakes the head job of its network as it opens. */
const openings = (log: MemoryLogger) =>
  log.messages('info').filter((message) => message === 'evm head subscription open').length;

describe('the start check with the wallet family evm on', () => {
  type Slot = { job: SyncJob; running?: Promise<void> };
  let schedule: jest.SpyInstance<void, [Slot, number]>;

  beforeEach(() => {
    schedule = jest.spyOn(JobRunner.prototype as unknown as { schedule(slot: Slot, delay: number): void }, 'schedule');
  });

  afterEach(() => schedule.mockRestore());

  /** Whether every job only waits for its interval: no run is in flight and none is asked for. */
  const isIdle = (runner: JobRunner) => {
    const last = new Map<string, [Slot, number]>();
    schedule.mock.calls.forEach((call, at) => {
      if (schedule.mock.contexts[at] === runner) {
        last.set(call[0].job.name, call);
      }
    });
    return (
      last.size === runner.health().length &&
      [...last.values()].every(([{ job, running }, delay]) => running === undefined && delay === job.intervalMs)
    );
  };

  /**
   * Waits until all that the start of the service wakes is over: the first run of each job, the head job of each opening
   * and the jobs of the connected listener, with every job these wake. From then on only the test wakes a job.
   */
  const settled = ({ running, log }: Awaited<ReturnType<typeof start>>, networks = 1) =>
    pollUntil(
      () =>
        openings(log) === networks &&
        log.messages('info').includes('database listener connected') &&
        isIdle(running.runner),
    );

  it('refuses prd without a key and with a simulator, naming the variable and never its value', async () => {
    expect(await refused('prd', {})).toBe(`${KEY} is required while the wallet family evm is on`);
    expect(await refused('prd', { [KEY]: ' ' })).toContain(`${KEY} is required`);
    const both = await refused('prd', { [KEY]: 'secret-key', [ORIGIN]: 'http://simulator:8545' });
    expect(both).toContain(`${ORIGIN} must not be set when ENVIRONMENT is prd`);
    expect(both).not.toMatch(/secret-key|simulator:8545/);
  });

  it.each(['dev', 'stg', 'loc'] as const)('refuses a key on %s, also beside a simulator', async (environment) => {
    for (const variables of [{ [KEY]: 'secret-key' }, { [KEY]: 'secret-key', [ORIGIN]: 'http://simulator:8545' }]) {
      const message = await refused(environment, variables);
      expect(message).toContain(`${KEY} must not be set when ENVIRONMENT is ${environment}`);
      expect(message).not.toContain('secret-key');
    }
  });

  it('takes a simulator only at an http origin that is not on the internet', () => {
    const read = (origin: string) =>
      withSwitches('dev', { walletFamilies: { evm: true } }, () =>
        readEvmSyncConfig({ [ORIGIN]: origin }, { environment: 'dev' }),
      );
    for (const origin of ['http://simulator:8545', 'http://10.1.2.3:8545/', 'http://localhost']) {
      expect(read(origin)).toMatchObject({ access: { kind: 'simulator', origin: origin.replace(/\/$/, '') } });
    }
    for (const origin of [
      'https://eth-mainnet.g.alchemy.com',
      'http://eth-mainnet.g.alchemy.com',
      'https://simulator',
      'http://8.8.8.8',
      'http://user:pass@simulator',
      'http://simulator/path',
      'nonsense',
    ]) {
      expect(() => read(origin)).toThrow(new RegExp(`^${ORIGIN} must be an http origin`));
      expect(() => read(origin)).not.toThrow(origin);
    }
  });

  it('starts dev without a simulator with an unhealthy EVM part and no EVM job', async () => {
    const fetchImpl = jest.fn();
    const { running, log, health } = await switchedOn('dev', () => start('dev', {}, fetchImpl));
    try {
      const reason = `${ORIGIN} is required while the wallet family evm is on`;
      expect(await health()).toMatchObject({
        status: 503,
        jobs: [{ job: 'database' }],
        checks: [{ name: 'evm', status: 'unhealthy', reason }],
      });
      expect(log.entries).toContainEqual({ level: 'warn', message: 'evm sync does not run', fields: { reason } });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await running.stop();
    }
  });

  it.each([
    [
      'one source of the balances per network',
      { [ORIGIN]: 'http://localhost:1' },
      EVM_NETWORK_IDS.map((id) => `evm.${id}`),
    ],
    ['a source that never answers while it has no access', {}, ['evm']],
  ])('gives the reload of the balances %s', async (_name, variables, names) => {
    const source = jest.fn((_source: string, _wake: () => void) => ({ pending: () => [], answered: () => undefined }));
    const triggered: string[] = [];
    await switchedOn('dev', async () =>
      evmModule()({
        env: variables,
        config: { environment: 'dev', databaseUrl: 'postgres://sync@db/wallet' },
        db: new RecordingDb(),
        metrics: new SyncMetrics(),
        log: new MemoryLogger(),
        trigger: (job: string) => triggered.push(job),
        balanceReloads: { source },
      } as unknown as SyncContext),
    );
    expect(source.mock.calls.map(([name]) => name)).toEqual(names);
    // Each wakes the job that reads the addresses of its network, and the one without access nothing.
    source.mock.calls.forEach(([, wake]) => wake());
    expect(triggered).toEqual(names.filter((name) => name !== 'evm').map((name) => `${name}.addresses`));
  });

  it('starts dev with the simulator and no key, and confirms the simulated chain ids', async () => {
    const { simulator, origin } = await startSimulator();
    const { port } = new URL(origin);
    const { running, health, db } = await switchedOn('dev', () =>
      start('dev', { [ORIGIN]: `http://localhost:${port}` }),
    );
    try {
      const answer = await health();
      expect(answer.jobs.map((job) => job.job)).toEqual(['database', ...EVM_NETWORK_IDS.flatMap(jobsOf)]);
      expect(answer.checks).toEqual(EVM_NETWORK_IDS.map((id) => ({ name: `evm.${id}`, status: 'ok' })));
      const withFees = () =>
        new Set(db.calls.filter(({ sql }) => sql.includes('INSERT INTO "evm_fee"')).map(({ params }) => params[0]));
      await pollUntil(() => withFees().size === 6);
      await pollUntil(() => EVM_NETWORK_IDS.every((id) => simulator.connections(id) === 1));
      const heads = db.calls.filter((call) => call.sql.includes('INSERT INTO "evm_chain_head"'));
      expect(new Set(heads.map((call) => call.params[1]))).toEqual(
        new Set(['900000001', '900000056', '900000137', '900042161', '900000010', '900008453']),
      );
      expect(simulator.requests.some((request) => request.headers.authorization !== undefined)).toBe(false);
    } finally {
      await running.stop();
    }
    await pollUntil(() => EVM_NETWORK_IDS.every((id) => simulator.connections(id) === 0));
    await simulator.close();
  });

  it('runs the head job and the jobs after it for each new block the provider tells of, also after a break', async () => {
    const { simulator, origin } = await startSimulator();
    const { port } = new URL(origin);
    const chain = simulator.chain('Base');
    const started = await switchedOn('dev', () => start('dev', { [ORIGIN]: `http://localhost:${port}` }), {
      ...allNetworks(false),
      Base: true,
    });
    const { running, db, log } = started;
    const stored = (height: number) =>
      db.calls.some(({ sql, params }) => sql.includes('INSERT INTO "evm_chain_head"') && params[2] === height);
    try {
      await settled(started);
      const woken = jest.spyOn(running.runner, 'trigger');
      // The interval of the job is 15 s, longer than a test may take: only the event can bring these blocks.
      for (let count = 0; count < 3; count += 1) {
        chain.mine();
        await pollUntil(() => stored(chain.height()));
      }
      await pollUntil(() => woken.mock.calls.some(([name]) => name === 'evm.Base.addresses'));
      expect(woken.mock.calls.map(([name]) => name)).toEqual(
        expect.arrayContaining(['evm.Base.head', 'evm.Base.changes', 'evm.Base.addresses']),
      );
      // A block that came while the connection was down is read as soon as it is back.
      simulator.cut('Base');
      chain.mine();
      await pollUntil(() => stored(chain.height()));
      await pollUntil(() => openings(log) === 2);
      expect(log.messages('warn')).toContain('evm head subscription lost');
    } finally {
      await running.stop();
      await simulator.close();
    }
  });

  it('has a job only for the networks that are switched on', async () => {
    const networks = { ...allNetworks(false), Polygon: true };
    const { running } = await switchedOn('stg', () => start('stg', { [ORIGIN]: 'http://localhost:1' }), networks);
    expect(running.runner.health().map((job) => job.job)).toEqual(['database', ...jobsOf('Polygon')]);
    await running.stop();
  });

  it('wakes the address jobs of every network for an address wallet-api tells of', async () => {
    const { simulator, origin } = await startSimulator();
    const { port } = new URL(origin);
    const networks = { ...allNetworks(false), Base: true, Polygon: true };
    const started = await switchedOn('dev', () => start('dev', { [ORIGIN]: `http://localhost:${port}` }), networks);
    const { running, db, listeners } = started;
    const [listener] = listeners;
    /** How often the address job of each network looked for new addresses: once a minute without being woken. */
    const looks = () =>
      ['Base', 'Polygon'].map(
        (id) =>
          db.calls.filter(({ sql, params }) => sql.includes('INSERT INTO "evm_address"') && params[0] === id).length,
      );
    try {
      await settled(started, 2);
      expect(looks().every((count) => count > 0)).toBe(true);
      expect(listener.queries).toEqual(LISTENS);
      const before = looks();
      listener.emit('notification', { channel: EVM_ADDRESS_CHANNEL, payload: '' });
      await pollUntil(() => looks().every((count, at) => count > before[at]));
      // What this notification woke is over: only the next one wakes anything from here on.
      await settled(started, 2);
      // A known address its user asked for: taken up at once, without a look for new ones.
      const after = looks();
      const woken = jest.spyOn(running.runner, 'trigger');
      /** Both jobs read the stored head, the address job after it looked for new addresses. */
      const reads = () =>
        db.calls.filter(({ sql }) => sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')).length;
      const read = reads();
      listener.emit('notification', { channel: EVM_ADDRESS_CHANNEL, payload: ADDRESS_ASKED });
      await pollUntil(() => reads() >= read + 4);
      // And the head job, which asks the provider for its newest block, as the request is compared with that one; the head
      // it stores wakes the other two once more, and both jobs of the payments. Which network comes first does not matter.
      const names = () => woken.mock.calls.map(([name]) => name).sort();
      const wakes = ['addresses', 'addresses', 'broadcast', 'changes', 'changes', 'follow', 'head'];
      await pollUntil(() => names().length >= 2 * wakes.length);
      await settled(started, 2);
      expect(names()).toEqual(['Base', 'Polygon'].flatMap((id) => wakes.map((job) => `evm.${id}.${job}`)));
      expect(looks()).toEqual(after);
    } finally {
      await running.stop();
      await simulator.close();
    }
    // One connection serves all networks.
    expect(listeners.map(({ ended }) => ended)).toEqual([true]);
  });

  it('wakes the job of a payment for the notification of its network, and again when it is due', async () => {
    const { simulator, origin } = await startSimulator();
    const { port } = new URL(origin);
    const { height, hash, time } = simulator.chain('Base').block(0);
    /** A payment nobody can pay, found once: the end of its estimate starts the job again, for what had no place. */
    let waiting: object[] = [];
    let due: object[] = [];
    let looks: object[] = [];
    const answer = (sql: string): unknown[] => {
      if (sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')) {
        return [{ height: String(height), hash, block_time: new Date(time * 1000) }];
      }
      if (sql.includes(`p."state" = 'estimating'`)) {
        return waiting.splice(0);
      }
      if (sql.includes('b."amount"::text')) {
        return [{ assets: [{ id: 'Base:ETH', contract: null, amount: '0' }], open: [] }];
      }
      if (sql.includes('min("next_look_at")')) {
        return looks.splice(0);
      }
      return sql.includes('AS "oldestSeconds"') ? due.splice(0) : [];
    };
    const started = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: `http://localhost:${port}` }, undefined, answer),
      { ...allNetworks(false), Base: true },
    );
    const { running, listeners } = started;
    try {
      await settled(started);
      const woken = jest.spyOn(running.runner, 'trigger');
      const names = () => woken.mock.calls.map(([name]) => name);
      for (const channel of [EVM_PREPARE_CHANNEL, EVM_OUTGOING_CHANNEL]) {
        listeners[0].emit('notification', { channel, payload: 'Polygon' });
      }
      expect(names()).toEqual([]);
      const { address } = new TestKey(1);
      waiting = [
        {
          id: 'a',
          from: address,
          nonce: '0',
          kind: 'payment',
          action: 'transfer',
          params: { assetId: 'Base:ETH', recipient: address, amount: '5' },
          maxFee: '1',
          priorityFee: '1',
          replacedCall: null,
          replacedResult: null,
          ageMs: 0,
        },
      ];
      listeners[0].emit('notification', { channel: EVM_PREPARE_CHANNEL, payload: 'Base' });
      expect(names()).toEqual(['evm.Base.estimates']);
      await pollUntil(() => names().length === 2 && isIdle(running.runner));
      expect(names()).toEqual(['evm.Base.estimates', 'evm.Base.estimates']);
      woken.mockClear();
      due = [{ queued: 1, oldestSeconds: 1, nextMs: 1 }];
      listeners[0].emit('notification', { channel: EVM_OUTGOING_CHANNEL, payload: 'Base' });
      expect(names()).toEqual(['evm.Base.broadcast']);
      await pollUntil(() => names().length === 2 && isIdle(running.runner));
      expect(names()).toEqual(['evm.Base.broadcast', 'evm.Base.broadcast']);
      // What is followed has a wake-up of its own.
      woken.mockClear();
      looks = [{ broadcast: 1, nextMs: 1 }];
      running.runner.trigger('evm.Base.follow');
      await pollUntil(() => names().length === 2 && isIdle(running.runner));
      expect(names()).toEqual(['evm.Base.follow', 'evm.Base.follow']);
    } finally {
      await running.stop();
      await simulator.close();
    }
  });

  it('wakes the account jobs for each stored head, the history for a new address, and the address job at its end', async () => {
    const { simulator, origin } = await startSimulator();
    const { port } = new URL(origin);
    const chain = simulator.chain('Base');
    const height = chain.height();
    const { hash, time } = chain.block(height);
    let due = [{ address: new TestKey(1).address, synced_height: null, explained_height: null }];
    let histories: { address: string }[] = [];
    const answer = (sql: string): unknown[] => {
      if (sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')) {
        return [{ height: String(height), hash, block_time: new Date(time * 1000) }];
      }
      if (sql.includes('lower("contract_address") AS "contract"')) {
        return [{ id: 'Base:ETH', contract: null, version: '2026-01-01 00:00:00+00' }];
      }
      if (sql.includes('"history_done"') && sql.includes('LIMIT $3')) {
        return due.splice(0);
      }
      if (sql.includes('"address" > $2')) {
        return histories.splice(0);
      }
      if (sql.includes('WITH scan AS')) {
        return [{ to: String(height), from: '0', first: true, contracts: null, version: '2026-01-01 00:00:00+00' }];
      }
      if (sql.includes('"history_registry_at" = "history_scan_at"')) {
        return [{}];
      }
      return sql.includes('FOR SHARE') ? [{ hash }] : [];
    };
    const started = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: `http://localhost:${port}` }, undefined, answer),
      { ...allNetworks(false), Base: true },
    );
    const { running } = started;
    try {
      await settled(started);
      expect(running.runner.health().every((job) => job.lastSuccessAt !== null)).toBe(true);
      const woken = jest.spyOn(running.runner, 'trigger');
      const names = () => woken.mock.calls.map(([name]) => name);
      due = [{ address: new TestKey(2).address, synced_height: null, explained_height: null }];
      running.runner.trigger('evm.Base.head');
      // Until that head job and every job it woke are over: a wake-up of theirs would else count for the history below.
      await pollUntil(() => names().includes('evm.Base.history') && isIdle(running.runner));
      expect(names()).toEqual(expect.arrayContaining(['evm.Base.changes', 'evm.Base.addresses']));
      // No head comes anymore: the end of the history alone wakes the comparison that completes it.
      woken.mockClear();
      histories = [{ address: new TestKey(2).address }];
      running.runner.trigger('evm.Base.history');
      await pollUntil(() => names().includes('evm.Base.addresses') && isIdle(running.runner));
      expect(names()).toEqual(['evm.Base.history', 'evm.Base.addresses']);
    } finally {
      await running.stop();
      await simulator.close();
    }
  });

  // The table "Who wakes the follower" of docs/sync-service.md. The writer stands right after its commit, so neither its end
  // nor a later step of it, nor a head or an interval, can be what wakes the follower.
  it.each<[string, string, RegExp]>([
    ['a head', 'head', /INSERT INTO "evm_chain_head"/],
    ['the roll-back of a reorg', 'head', /DELETE FROM "evm_block" WHERE "network_id" = \$1 AND "height" > \$2/],
    ['the read of an address', 'addresses', /UPDATE "evm_address" SET "nonce" = /],
    ['a look at the index', 'addresses', /AS "mark"\s+FROM "evm_address"[^;]* FOR UPDATE/],
    ['a batch of a history', 'history', /INSERT INTO "evm_transaction"/],
  ])('wakes the follower right after the commit of %s', async (name, job, at) => {
    const { simulator, origin } = await startSimulator();
    const chain = simulator.chain('Base');
    const key = new TestKey(5);
    chain.seed(key.address);
    chain.mine(1);
    chain.submit(key.sign('Base', { to: new TestKey(6).address, value: 5n, nonce: 0 }));
    chain.mine(1);
    const height = chain.height();
    const { hash, time } = chain.block(height);
    const isLook = name === 'a look at the index';
    const below = { height: String(height - 1), hash: chain.block(height - 1).hash };
    const gone = { height: String(height), hash: `0x${'ab'.repeat(32)}` };
    const checkpoints = job === 'head' ? (name === 'a head' ? [below] : [gone, below]) : [];
    /** What the writer of this row has to do, from the moment the start is over. */
    let isReady = false;
    let due: unknown[] = [];
    let histories: { address: string }[] = [];
    const answer = (sql: string): unknown[] => {
      if (sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')) {
        return [{ height: String(height), hash, block_time: new Date(time * 1000) }];
      }
      if (sql.startsWith('SELECT "height", "hash" FROM "evm_block"')) {
        return isReady ? checkpoints : [];
      }
      if (sql.includes('lower("contract_address") AS "contract"')) {
        return [{ id: 'Base:ETH', contract: null, version: '2026-01-01 00:00:00+00' }];
      }
      if (sql.includes('"history_done"') && sql.includes('FOR UPDATE')) {
        return [{ explained_height: null, nonce_height: null, history_done: false, history_at: null }];
      }
      if (sql.includes('"history_done"') && sql.includes('LIMIT $3')) {
        return due.splice(0);
      }
      if (sql.includes('"address" > $2')) {
        return histories.splice(0);
      }
      if (sql.includes('WITH scan AS')) {
        return [{ to: String(height), from: '0', first: true, contracts: null, version: '2026-01-01 00:00:00+00' }];
      }
      return sql.includes('FOR SHARE') ? [{ hash }] : [];
    };
    const gate = new CommitGate();
    const fetchImpl: FetchLike = async (url, init) => gate.pass(() => fetch(url, init));
    const started = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: `http://localhost:${new URL(origin).port}` }, fetchImpl, answer, undefined, gate),
      { ...allNetworks(false), Base: true },
    );
    const { running } = started;
    try {
      await settled(started);
      const woken = jest.spyOn(running.runner, 'trigger');
      let isCommitted = false;
      gate.onCommit = () => {
        isCommitted = true;
        woken.mockClear();
      };
      gate.at = at;
      const read = { synced_height: null as string | null, explained_height: null as string | null };
      const known = { synced_height: String(height), explained_height: String(height), nonce: '0', nonce_height: '0' };
      due =
        job === 'addresses'
          ? [
              {
                address: key.address,
                ...(isLook ? { ...known, history_done: true, index_due: true } : read),
                mark: '-',
              },
            ]
          : [];
      histories = job === 'history' ? [{ address: key.address }] : [];
      isReady = true;
      running.runner.trigger(`evm.Base.${job}`);
      await pollUntil(() => isCommitted);
      await pollUntil(() => woken.mock.calls.some(([woke]) => woke === 'evm.Base.follow'));
      expect(running.runner.health().find((one) => one.job === 'evm.Base.follow').lastError).toBeNull();
      if (job === 'head') {
        // It can have opened a payment that was never sent.
        expect(woken.mock.calls.flat()).toContain('evm.Base.broadcast');
      }
    } finally {
      gate.open();
      await running.stop();
      await simulator.close();
    }
  });

  it('asks the index in a job of its own, which goes on with the next head when a node stopped it', async () => {
    const { simulator, origin } = await startSimulator();
    const chain = simulator.chain('Base');
    const height = chain.height();
    const { hash, time } = chain.block(height);
    const { address } = new TestKey(3);
    chain.seed(address);
    const at = String(height);
    let due: unknown[] = [];
    const answer = (sql: string): unknown[] => {
      if (sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')) {
        return [{ height: at, hash, block_time: new Date(time * 1000) }];
      }
      if (sql.includes('lower("contract_address") AS "contract"')) {
        return [{ id: 'Base:ETH', contract: null, version: '2026-01-01 00:00:00+00' }];
      }
      if (sql.includes('AS "mark"')) {
        return sql.includes('FOR UPDATE') ? [{ history_done: false }] : due.splice(0);
      }
      // No request of a user waits, so the head job asks for no head by itself.
      if (sql.includes('AS "waiting"')) {
        return [{ now: '2026-01-01 00:00:00+00', waiting: false }];
      }
      return sql.includes('FOR SHARE') ? [{ hash }] : [];
    };
    // The index never answers, and the first time the node does not have the block of the look right after it either.
    let isStopping = true;
    let lacksBlock = false;
    const fetchImpl: FetchLike = (url, init) => {
      const { method, params } = JSON.parse(String(init.body));
      if (method === 'alchemy_getAssetTransfers') {
        lacksBlock = isStopping;
        return Promise.reject(new Error('down'));
      }
      return lacksBlock && method === 'eth_getBlockByNumber' && params[0] !== 'latest'
        ? Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: requestId(init), result: null })))
        : fetch(url, init);
    };
    const started = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: `http://localhost:${new URL(origin).port}` }, fetchImpl, answer),
      { ...allNetworks(false), Base: true },
    );
    const { running, log } = started;
    try {
      await settled(started);
      const woken = jest.spyOn(running.runner, 'trigger');
      // Without the head job: it also asks again by itself after a run that stored no head, which is not the subject here.
      // Neither are the jobs of the payments, which a head and each stored step wake.
      const others = ['evm.Base.head', 'evm.Base.broadcast', 'evm.Base.follow'];
      const names = () => woken.mock.calls.map(([name]) => name).filter((name) => !others.includes(name));
      const take = jest.spyOn(ComputeBudget.prototype, 'take');
      const known = { synced_height: at, explained_height: at, nonce: '0', nonce_height: at, mark: '-' };
      due = [{ address, ...known, history_done: true, index_due: true, failed: false }];
      running.runner.trigger('evm.Base.addresses');
      const waits = () => log.messages('warn').filter((message) => message === 'evm block not at the node yet').length;
      await pollUntil(() => waits() === 4 && isIdle(running.runner));
      expect(names()).toEqual(['evm.Base.addresses', 'evm.Base.index']);
      // The requests to the index take the share of the looks, not that of the balances.
      const { units } = EVM_METHOD_COSTS.alchemy_getAssetTransfers;
      const uses = take.mock.calls.filter(([, cost]) => cost.units === units).map(([, , use]) => use);
      take.mockRestore();
      expect(new Set(uses)).toEqual(new Set(['index']));
      woken.mockClear();
      [isStopping, lacksBlock] = [false, false];
      running.runner.trigger('evm.Base.head');
      await pollUntil(() => names().includes('evm.Base.history') && isIdle(running.runner));
      expect(names()).toContain('evm.Base.index');
      // It has ended: a later head does not start it again.
      woken.mockClear();
      running.runner.trigger('evm.Base.head');
      await pollUntil(() => names().includes('evm.Base.changes') && isIdle(running.runner));
      expect(names()).not.toContain('evm.Base.index');
    } finally {
      await running.stop();
      await simulator.close();
    }
  });

  it('stores the contract state of dEUROFrankencoin with each head while the feature is on, else has no job', async () => {
    const { simulator, origin } = await startSimulator();
    const variables = { [ORIGIN]: `http://localhost:${new URL(origin).port}` };
    const only = (id: EvmNetworkId) => ({ ...allNetworks(false), [id]: true });
    const isState = (call: { sql: string }) =>
      /"(frankencoin_state|deuro_savings_state|deuro_frankencoin_reload|deuro_(frankencoin|savings)_account)"/.test(
        call.sql,
        // The pruning of the checkpoints of Ethereum keeps the one of a stored state, whether the feature is on or off.
      ) && !call.sql.startsWith('WITH aged');
    try {
      const stored = atHeadOf(simulator.chain('Ethereum'));
      const begin = () => start('stg', variables, undefined, stored);
      const on = await switchedOn('stg', begin, only('Ethereum'), true);
      try {
        const jobs = on.running.runner.health().map((job) => job.job);
        const frankencoin = ['', '-accounts', '-accounts-changed', '-accounts-closed', '-accounts-reload'].map(
          (part) => `evm.Ethereum.deuro-frankencoin${part}`,
        );
        expect(jobs).toEqual(['database', ...jobsOf('Ethereum'), ...frankencoin]);
        // The first run comes with the start, every later one with a stored head: its own interval is a minute.
        const saves = () => on.db.calls.filter((call) => call.sql.includes('INSERT INTO "frankencoin_state"'));
        await settled(on);
        const before = saves().length;
        expect(before).toBeGreaterThan(0);
        const trigger = jest.spyOn(on.running.runner, 'trigger');
        on.running.runner.trigger('evm.Ethereum.head');
        await pollUntil(() => saves().length > before);
        // The price of FPS follows from each stored state; without price jobs that starts nothing.
        await pollUntil(() =>
          trigger.mock.calls.some(([job, event]) => job === CONTRACT_PRICE_JOB && event?.name === CONTRACT_STATE_EVENT),
        );
        // Told by the time of the stored block.
        const [, event] = trigger.mock.calls.find(([job]) => job === CONTRACT_PRICE_JOB)!;
        expect(storedTimes).toContain(event!.at);
        expect(on.log.messages()).not.toContain('evm head event missed');
      } finally {
        await on.running.stop();
      }
      for (const [network, feature] of [
        ['Ethereum', false],
        ['Base', true],
      ] as const) {
        const off = await switchedOn('stg', () => start('stg', variables), only(network), feature);
        try {
          expect(off.running.runner.health().map((job) => job.job)).toEqual(['database', ...jobsOf(network)]);
          await pollUntil(() => off.db.calls.some((call) => call.sql.includes('INSERT INTO "evm_fee"')));
          expect(off.db.calls.filter(isState)).toEqual([]);
          await pollUntil(() => off.log.messages().includes('database listener connected'));
          expect(off.listeners.map(({ queries }) => queries)).toEqual([LISTENS]);
          expect(off.log.messages().filter((message) => /frankencoin/i.test(message))).toEqual([]);
        } finally {
          await off.running.stop();
        }
      }
    } finally {
      await simulator.close();
    }
  });

  it('reads what the contracts hold of an address with each head and as soon as wallet-api tells of it', async () => {
    const { simulator, origin } = await startSimulator();
    const variables = { [ORIGIN]: `http://localhost:${new URL(origin).port}` };
    const chain = simulator.chain('Ethereum');
    const { height, hash, time } = chain.block(chain.height());
    /** The addresses of the open wallets and of the others, each found once. */
    let open: string[] = [];
    let others: string[] = [];
    const answer = (sql: string, [asked]: readonly unknown[]): unknown[] => {
      if (sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')) {
        return [{ height: String(height), hash, block_time: new Date(time * 1000) }];
      }
      if (sql.startsWith('WITH page')) {
        return [{ addresses: others.splice(0), last: null }];
      }
      if (sql.includes('("last_requested_at", "wallet_account_id") >')) {
        return open.splice(0).map((address) => ({ address, id: '', at: '', until: '' }));
      }
      if (sql.includes('FROM unnest($1::text[]) WITH ORDINALITY')) {
        return (asked as string[]).map((address) => ({ address, open: true, known: false }));
      }
      if (sql.includes('FROM "evm_block"') && sql.includes('FOR SHARE')) {
        return [{}];
      }
      return [];
    };
    const networks = { ...allNetworks(false), Ethereum: true };
    const on = await switchedOn('stg', () => start('stg', variables, undefined, answer), networks, true);
    /** The addresses of each write of the state. */
    const saved = () =>
      on.db.calls
        .filter(({ sql }) => sql.includes('INSERT INTO "deuro_frankencoin_account"'))
        .map(({ params }) => (JSON.parse(params[0] as string) as { address: string }[]).map(({ address }) => address));
    try {
      await pollUntil(() => openings(on.log) === 1);
      await pollUntil(() => on.log.messages().includes('database listener connected'));
      const [first, second] = [new TestKey(1).address, new TestKey(2).address];
      open = [first];
      on.listeners[0].emit('notification', { channel: EVM_ADDRESS_CHANNEL, payload: ADDRESS_ASKED });
      await pollUntil(() => saved().length === 1);
      open = [second];
      on.running.runner.trigger('evm.Ethereum.head');
      await pollUntil(() => saved().length === 2);
      expect(saved()).toEqual([[first], [second]]);
      // A full batch of wallets that are not open starts the next one by itself.
      const trigger = jest.spyOn(on.running.runner, 'trigger');
      others = Array.from({ length: 40 }, (_, index) => new TestKey(index + 1).address);
      on.listeners[0].emit('notification', { channel: EVM_ADDRESS_CHANNEL, payload: ADDRESS_ASKED });
      await pollUntil(() => saved().length === 3);
      const own = () =>
        trigger.mock.calls.filter(([name]) => name === 'evm.Ethereum.deuro-frankencoin-accounts-closed');
      await pollUntil(() => own().length >= 2);
      expect(on.log.messages()).not.toContain('evm account state event missed');
    } finally {
      await on.running.stop();
      await simulator.close();
    }
  });

  it('compares the contract state with the chain as soon as an account asks for a reload', async () => {
    const { simulator, origin } = await startSimulator();
    const variables = { [ORIGIN]: `http://localhost:${new URL(origin).port}` };
    const networks = { ...allNetworks(false), Ethereum: true };
    const name = 'evm.Ethereum.deuro-frankencoin';
    const stored = atHeadOf(simulator.chain('Ethereum'));
    const on = await switchedOn('stg', () => start('stg', variables, undefined, stored), networks, true);
    try {
      const [listener] = on.listeners;
      expect(listener.url).toBe('postgres://sync@db/wallet');
      // Four things start the job at the start of the service: the runner, the first head, the one the head subscription
      // asks for as it opens, and the connected listener. All are over, and so are their runs, before the reload is asked
      // for.
      await settled(on);
      expect(listener.queries).toEqual([
        ...LISTENS,
        'LISTEN "deuro_frankencoin_reload_named"',
        'LISTEN "deuro_frankencoin_reload"',
        // The time of the connection comes from the connection itself, once it listens.
        expect.stringMatching(/^SELECT .*clock_timestamp\(\).* AS "time"$/),
      ]);
      const trigger = jest.spyOn(on.running.runner, 'trigger');
      const missed = () => on.log.messages('warn').filter((message) => message.endsWith('event missed'));
      // Before the migration of the ID the database names a request by its time, on the channel of before.
      on.reloads.add('1');
      listener.emit('notification', { channel: 'deuro_frankencoin_reload', payload: '1' });
      expect(trigger.mock.calls).toEqual([[name]]);
      await pollUntil(() => on.reloads.size === 0 && isIdle(on.running.runner));
      expect(missed()).toEqual([]);
      trigger.mockClear();
      // Two requests of the same time: only the ID in front of it tells them apart.
      const [heard, lost] = ['1', '2'].map((id) => `00000000-0000-4000-8000-00000000000${id}:2`);
      on.reloads.add(heard);
      listener.emit('notification', { channel: 'deuro_frankencoin_reload_named', payload: heard });
      // wallet-api goes on sending the time, which wakes nothing any more.
      listener.emit('notification', { channel: 'deuro_frankencoin_reload', payload: '2' });
      expect(trigger.mock.calls).toEqual([[name]]);
      await pollUntil(() => on.reloads.size === 0 && isIdle(on.running.runner));
      expect(missed()).toEqual([]);
      // A request whose notification is lost: the run of the next head ends it and says so.
      on.reloads.add(lost);
      on.running.runner.trigger('evm.Ethereum.head');
      await pollUntil(() => missed().length > 0);
      expect(on.reloads.size).toBe(0);
      expect(missed()).toEqual(['evm reload event missed']);
    } finally {
      await on.running.stop();
      expect(on.listeners.map(({ ended }) => ended)).toEqual([true]);
      await simulator.close();
    }
  });

  it.each([
    ['prd', { [KEY]: 'secret-key' }, 900_000_001n, 1n],
    ['dev', { [ORIGIN]: 'http://localhost:1' }, 1n, 900_000_001n],
  ] as const)(
    'refuses to start on %s when the provider answers another chain',
    async (environment, variables, answered, needed) => {
      const networks = { ...allNetworks(false), Ethereum: true };
      const { running, proc, log } = await switchedOn(
        environment,
        () => start(environment, variables, chainIdIs(answered)),
        networks,
      );
      expect(running).toBeUndefined();
      expect(proc.exitCode).toBe(1);
      expect((log.entries.at(-1).fields.error as Error).message).toBe(
        `Ethereum: the provider answers chain id ${answered}, this environment needs ${needed}`,
      );
    },
  );

  it('goes on without an answer, asks nothing else before the chain id, and stops at a wrong one', async () => {
    const networks = { ...allNetworks(false), Ethereum: true };
    const methods: string[] = [];
    let answer: FetchLike = () => Promise.reject(new Error('down'));
    const fetchImpl: FetchLike = (url, init) => {
      methods.push(JSON.parse(String(init.body)).method);
      return answer(url, init);
    };
    const openSocket = jest.fn();
    const { running, proc, log, health } = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: 'http://localhost:1' }, fetchImpl, undefined, openSocket),
      networks,
    );
    try {
      await pollUntil(() => running.runner.health().some((job) => job.lastError !== null));
      expect(await health()).toMatchObject({
        status: 503,
        checks: [
          { name: 'evm.Ethereum', status: 'unhealthy', reason: 'the chain id of the provider is not confirmed' },
        ],
      });
      expect(new Set(methods)).toEqual(new Set(['eth_chainId']));
      expect(proc.exitCode).toBeUndefined();
      expect(log.messages('warn')).toContain('evm chain id not confirmed');
      answer = chainIdIs(1n);
      running.runner.trigger('evm.Ethereum.head');
      await pollUntil(() => log.messages().includes('sync service stopped'));
      expect(proc.exitCode).toBe(1);
      expect(log.messages('error')).toContain('sync service ends');
      expect(new Set(methods)).toEqual(new Set(['eth_chainId']));
      expect(openSocket).not.toHaveBeenCalled();
    } finally {
      await running.stop();
    }
  });
});
