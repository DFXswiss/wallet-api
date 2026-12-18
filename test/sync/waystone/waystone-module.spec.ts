import { readSyncConfig } from '../../../src/sync/config';
import type { SyncContext } from '../../../src/sync/sync-app';
import { WAYSTONE_INTERVAL_MS, WAYSTONE_JOB } from '../../../src/sync/waystone/waystone-job';
import { WAYSTONE_SHARED_JOB } from '../../../src/sync/waystone/waystone-shared-job';
import { waystoneModule } from '../../../src/sync/waystone/waystone.module';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { MemoryLogger, RecordingDb } from '../support/fakes';

const NODE = { WAYSTONE_REGTEST_NODE_RPC_PORT: '18443', WAYSTONE_REGTEST_NODE_COOKIE_PATH: '/node/regtest/.cookie' };

function context(env: Record<string, string>, environment = 'loc') {
  const log = new MemoryLogger();
  const base = { ENVIRONMENT: environment, SYNC_DATABASE_URL: 'postgres://sync@127.0.0.1/none', ...env };
  const ctx = {
    env: base,
    config: readSyncConfig(base),
    db: Object.assign(new RecordingDb(), { transaction: jest.fn() }),
    metrics: {},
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

  it('has no job on prd, where BitcoinRegtest is not answered, and says why', async () => {
    const { ctx, log } = context(NODE, 'prd');
    expect((await waystoneModule({ enabled: () => true })(ctx)).jobs).toEqual([]);
    expect(log.messages('warn')).toEqual([
      'waystone regtest node not synced: this environment does not answer BitcoinRegtest',
    ]);
  });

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

  it.each(['loc', 'dev', 'stg'])('registers the job on %s with a configured node', async (environment) => {
    // Unset means isolated only on loc; elsewhere the mode is named.
    const mode = environment === 'loc' ? {} : { WAYSTONE_REGTEST_MODE: 'isolated' };
    const { ctx, log } = context({ ...NODE, ...mode }, environment);
    const module = await waystoneModule({ enabled: () => true, readCookie: async () => 'x:y' })(ctx);
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([[WAYSTONE_JOB, WAYSTONE_INTERVAL_MS]]);
    expect(log.entries).toEqual([]);
  });

  it.each(['dev', 'stg'])(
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
  const SHARED = {
    WAYSTONE_REGTEST_MODE: 'shared',
    WAYSTONE_SHARED_NODE_RPC_PORT: '28443',
    WAYSTONE_SHARED_NODE_COOKIE_PATH: '/run/waystone/rpc.login',
    WAYSTONE_SHARED_SUBMIT_PORT: '28480',
    WAYSTONE_SHARED_SUBMIT_TOKEN_PATH: '/run/waystone/submit.token',
  };
  const MISSING =
    'waystone shared network not configured: WAYSTONE_SHARED_NODE_RPC_PORT, WAYSTONE_SHARED_NODE_COOKIE_PATH, WAYSTONE_SHARED_SUBMIT_PORT and WAYSTONE_SHARED_SUBMIT_TOKEN_PATH are needed';

  it.each(['loc', 'dev'])('registers the shared job on %s, reading the shared node only', async (environment) => {
    const { ctx, log } = context({ ...NODE, ...SHARED }, environment);
    const post = jest.fn(async (_port: number, _auth: string, _body: string) => ({
      status: 200,
      body: JSON.stringify({ result: { chain: 'main', blocks: 1 }, error: null }),
    }));
    const readCookie = jest.fn(async () => 'shared:login');
    const module = await waystoneModule({ enabled: () => true, post, readCookie })(ctx);
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([[WAYSTONE_SHARED_JOB, WAYSTONE_INTERVAL_MS]]);
    expect(log.entries).toEqual([]);
    await module.jobs[0].run();
    expect(readCookie).toHaveBeenCalledWith('/run/waystone/rpc.login');
    expect(post.mock.calls.map(([port, auth, body]) => [port, auth, JSON.parse(body).method])).toEqual([
      [28443, 'shared:login', 'getblockchaininfo'],
    ]);
    expect(log.messages('warn')).toEqual(['waystone shared node unavailable']);
  });

  it.each(['stg', 'prd'])('has no shared job on %s, and says why', async (environment) => {
    const { ctx, log } = context(SHARED, environment);
    expect((await waystoneModule({ enabled: () => true })(ctx)).jobs).toEqual([]);
    expect(log.messages('warn')).toEqual([
      environment === 'prd'
        ? 'waystone regtest node not synced: this environment does not answer BitcoinRegtest'
        : 'waystone shared network not synced: the shared mode runs only on dev and loc',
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
});
