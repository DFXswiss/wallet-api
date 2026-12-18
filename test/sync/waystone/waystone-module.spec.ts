import { readSyncConfig } from '../../../src/sync/config';
import type { SyncContext } from '../../../src/sync/sync-app';
import { WAYSTONE_INTERVAL_MS, WAYSTONE_JOB } from '../../../src/sync/waystone/waystone-job';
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
    const { ctx, log } = context(NODE, environment);
    const module = await waystoneModule({ enabled: () => true, readCookie: async () => 'x:y' })(ctx);
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([[WAYSTONE_JOB, WAYSTONE_INTERVAL_MS]]);
    expect(log.entries).toEqual([]);
  });
});
