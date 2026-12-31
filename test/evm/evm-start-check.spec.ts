import type { WalletEnvironment } from '../../src/config/environment';
import { ADDRESS_ASKED, EVM_ADDRESS_CHANNEL } from '../../src/evm/evm-channels';
import { EVM_NETWORK_IDS, EvmNetworkId } from '../../src/evm/evm-networks';
import { readEvmSyncConfig } from '../../src/sync/evm/evm-config';
import { evmModule } from '../../src/sync/evm/evm-module';
import type { EvmSocketFactory } from '../../src/sync/evm/evm-socket';
import { JobRunner, SyncJob } from '../../src/sync/job-runner';
import type { FetchLike } from '../../src/sync/prices/http-json';
import { SyncContext, coreModule, runFromProcess } from '../../src/sync/sync-app';
import { withSwitches, withSwitchesAsync } from '../environment-switches.fixtures';
import { pollUntil } from '../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../sync/support/fakes';
import { TestKey, startSimulator } from './support/evm.fixtures';

const KEY = 'SYNC_EVM_ALCHEMY_KEY';
const ORIGIN = 'SYNC_EVM_SIMULATOR_ORIGIN';
const jobsOf = (id: EvmNetworkId) => ['head', 'changes', 'addresses', 'history'].map((job) => `evm.${id}.${job}`);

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

/** Starts the process of the sync service with the EVM module alone. */
async function start(
  environment: WalletEnvironment,
  variables: Record<string, string>,
  fetchImpl?: FetchLike,
  answer?: (sql: string) => unknown[],
  openSocket?: EvmSocketFactory,
) {
  const log = new MemoryLogger();
  let height = 0;
  /** The pending reloads, named by their requests as `NOTIFY` names them. */
  const reloads = new Set<string>();
  // Every run of the contract state finds a newer block stored.
  const db = new RecordingDb((sql, [keys]) => {
    if (sql.includes('FROM "deuro_frankencoin_reload"')) {
      return [...reloads].map((key) => ({ key }));
    }
    if (sql.includes('UPDATE "deuro_frankencoin_reload"')) {
      return (keys as string[]).filter((key) => reloads.delete(key)).map((key) => ({ key }));
    }
    return /^SELECT .* FROM "frankencoin_state"/.test(sql)
      ? [{ height: String(++height), block_time: new Date() }]
      : (answer?.(sql) ?? []);
  });
  const connect = () =>
    Object.assign(db, {
      close: async () => undefined,
      transaction: (work: (tx: RecordingDb) => Promise<unknown>) => work(db),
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
const chainIdIs = (id: bigint) => async () =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${id.toString(16)}` }));

/** How many subscriptions to new blocks have opened so far. Each one wakes the head job of its network as it opens. */
const openings = (log: MemoryLogger) =>
  log.messages('info').filter((message) => message === 'evm head subscription open').length;

/** Tells from before the start which jobs only wait for their interval: no run is in flight and none is asked for. */
function watchJobs() {
  const schedule = jest.spyOn(
    JobRunner.prototype as unknown as { schedule(slot: { job: SyncJob }, delay: number): void },
    'schedule',
  );
  const isIdle = (name: string) => {
    const last = schedule.mock.calls.filter(([{ job }]) => job.name === name).at(-1);
    return last !== undefined && last[1] === last[0].job.intervalMs;
  };
  return { areIdle: (names: readonly string[]) => names.every(isIdle), end: () => schedule.mockRestore() };
}

describe('the start check with the wallet family evm on', () => {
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
    const { running, db, log } = await switchedOn('dev', () => start('dev', { [ORIGIN]: `http://localhost:${port}` }), {
      ...allNetworks(false),
      Base: true,
    });
    const stored = (height: number) =>
      db.calls.some(({ sql, params }) => sql.includes('INSERT INTO "evm_chain_head"') && params[2] === height);
    try {
      await pollUntil(() => openings(log) === 1);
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
    const { running, db, log, listeners } = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: `http://localhost:${port}` }),
      networks,
    );
    const [listener] = listeners;
    /** How often the address job of each network looked for new addresses: once a minute without being woken. */
    const looks = () =>
      ['Base', 'Polygon'].map(
        (id) =>
          db.calls.filter(({ sql, params }) => sql.includes('INSERT INTO "evm_address"') && params[0] === id).length,
      );
    try {
      await pollUntil(() => listener.queries.length > 0 && looks().every((count) => count > 0));
      expect(listener.queries).toEqual([`LISTEN "${EVM_ADDRESS_CHANNEL}"`]);
      const before = looks();
      listener.emit('notification', { channel: EVM_ADDRESS_CHANNEL, payload: '' });
      await pollUntil(() => looks().every((count, at) => count > before[at]));
      // The openings wake the head jobs too: only after them does the notification alone wake anything.
      await pollUntil(() => openings(log) === 2);
      // A known address its user asked for: taken up at once, without a look for new ones.
      const after = looks();
      const woken = jest.spyOn(running.runner, 'trigger');
      /** Both jobs read the stored head, the address job after it looked for new addresses. */
      const reads = () =>
        db.calls.filter(({ sql }) => sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')).length;
      const read = reads();
      listener.emit('notification', { channel: EVM_ADDRESS_CHANNEL, payload: ADDRESS_ASKED });
      await pollUntil(() => reads() >= read + 4);
      // The first head can still wake them as well.
      expect(new Set(woken.mock.calls.map(([name]) => name))).toEqual(
        new Set(['Base', 'Polygon'].flatMap((id) => [`evm.${id}.addresses`, `evm.${id}.changes`])),
      );
      expect(looks()).toEqual(after);
    } finally {
      await running.stop();
      await simulator.close();
    }
    // One connection serves all networks.
    expect(listeners.map(({ ended }) => ended)).toEqual([true]);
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
    const watched = watchJobs();
    const { running, log } = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: `http://localhost:${port}` }, undefined, answer),
      { ...allNetworks(false), Base: true },
    );
    try {
      await pollUntil(() => running.runner.health().every((job) => job.lastSuccessAt !== null));
      await pollUntil(() => openings(log) === 1);
      const woken = jest.spyOn(running.runner, 'trigger');
      const names = () => woken.mock.calls.map(([name]) => name);
      due = [{ address: new TestKey(2).address, synced_height: null, explained_height: null }];
      running.runner.trigger('evm.Base.head');
      await pollUntil(() => names().includes('evm.Base.history'));
      expect(names()).toEqual(expect.arrayContaining(['evm.Base.changes', 'evm.Base.addresses']));
      // The head run of the opening and the one asked for here can follow each other: both are over, with all they woke.
      await pollUntil(() => watched.areIdle(jobsOf('Base')));
      // No head comes anymore: the end of the history alone wakes the comparison that completes it.
      woken.mockClear();
      histories = [{ address: new TestKey(2).address }];
      running.runner.trigger('evm.Base.history');
      await pollUntil(() => names().includes('evm.Base.addresses'));
      expect(names()).toEqual(['evm.Base.history', 'evm.Base.addresses']);
    } finally {
      watched.end();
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
      );
    try {
      const on = await switchedOn('stg', () => start('stg', variables), only('Ethereum'), true);
      try {
        const jobs = on.running.runner.health().map((job) => job.job);
        const frankencoin = ['evm.Ethereum.deuro-frankencoin', 'evm.Ethereum.deuro-frankencoin-accounts'];
        expect(jobs).toEqual(['database', ...jobsOf('Ethereum'), ...frankencoin]);
        // The first run comes with the start, every later one with a stored head: its own interval is a minute.
        const saves = () => on.db.calls.filter((call) => call.sql.includes('INSERT INTO "frankencoin_state"'));
        await pollUntil(() => saves().length >= 2);
        on.running.runner.trigger('evm.Ethereum.head');
        await pollUntil(() => saves().length >= 3);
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
          expect(off.listeners.map(({ queries }) => queries)).toEqual([[`LISTEN "${EVM_ADDRESS_CHANNEL}"`]]);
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
    const answer = (sql: string): unknown[] => {
      if (sql.includes('FROM "evm_chain_head"') && sql.includes('"block_time"')) {
        return [{ height: String(height), hash, block_time: new Date(time * 1000) }];
      }
      if (sql.includes('LEFT JOIN "deuro_frankencoin_account"')) {
        const found = sql.includes('"last_requested_at"') ? open.splice(0) : others.splice(0);
        return found.map((address) => ({ address }));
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
      const own = () => trigger.mock.calls.filter(([name]) => name === 'evm.Ethereum.deuro-frankencoin-accounts');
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
    const watched = watchJobs();
    const on = await switchedOn('stg', () => start('stg', variables), networks, true);
    try {
      const [listener] = on.listeners;
      expect(listener.url).toBe('postgres://sync@db/wallet');
      // Four things start the job at the start of the service: the runner, the first head, the one the head subscription
      // asks for as it opens, and the connected listener. All are over, and so are their runs, before the reload is asked
      // for. A subscription that opens before the runner starts asks for no head of its own: the first run reads it.
      await pollUntil(() => openings(on.log) === 1);
      await pollUntil(() => on.log.messages().includes('database listener connected'));
      await pollUntil(() => watched.areIdle(['evm.Ethereum.head', name]));
      expect(listener.queries).toEqual([
        `LISTEN "${EVM_ADDRESS_CHANNEL}"`,
        'LISTEN "deuro_frankencoin_reload"',
        // The time of the connection comes from the connection itself, once it listens.
        expect.stringMatching(/^SELECT .*clock_timestamp\(\).* AS "time"$/),
      ]);
      const trigger = jest.spyOn(on.running.runner, 'trigger');
      on.reloads.add('1');
      listener.emit('notification', { channel: 'deuro_frankencoin_reload', payload: '1' });
      expect(trigger.mock.calls).toEqual([[name]]);
      await pollUntil(() => on.reloads.size === 0 && watched.areIdle([name]));
      const missed = () => on.log.messages('warn').filter((message) => message.endsWith('event missed'));
      expect(missed()).toEqual([]);
      // A request whose notification is lost: the run of the next head ends it and says so.
      on.reloads.add('2');
      on.running.runner.trigger('evm.Ethereum.head');
      await pollUntil(() => missed().length > 0);
      expect(on.reloads.size).toBe(0);
      expect(missed()).toEqual(['evm reload event missed']);
    } finally {
      watched.end();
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
    let answer: () => Promise<Response> = () => Promise.reject(new Error('down'));
    const fetchImpl: FetchLike = (_url, init) => {
      methods.push(JSON.parse(String(init.body)).method);
      return answer();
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
