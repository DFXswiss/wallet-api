import { WALLET_ENVIRONMENTS, validateEnvironment } from '../../src/config/environment';
import { readSyncConfig } from '../../src/sync/config';
import { evmModule } from '../../src/sync/evm/evm-module';
import { SyncMetrics } from '../../src/sync/metrics';
import { SyncContext, coreModule, startSync } from '../../src/sync/sync-app';
import { withSwitchesAsync } from '../environment-switches.fixtures';
import { MemoryLogger, RecordingDb } from '../sync/support/fakes';

const BASE = {
  SYNC_DATABASE_URL: 'postgres://sync@db/wallet',
  SYNC_HEALTH_HOST: '127.0.0.1',
  SYNC_HEALTH_PORT: '0',
};
const WRONG = { SYNC_EVM_ALCHEMY_KEY: 'k', SYNC_EVM_SIMULATOR_ORIGIN: 'https://user:secret@not an origin' };

/** `SyncDatabase` for a service without jobs that write. */
const connect = () =>
  Object.assign(new RecordingDb(), {
    close: async () => undefined,
    transaction: jest.fn(),
  }) as unknown as SyncContext['db'];

/** The answers of `/health` and `/metrics` without what moves with time. */
async function answers(modules: Parameters<typeof startSync>[1]['modules'], env: Record<string, string>) {
  const log = new MemoryLogger();
  const running = await startSync(env, { connect, log, modules });
  try {
    const health = await fetch(`http://127.0.0.1:${running.port}/health`);
    const body = (await health.json()) as { status: string; jobs: { job: string }[]; checks: unknown[] };
    const metrics = await (await fetch(`http://127.0.0.1:${running.port}/metrics`)).text();
    return {
      health: { status: health.status, body: body.status, jobs: body.jobs.map((job) => job.job), checks: body.checks },
      evmMetrics: metrics.split('\n').filter((line) => /evm/i.test(line)),
      log: log.entries.filter((entry) => entry.message !== 'sync service started').map((entry) => entry.message),
    };
  } finally {
    await running.stop();
  }
}

describe.each(WALLET_ENVIRONMENTS)('with the wallet family evm off on %s', (environment) => {
  // The feature dEUROFrankencoin has no job of its own without the family.
  const switches = { walletFamilies: { evm: false }, walletFeatures: { dEUROFrankencoin: true } };
  const off = <T>(work: () => Promise<T>) => withSwitchesAsync(environment, switches, work);

  it.each([
    ['without a variable', {}],
    ['with wrong ones', WRONG],
  ])('has no job, reads no variable, sends nothing and logs nothing %s', async (_name, variables) => {
    const base = { ...BASE, ...variables, ENVIRONMENT: environment };
    const read: string[] = [];
    const env = new Proxy(base, {
      get: (target, name) => {
        read.push(String(name));
        return target[name as keyof typeof target];
      },
    });
    const fetchImpl = jest.fn();
    const openSocket = jest.fn();
    const listenClient = jest.fn();
    const timers = (['setTimeout', 'setInterval'] as const).map((name) => jest.spyOn(global, name));
    const log = new MemoryLogger();
    const metrics = new SyncMetrics();
    const db = new RecordingDb();
    const context = { env, config: readSyncConfig(base), db, metrics, log, trigger: jest.fn() };
    const module = await off(async () =>
      evmModule({ fetchImpl, openSocket, listenClient })(context as unknown as SyncContext),
    );
    // No start either, so nothing begins later.
    expect(module).toEqual({ jobs: [] });
    expect(read).toEqual([]);
    for (const never of [fetchImpl, openSocket, listenClient, ...timers]) {
      expect(never).not.toHaveBeenCalled();
    }
    timers.forEach((timer) => timer.mockRestore());
    expect(log.entries).toEqual([]);
    expect(db.calls).toEqual([]);
    expect(metrics.render()).toBe(new SyncMetrics().render());
  });

  it('answers /health and /metrics as without the module, whatever the variables say', async () => {
    const without = await answers([coreModule], { ...BASE, ENVIRONMENT: environment });
    expect(without).toMatchObject({ health: { status: 200, checks: [] }, evmMetrics: [], log: [] });
    for (const variables of [{}, WRONG]) {
      const env = { ...BASE, ...variables, ENVIRONMENT: environment };
      expect(await off(() => answers([coreModule, evmModule()], env))).toEqual(without);
    }
  });

  it.each([true, false])('starts wallet-api whatever the variables say, with evm %s', async (evm) => {
    const base = {
      ENVIRONMENT: environment,
      DATABASE_URL: 'postgres://wallet@127.0.0.1/wallet',
      WALLET_SESSION_SECRET: 'x'.repeat(32),
    };
    await withSwitchesAsync(environment, { walletFamilies: { evm } }, () => {
      const plain = validateEnvironment(base);
      expect(validateEnvironment({ ...base, ...WRONG })).toEqual({ ...plain, ...WRONG });
    });
  });
});
