import type { WalletEnvironment } from '../../src/config/environment';
import { EVM_NETWORK_IDS, EvmNetworkId } from '../../src/evm/evm-networks';
import { STATE_INTERVAL_MS } from '../../src/sync/evm/deuro-frankencoin.job';
import { readEvmSyncConfig } from '../../src/sync/evm/evm-config';
import { evmModule } from '../../src/sync/evm/evm-module';
import { JobRunner, SyncJob } from '../../src/sync/job-runner';
import { CONTRACT_PRICE_JOB, CONTRACT_STATE_EVENT } from '../../src/sync/prices/contract-prices';
import type { FetchLike } from '../../src/sync/prices/http-json';
import { SyncContext, coreModule, runFromProcess } from '../../src/sync/sync-app';
import { withSwitches, withSwitchesAsync } from '../environment-switches.fixtures';
import { pollUntil } from '../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../sync/support/fakes';
import { startSimulator } from './support/evm.fixtures';

const KEY = 'SYNC_EVM_ALCHEMY_KEY';
const ORIGIN = 'SYNC_EVM_SIMULATOR_ORIGIN';
const HEADS = EVM_NETWORK_IDS.map((id) => `evm.${id}.head`);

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
/** The block times the database answered as stored, of every start. */
const storedTimes: number[] = [];

async function start(environment: WalletEnvironment, variables: Record<string, string>, fetchImpl?: FetchLike) {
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
      (keys as string[]).forEach((key) => reloads.delete(key));
    }
    if (!/^SELECT .* FROM "frankencoin_state"/.test(sql)) {
      return [];
    }
    const time = new Date();
    storedTimes.push(time.getTime());
    return [{ height: String(++height), block_time: time }];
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
  const modules = [coreModule, evmModule({ fetchImpl, listenClient })];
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
      expect(answer.jobs.map((job) => job.job)).toEqual(['database', ...HEADS]);
      expect(answer.checks).toEqual(EVM_NETWORK_IDS.map((id) => ({ name: `evm.${id}`, status: 'ok' })));
      await pollUntil(() => db.calls.filter((call) => call.sql.includes('INSERT INTO "evm_fee"')).length === 6);
      const heads = db.calls.filter((call) => call.sql.includes('INSERT INTO "evm_chain_head"'));
      expect(new Set(heads.map((call) => call.params[1]))).toEqual(
        new Set(['900000001', '900000056', '900000137', '900042161', '900000010', '900008453']),
      );
      expect(simulator.requests.some((request) => request.headers.authorization !== undefined)).toBe(false);
    } finally {
      await running.stop();
      await simulator.close();
    }
  });

  it('has a job only for the networks that are switched on', async () => {
    const networks = { ...allNetworks(false), Polygon: true };
    const { running } = await switchedOn('stg', () => start('stg', { [ORIGIN]: 'http://localhost:1' }), networks);
    expect(running.runner.health().map((job) => job.job)).toEqual(['database', 'evm.Polygon.head']);
    await running.stop();
  });

  it('stores the contract state of dEUROFrankencoin with each head while the feature is on, else has no job', async () => {
    const { simulator, origin } = await startSimulator();
    const variables = { [ORIGIN]: `http://localhost:${new URL(origin).port}` };
    const only = (id: EvmNetworkId) => ({ ...allNetworks(false), [id]: true });
    const isState = (call: { sql: string }) =>
      /"(frankencoin_state|deuro_savings_state|deuro_frankencoin_reload)"/.test(call.sql);
    try {
      const on = await switchedOn('stg', () => start('stg', variables), only('Ethereum'), true);
      try {
        const jobs = on.running.runner.health().map((job) => job.job);
        expect(jobs).toEqual(['database', 'evm.Ethereum.head', 'evm.Ethereum.deuro-frankencoin']);
        // The first run comes with the start, every later one with a stored head: its own interval is a minute.
        const saves = () => on.db.calls.filter((call) => call.sql.includes('INSERT INTO "frankencoin_state"'));
        await pollUntil(() => saves().length >= 2);
        const trigger = jest.spyOn(on.running.runner, 'trigger');
        on.running.runner.trigger('evm.Ethereum.head');
        await pollUntil(() => saves().length >= 3);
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
          expect(off.running.runner.health().map((job) => job.job)).toEqual(['database', `evm.${network}.head`]);
          await pollUntil(() => off.db.calls.some((call) => call.sql.includes('INSERT INTO "evm_fee"')));
          expect(off.db.calls.filter(isState)).toEqual([]);
          expect(off.listeners).toEqual([]);
          expect(off.log.messages().filter((message) => /frankencoin/i.test(message))).toEqual([]);
        } finally {
          await off.running.stop();
        }
      }
    } finally {
      await simulator.close();
    }
  });

  it('compares the contract state with the chain as soon as an account asks for a reload', async () => {
    const { simulator, origin } = await startSimulator();
    const variables = { [ORIGIN]: `http://localhost:${new URL(origin).port}` };
    const networks = { ...allNetworks(false), Ethereum: true };
    const name = 'evm.Ethereum.deuro-frankencoin';
    const schedule = jest.spyOn(
      JobRunner.prototype as unknown as { schedule(slot: { job: SyncJob }, delay: number): void },
      'schedule',
    );
    /** Whether the job only waits for its interval of a minute: no run is in flight and none is asked for. */
    const isIdle = () => {
      const last = schedule.mock.calls.filter(([{ job }]) => job.name === name).at(-1);
      return last?.[1] === STATE_INTERVAL_MS;
    };
    const on = await switchedOn('stg', () => start('stg', variables), networks, true);
    try {
      const [listener] = on.listeners;
      expect(listener.url).toBe('postgres://sync@db/wallet');
      // Three things start the job at the start of the service: the runner, the first head and the connected listener.
      // All three are over, and so are their runs, before the reload is asked for.
      await pollUntil(() => on.db.calls.some((call) => call.sql.includes('INSERT INTO "evm_fee"')));
      await pollUntil(() => on.log.messages().includes('database listener connected'));
      await pollUntil(isIdle);
      expect(listener.queries).toEqual(['LISTEN "deuro_frankencoin_reload"']);
      const trigger = jest.spyOn(on.running.runner, 'trigger');
      on.reloads.add('1');
      listener.emit('notification', { channel: 'deuro_frankencoin_reload', payload: '1' });
      expect(trigger.mock.calls).toEqual([[name]]);
      await pollUntil(() => on.reloads.size === 0 && isIdle());
      const missed = () => on.log.messages('warn').filter((message) => message.endsWith('event missed'));
      expect(missed()).toEqual([]);
      // A request whose notification is lost: the run of the next head ends it and says so.
      on.reloads.add('2');
      on.running.runner.trigger('evm.Ethereum.head');
      await pollUntil(() => missed().length > 0);
      expect(on.reloads.size).toBe(0);
      expect(missed()).toEqual(['evm reload event missed']);
    } finally {
      schedule.mockRestore();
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
    const { running, proc, log, health } = await switchedOn(
      'dev',
      () => start('dev', { [ORIGIN]: 'http://localhost:1' }, fetchImpl),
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
    } finally {
      await running.stop();
    }
  });
});
