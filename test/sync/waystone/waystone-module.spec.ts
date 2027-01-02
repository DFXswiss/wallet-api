import type { WalletEnvironment } from '../../../src/config/environment';
import { readSyncConfig } from '../../../src/sync/config';
import { SyncDatabase } from '../../../src/sync/database';
import { SyncMetrics } from '../../../src/sync/metrics';
import type { SyncContext } from '../../../src/sync/sync-app';
import { WAYSTONE_INTERVAL_MS, WAYSTONE_JOB } from '../../../src/sync/waystone/waystone-job';
import { GrantReserve } from '../../../src/sync/waystone/waystone-grant-reserve';
import { WAYSTONE_SHARED_JOB } from '../../../src/sync/waystone/waystone-shared-job';
import type { PostJson } from '../../../src/sync/waystone/waystone-node-client';
import { WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { SHARED_POOL_IDLE_MS, waystoneModule } from '../../../src/sync/waystone/waystone.module';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';

const NODE = { WAYSTONE_REGTEST_NODE_RPC_PORT: '18443', WAYSTONE_REGTEST_NODE_COOKIE_PATH: '/node/regtest/.cookie' };

function context(env: Record<string, string>, environment = 'loc') {
  const log = new MemoryLogger();
  const base = { ENVIRONMENT: environment, SYNC_DATABASE_URL: 'postgres://sync@127.0.0.1/none', ...env };
  const ctx = {
    env: base,
    config: readSyncConfig(base),
    db: Object.assign(new RecordingDb(), { transaction: jest.fn() }),
    metrics: new SyncMetrics(),
    log,
    trigger: jest.fn(),
  } as unknown as SyncContext;
  return { ctx, log };
}

describe('Waystone regtest module of the sync service', () => {
  it('has no job and logs nothing while the feature is off, also with a node configured', async () => {
    const { ctx, log } = context(NODE);
    expect((await waystoneModule({ enabled: () => false })(ctx)).jobs).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it('reads the switch of the environment by default (set by the test), in both positions', async () => {
    for (const waystoneRegtest of [false, true]) {
      const { ctx } = context(NODE);
      const module = await withSwitchesAsync('loc', { walletFeatures: { waystoneRegtest } }, () =>
        waystoneModule()(ctx),
      );
      expect(module.jobs.map((job) => job.name)).toEqual(waystoneRegtest ? [WAYSTONE_JOB] : []);
    }
  });

  it.each(['stg', 'prd'])(
    'never runs the isolated mode on %s, also with its node configured, and says why',
    async (environment) => {
      const { ctx, log } = context({ ...NODE, WAYSTONE_REGTEST_MODE: 'isolated' }, environment);
      const readCookie = jest.fn(async () => 'x:y');
      expect((await waystoneModule({ enabled: () => true, readCookie })(ctx)).jobs).toEqual([]);
      expect(readCookie).not.toHaveBeenCalled();
      expect(log.messages('warn')).toEqual([
        'waystone regtest node not synced: the isolated mode runs only on dev and loc',
      ]);
    },
  );

  it.each([
    ['without both variables', {}],
    ['without the cookie path', { WAYSTONE_REGTEST_NODE_RPC_PORT: '18443' }],
    ['without the port', { WAYSTONE_REGTEST_NODE_COOKIE_PATH: '/c' }],
    ['with a port that is no number', { ...NODE, WAYSTONE_REGTEST_NODE_RPC_PORT: '18443x' }],
    ['with port 0', { ...NODE, WAYSTONE_REGTEST_NODE_RPC_PORT: '0' }],
    ['with a port above 65535', { ...NODE, WAYSTONE_REGTEST_NODE_RPC_PORT: '65536' }],
  ])('has no job %s, and says why', async (_case, env) => {
    const { ctx, log } = context(env);
    expect((await waystoneModule({ enabled: () => true })(ctx)).jobs).toEqual([]);
    expect(log.messages('warn')).toEqual([
      'waystone regtest node not configured: WAYSTONE_REGTEST_NODE_RPC_PORT and WAYSTONE_REGTEST_NODE_COOKIE_PATH are unset',
    ]);
  });

  it.each(['loc', 'dev'])('registers the job on %s with a configured node', async (environment) => {
    // Unset means isolated only on loc; elsewhere the mode is named.
    const mode = environment === 'loc' ? {} : { WAYSTONE_REGTEST_MODE: 'isolated' };
    const { ctx, log } = context({ ...NODE, ...mode }, environment);
    const module = await waystoneModule({ enabled: () => true, readCookie: async () => 'x:y' })(ctx);
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([[WAYSTONE_JOB, WAYSTONE_INTERVAL_MS]]);
    expect(log.entries).toEqual([]);
  });

  it.each(['dev', 'stg', 'prd'])(
    'has no job on %s while the mode is not set, also with a node configured',
    async (environment) => {
      const { ctx, log } = context(NODE, environment);
      expect((await waystoneModule({ enabled: () => true })(ctx)).jobs).toEqual([]);
      expect(log.messages('warn')).toEqual([
        'waystone regtest node not synced: WAYSTONE_REGTEST_MODE is not set (outside loc it must be isolated or shared)',
      ]);
    },
  );

  it('has no job for an unknown mode, and says why', async () => {
    const { ctx, log } = context({ ...NODE, WAYSTONE_REGTEST_MODE: 'public' });
    expect((await waystoneModule({ enabled: () => true })(ctx)).jobs).toEqual([]);
    expect(log.messages('warn')).toEqual([
      'waystone regtest node not synced: WAYSTONE_REGTEST_MODE is neither isolated nor shared',
    ]);
  });
});

describe('Waystone shared mode of the sync service (WAYSTONE_REGTEST_MODE=shared)', () => {
  afterEach(() => jest.restoreAllMocks());

  const SHARED = {
    WAYSTONE_REGTEST_MODE: 'shared',
    WAYSTONE_SHARED_NODE_RPC_PORT: '28443',
    WAYSTONE_SHARED_NODE_COOKIE_PATH: '/run/waystone/rpc.login',
    WAYSTONE_SHARED_SUBMIT_PORT: '28480',
    WAYSTONE_SHARED_SUBMIT_TOKEN_PATH: '/run/waystone/submit.token',
  };
  const MISSING =
    'waystone shared network not configured: WAYSTONE_SHARED_NODE_RPC_PORT, WAYSTONE_SHARED_NODE_COOKIE_PATH, WAYSTONE_SHARED_SUBMIT_PORT and WAYSTONE_SHARED_SUBMIT_TOKEN_PATH are needed';

  it.each(['loc', 'dev', 'stg', 'prd'])(
    'registers the shared job on %s, reading the shared node only',
    async (environment) => {
      const { ctx, log } = context({ ...NODE, ...SHARED }, environment);
      const post = jest.fn(async (_port: number, _auth: string, body: string) => ({
        status: 200,
        body: JSON.stringify({ result: { chain: 'main', blocks: 1 }, error: null, id: JSON.parse(body).id }),
      }));
      const readCookie = jest.fn(async () => 'shared:login');
      const call = jest.fn();
      const own = { transaction: jest.fn(), close: jest.fn(async () => undefined) };
      const connect = jest.fn(() => own as unknown as SyncDatabase);
      const deps = { enabled: () => true, grantEnabled: () => false, post, readCookie, call, connect };
      const module = await waystoneModule(deps)(ctx);
      expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        [WAYSTONE_SHARED_JOB, WAYSTONE_INTERVAL_MS],
      ]);
      expect(log.entries).toEqual([]);
      await module.jobs[0].run();
      expect(readCookie).toHaveBeenCalledWith('/run/waystone/rpc.login');
      expect(post.mock.calls.map(([port, auth, body]) => [port, auth, JSON.parse(body).method])).toEqual([
        [28443, 'shared:login', 'getblockchaininfo'],
      ]);
      expect(log.messages('warn')).toEqual(['waystone shared node unavailable']);
      // A node that is not the one of the test network: nothing is handed to the queue, and the one transaction is that of
      // the state of the node.
      expect(call).not.toHaveBeenCalled();
      expect(own.transaction).toHaveBeenCalledTimes(1);
      // The job has a database of its own and never touches the one the other jobs share; it closes with the module.
      expect(connect).toHaveBeenCalledWith(ctx.config.databaseUrl, log);
      expect(ctx.db.transaction).not.toHaveBeenCalled();
      expect(own.close).not.toHaveBeenCalled();
      await module.stop?.();
      expect(own.close).toHaveBeenCalledTimes(1);
    },
  );

  it('gives the job a pool of one connection under a name of its own', async () => {
    const connect = jest.spyOn(SyncDatabase, 'connect');
    try {
      const { ctx, log } = context(SHARED, 'dev');
      const module = await waystoneModule({ enabled: () => true, grantEnabled: () => false })(ctx);
      expect(connect.mock.calls).toEqual([
        [
          ctx.config.databaseUrl,
          log,
          undefined,
          { applicationName: 'wallet-sync-waystone', max: 1, idleTimeoutMs: SHARED_POOL_IDLE_MS },
        ],
      ]);
      // The connection stays open over the pause between two runs.
      expect(SHARED_POOL_IDLE_MS).toBeGreaterThan(WAYSTONE_INTERVAL_MS);
      await module.stop?.();
    } finally {
      connect.mockRestore();
    }
  });

  describe('the reserve of the welcome grant (WAYSTONE_GRANT_RESERVE_KEY)', () => {
    // A test scalar only, never an operator key.
    const TEST_KEY = '01'.repeat(32);
    const logged = (log: MemoryLogger) => JSON.stringify(log.entries);

    it('reads the key only with the grant on, logs only the reserve address, never the key', async () => {
      const { ctx, log } = context({ ...SHARED, WAYSTONE_GRANT_RESERVE_KEY: TEST_KEY }, 'dev');
      const module = await waystoneModule({ enabled: () => true, grantEnabled: () => true })(ctx);
      expect(module.jobs.map((job) => job.name)).toEqual([WAYSTONE_SHARED_JOB]);
      expect(log.messages('info')).toEqual(['waystone welcome grant reserve']);
      expect(log.entries[0].fields).toEqual({ address: GrantReserve.fromHex(TEST_KEY).address });
      expect(logged(log)).not.toContain(TEST_KEY);
      // With the grant off the variable is not read at all, and nothing is logged.
      const off = context({ ...SHARED, WAYSTONE_GRANT_RESERVE_KEY: 'not a key' }, 'dev');
      await waystoneModule({ enabled: () => true, grantEnabled: () => false })(off.ctx);
      expect(off.log.entries).toEqual([]);
    });

    it.each([
      [
        'unset',
        undefined,
        'waystone welcome grant not signed: WAYSTONE_GRANT_RESERVE_KEY is unset, grants stay pending',
      ],
      ['empty', '  ', 'waystone welcome grant not signed: WAYSTONE_GRANT_RESERVE_KEY is unset, grants stay pending'],
      [
        'upper-case hex',
        'AB'.repeat(32),
        'waystone welcome grant not signed: WAYSTONE_GRANT_RESERVE_KEY must be 64 lower-case hex digits, grants stay pending',
      ],
      [
        'zero',
        '00'.repeat(32),
        'waystone welcome grant not signed: WAYSTONE_GRANT_RESERVE_KEY is not a secp256k1 private key, grants stay pending',
      ],
      [
        'the curve order',
        'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141',
        'waystone welcome grant not signed: WAYSTONE_GRANT_RESERVE_KEY is not a secp256k1 private key, grants stay pending',
      ],
    ])(
      'keeps the shared job without a reserve for a key %s, and names only the variable',
      async (_case, key, message) => {
        const env: Record<string, string> = { ...SHARED };
        if (key !== undefined) {
          env.WAYSTONE_GRANT_RESERVE_KEY = key;
        }
        const { ctx, log } = context(env, 'loc');
        const module = await waystoneModule({ enabled: () => true, grantEnabled: () => true })(ctx);
        expect(module.jobs.map((job) => job.name)).toEqual([WAYSTONE_SHARED_JOB]);
        expect(log.messages('warn')).toEqual([message]);
        if (key?.trim()) {
          expect(logged(log)).not.toContain(key);
        }
      },
    );

    it('reads the switch waystoneWelcomeGrant of the environment by default (set by the test)', async () => {
      for (const waystoneWelcomeGrant of [false, true]) {
        const { ctx, log } = context({ ...SHARED }, 'loc');
        await withSwitchesAsync('loc', { walletFeatures: { waystoneRegtest: true, waystoneWelcomeGrant } }, () =>
          waystoneModule()(ctx),
        );
        expect(log.messages('warn')).toEqual(
          waystoneWelcomeGrant
            ? ['waystone welcome grant not signed: WAYSTONE_GRANT_RESERVE_KEY is unset, grants stay pending']
            : [],
        );
      }
    });

    it.each([
      ['the grant on', TEST_KEY, true],
      ['the grant off', TEST_KEY, false],
      ['no reserve key', '', true],
    ])(
      'listens over one connection while it runs, with %s, and closes its own pool after it',
      async (_case, key, on) => {
        const { ctx } = context({ ...SHARED, WAYSTONE_GRANT_RESERVE_KEY: key }, 'dev');
        const connected = jest.spyOn(WaystoneWake.prototype, 'connected');
        const client = new FakeListenClient();
        const listenClient = jest.fn(() => client);
        const close = jest.fn(async () => undefined);
        const connect = () => ({ close, transaction: jest.fn() }) as unknown as SyncDatabase;
        // The node never answers, so every event here is one of the listener.
        const post: PostJson = (_port, _auth, _body, _timeoutMs, signal) =>
          new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
        const readCookie = async () => 'x:y';
        const module = await waystoneModule({
          enabled: () => true,
          grantEnabled: () => on,
          listenClient,
          connect,
          post,
          readCookie,
        })(ctx);
        const trigger = jest.mocked(ctx.trigger);
        expect(listenClient).not.toHaveBeenCalled();
        await module.start?.();
        // Once connected it wakes the job for the grants whose notification nobody heard.
        await pollUntil(() => trigger.mock.calls.length > 0);
        expect(listenClient.mock.calls).toEqual([['postgres://sync@127.0.0.1/none']]);
        expect(client.queries.filter((sql) => sql.startsWith('LISTEN'))).toEqual(['LISTEN "waystone_work"']);
        // The run it asked for; the notification after it asks for the next one.
        await (connected.mock.contexts[0] as WaystoneWake).run(async () => true);
        client.emit('notification', {
          channel: 'waystone_work',
          payload: 'grant:00000000-0000-4000-8000-000000000001',
        });
        await pollUntil(() => trigger.mock.calls.length > 1);
        expect(trigger.mock.calls).toEqual([[WAYSTONE_SHARED_JOB], [WAYSTONE_SHARED_JOB]]);
        expect(close).not.toHaveBeenCalled();
        await module.stop?.();
        expect(client.ended).toBe(true);
        expect(close).toHaveBeenCalledTimes(1);
      },
    );

    it.each(['stg', 'prd'])('takes the key on %s as on dev, and never logs it', async (environment) => {
      const { ctx, log } = context({ ...SHARED, WAYSTONE_GRANT_RESERVE_KEY: TEST_KEY }, environment);
      await waystoneModule({ enabled: () => true, grantEnabled: () => true })(ctx);
      expect(log.entries[0].fields).toEqual({ address: GrantReserve.fromHex(TEST_KEY).address });
      expect(logged(log)).not.toContain(TEST_KEY);
    });
  });

  it('has no shared job in an unknown environment, and says why', async () => {
    const { ctx, log } = context(SHARED);
    const unknown = { ...ctx, config: { ...ctx.config, environment: 'staging' as WalletEnvironment } };
    const module = await waystoneModule({ enabled: () => true, networkEnabled: () => true })(unknown);
    expect(module.jobs).toEqual([]);
    expect(log.messages('warn')).toEqual([
      'waystone shared network not synced: this environment does not run the shared mode',
    ]);
  });

  it.each([
    ['without the node port', 'WAYSTONE_SHARED_NODE_RPC_PORT'],
    ['without the node login', 'WAYSTONE_SHARED_NODE_COOKIE_PATH'],
    ['without the queue port', 'WAYSTONE_SHARED_SUBMIT_PORT'],
    ['without the queue token', 'WAYSTONE_SHARED_SUBMIT_TOKEN_PATH'],
  ])('has no shared job %s, also with the isolated node configured, and says why', async (_case, name) => {
    const { ctx, log } = context({ ...NODE, ...SHARED, [name]: '' }, 'dev');
    expect((await waystoneModule({ enabled: () => true })(ctx)).jobs).toEqual([]);
    expect(log.messages('warn')).toEqual([MISSING]);
  });

  it.each([
    ['isolated', NODE, WAYSTONE_JOB],
    ['shared', SHARED, WAYSTONE_SHARED_JOB],
  ])('wakes the %s job for stored work and for every new tip, until it stops', async (_mode, env, name) => {
    const { ctx, log } = context(env);
    const work = jest.spyOn(WaystoneWake.prototype, 'work');
    const block = jest.spyOn(WaystoneWake.prototype, 'block');
    const connected = jest.spyOn(WaystoneWake.prototype, 'connected');
    const client = new FakeListenClient();
    const asked: unknown[] = [];
    const held: (() => void)[] = [];
    const hashOf = (height: number) => String(height).padStart(64, 'a');
    const module = await waystoneModule({
      enabled: () => true,
      grantEnabled: () => false,
      readCookie: async () => 'x:y',
      listenClient: () => client,
      post: async (_port, _auth, body, _timeoutMs, signal) => {
        const { id, method, params } = JSON.parse(body);
        asked.push([method, params[1]]);
        const height = 100 + asked.length - 1;
        if (asked.length > 1) {
          await new Promise<void>((resolve, reject) => {
            held.push(resolve);
            signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }
        return { status: 200, body: JSON.stringify({ result: { height, hash: hashOf(height) }, error: null, id }) };
      },
    })(ctx);
    const trigger = ctx.trigger as jest.Mock;
    // Nothing is opened before the start.
    expect([client.connected, asked, trigger.mock.calls]).toEqual([false, [], []]);
    await module.start?.();
    // The connection and the first tip: whatever came before is worked off.
    await pollUntil(() => connected.mock.calls.length === 1 && asked.length === 2);
    // One run for both.
    expect(trigger).toHaveBeenCalledTimes(1);
    /** The run the job was triggered for. */
    const ran = () => (connected.mock.contexts[0] as WaystoneWake).run(async () => true);
    await ran();
    expect(client.queries).toEqual(['LISTEN "waystone_work"', expect.stringContaining('AS "time"')]);
    expect([connected.mock.calls.length, work.mock.calls.length]).toEqual([1, 0]);
    const payload = 'payment:00000000-0000-4000-8000-000000000001';
    client.emit('notification', { channel: 'waystone_work', payload });
    await pollUntil(() => trigger.mock.calls.length === 2);
    await ran();
    // The node connects a block.
    held[0]();
    await pollUntil(() => trigger.mock.calls.length === 3 && asked.length === 3);
    expect(new Set(trigger.mock.calls.flat())).toEqual(new Set([name]));
    // A notification names its work, a tip its block.
    expect(work.mock.calls).toEqual([[payload]]);
    expect(block.mock.calls).toEqual([[hashOf(100)], [hashOf(101)]]);
    expect(asked).toEqual([
      ['waitfornewblock', '0'.repeat(64)],
      ['waitfornewblock', hashOf(100)],
      ['waitfornewblock', hashOf(101)],
    ]);
    expect(log.messages('warn')).toEqual([]);
    // What a sender writes never passes for a new connection, an empty payload included.
    client.emit('notification', { channel: 'waystone_work', payload: '' });
    client.emit('notification', { channel: 'waystone_work' });
    expect(connected).toHaveBeenCalledTimes(1);
    expect(log.messages('warn')).toEqual(
      Array(2).fill('waystone event path failed: an event names nothing the service knows'),
    );
    await module.stop?.();
    expect(client.ended).toBe(true);
    expect(asked).toHaveLength(3);
  });

  it.each([
    ['isolated', NODE],
    ['shared', SHARED],
  ])('ends the open calls of the watch and of a running %s job when the service begins to stop', async (_mode, env) => {
    const { ctx, log } = context(env);
    const open: string[] = [];
    const module = await waystoneModule({
      enabled: () => true,
      grantEnabled: () => false,
      readCookie: async () => 'x:y',
      listenClient: () => new FakeListenClient(),
      post: (_port, _auth, body, _timeoutMs, signal) =>
        new Promise((_resolve, reject) => {
          open.push(JSON.parse(body).method);
          signal?.addEventListener('abort', () => reject(new Error('the call was ended')));
        }),
    })(ctx);
    await module.start?.();
    const running = module.jobs[0].run();
    await pollUntil(() => open.length === 2);
    expect([...open].sort()).toEqual(['getblockchaininfo', 'waitfornewblock']);
    // As the service stops: first every module is told, then the runs are waited for, then the modules stop.
    module.stopping?.();
    await running;
    await module.stop?.();
    expect(open).toHaveLength(2);
    expect(log.messages('warn')).toEqual([]);
    expect(log.messages('info')).toContain('waystone run ended by the stop of the service');
    expect((ctx.db as unknown as RecordingDb).calls).toEqual([]);
  });

  // The network Waystone (README.md, "Wallet networks"): switched off, the sync part fails closed as the routes do.
  it.each([
    ['isolated', NODE, 'loc'],
    [
      'shared, with the welcome grant on',
      {
        WAYSTONE_REGTEST_MODE: 'shared',
        WAYSTONE_SHARED_NODE_RPC_PORT: '18443',
        WAYSTONE_SHARED_NODE_COOKIE_PATH: '/c',
        WAYSTONE_SHARED_SUBMIT_PORT: '18500',
        WAYSTONE_SHARED_SUBMIT_TOKEN_PATH: '/t',
      },
      'dev',
    ],
  ])(
    'has no job in the %s mode while the network Waystone is switched off, and says why',
    async (_mode, env, environment) => {
      const { ctx, log } = context(env, environment);
      const module = await waystoneModule({
        enabled: () => true,
        grantEnabled: () => true,
        networkEnabled: () => false,
      })(ctx);
      expect(module.jobs).toEqual([]);
      expect(log.messages('warn')).toEqual(['waystone regtest node not synced: the network Waystone is switched off']);
    },
  );

  it('reads the network switch of the environment file by default, in both positions', async () => {
    for (const Waystone of [false, true]) {
      const { ctx } = context(NODE);
      const module = await withSwitchesAsync('loc', { walletNetworks: { Waystone } }, () =>
        waystoneModule({ enabled: () => true, readCookie: async () => 'x:y' })(ctx),
      );
      expect(module.jobs.map((job) => job.name)).toEqual(Waystone ? [WAYSTONE_JOB] : []);
    }
  });
});
