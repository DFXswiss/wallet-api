import { SyncDatabase } from '../../src/sync/database';
import {
  SyncDependencies,
  SyncModuleFactory,
  coreModule,
  databaseJob,
  defaultDependencies,
  independentModule,
  runFromProcess,
  startSync,
} from '../../src/sync/sync-app';
import { portfolioModule } from '../../src/sync/portfolio/portfolio.module';
import { pricesModule } from '../../src/sync/prices/prices.module';
import { pollUntil } from '../support/poll';
import { MemoryLogger } from './support/fakes';

const env = {
  ENVIRONMENT: 'loc',
  SYNC_DATABASE_URL: 'postgres://sync@db/wallet',
  SYNC_HEALTH_HOST: '127.0.0.1',
  SYNC_HEALTH_PORT: '0',
};

function fakeDb() {
  const pool = {
    query: jest.fn(async () => ({ rows: [] })),
    connect: jest.fn(),
    end: jest.fn(async () => undefined),
  };
  return { db: new SyncDatabase(pool), pool };
}

function deps(modules: SyncModuleFactory[], db = fakeDb().db): SyncDependencies & { log: MemoryLogger } {
  return { connect: () => db, log: new MemoryLogger(), modules };
}

describe('startSync', () => {
  it('starts the jobs of every module and the health listener, and stops them in reverse order', async () => {
    const order: string[] = [];
    const { db, pool } = fakeDb();
    let triggered: ((job: string) => void) | undefined;
    const run = jest.fn(async () => undefined);
    const first: SyncModuleFactory = async (context) => {
      triggered = context.trigger;
      expect(context.config.environment).toBe('loc');
      expect(context.env).toBe(env);
      return {
        jobs: [{ name: 'first', intervalMs: 60_000, run }],
        start: async () => void order.push('start first'),
        stop: async () => void order.push('stop first'),
        checks: () => [{ name: 'first.index', status: 'degraded', reason: 'behind' }],
      };
    };
    const second: SyncModuleFactory = () => ({
      jobs: [],
      stop: async () => {
        order.push('stop second');
        throw new Error('stop failed');
      },
    });
    const dependencies = deps([coreModule, first, second], db);
    const running = await startSync(env, dependencies);
    let stopped = false;
    try {
      expect(running.runner.health().map((job) => job.job)).toEqual(['database', 'first']);
      const health = await fetch(`http://127.0.0.1:${running.port}/health`);
      expect(health.status).toBe(200);
      // The checks of the modules reach /health.
      expect(await health.json()).toMatchObject({
        status: 'degraded',
        checks: [{ name: 'first.index', status: 'degraded', reason: 'behind' }],
      });
      triggered?.('first');
      // Polls until the job ran; no deadline of its own, and it ends with the test (test/support/poll.ts).
      await pollUntil(() => run.mock.calls.length > 0);
      expect(run).toHaveBeenCalled();
      expect(pool.query).toHaveBeenCalledWith('SELECT 1', []);
      stopped = true;
      await Promise.all([running.stop(), running.stop()]);
    } finally {
      // Also when a wait ended with the test or a check failed before: the server and the job runner are closed.
      if (!stopped) {
        await running.stop();
      }
    }
    expect(order).toEqual(['start first', 'stop second', 'stop first']);
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(dependencies.log.messages()).toEqual([
      'sync service started',
      'module did not stop cleanly',
      'sync service stopped',
    ]);
  });

  it('closes what it opened when a module fails to start', async () => {
    const { db, pool } = fakeDb();
    pool.end.mockRejectedValueOnce(new Error('already closed'));
    const stop = jest.fn(async () => {
      throw new Error('ignored');
    });
    const dependencies = deps(
      [
        () => ({ jobs: [], stop }),
        () => ({
          jobs: [],
          start: async () => {
            throw new Error('electrum unreachable');
          },
        }),
      ],
      db,
    );
    await expect(startSync(env, dependencies)).rejects.toThrow('electrum unreachable');
    expect(stop).toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalled();
  });

  it('runs without an independent module that cannot be built, and with one that cannot be started', async () => {
    const run = jest.fn(async () => undefined);
    const dependencies = deps([
      coreModule,
      independentModule(() => {
        throw new Error('not built');
      }),
      independentModule(() => ({
        jobs: [{ name: 'apart', intervalMs: 60_000, run }],
        start: async () => {
          throw new Error('not started');
        },
      })),
      independentModule(() => ({ jobs: [{ name: 'plain', intervalMs: 60_000, run }] })),
    ]);
    const running = await startSync(env, dependencies);
    try {
      expect(running.runner.health().map((job) => [job.job, job.independent])).toEqual([
        ['database', undefined],
        ['apart', true],
        ['plain', true],
      ]);
      expect(dependencies.log.entries.filter((entry) => entry.level === 'error')).toEqual([
        {
          level: 'error',
          message: 'independent sync module left out: it was not built',
          fields: { error: new Error('not built') },
        },
        {
          level: 'error',
          message: 'independent sync module did not start',
          fields: { error: new Error('not started') },
        },
      ]);
    } finally {
      await running.stop();
    }
  });

  it('refuses a configuration error before it opens anything', async () => {
    const connect = jest.fn();
    await expect(startSync({ ENVIRONMENT: 'loc' }, { connect, log: new MemoryLogger(), modules: [] })).rejects.toThrow(
      'SYNC_DATABASE_URL is required',
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it('closes the database also when that fails on stop', async () => {
    const { db, pool } = fakeDb();
    pool.end.mockRejectedValueOnce(new Error('gone'));
    const running = await startSync(env, deps([], db));
    await running.stop();
  });

  it('has a database job and default dependencies', async () => {
    const { db, pool } = fakeDb();
    const job = databaseJob(db);
    expect(job).toMatchObject({ name: 'database', intervalMs: 15_000 });
    await job.run();
    expect(pool.query).toHaveBeenCalledWith('SELECT 1', []);
    const defaults = defaultDependencies();
    // The core, prices, Bitcoin, Spark, LNURL, portfolio, DFX history, fiat balance, swap, Waystone regtest, EVM,
    // OpenCryptoPay and balance reload modules (Spark has no jobs while the spark family is off, the LNURL lookups none unless spark and the
    // lookup lnurl or the feature openCryptoPay are on, the portfolio none while its feature is off, the DFX history none
    // while the feature dfxHistory is off, the fiat balances none while the feature fiatBalances is off, the swap assets
    // none while the feature dfxSwap is off, the Waystone regtest node none while the feature waystoneRegtest is off or
    // its node is not configured, the EVM module none while the family evm is off, the OpenCryptoPay payments none while
    // the feature openCryptoPay is off).
    expect(defaults.modules).toHaveLength(13);
    expect(defaults.modules.slice(0, 2)).toEqual([coreModule, pricesModule]);
    expect(defaults.modules[5]).toBe(portfolioModule);
    const connected = defaults.connect('postgres://nobody@127.0.0.1:1/none', new MemoryLogger());
    await connected.close();
  });
});

describe('runFromProcess', () => {
  it('starts and stops on SIGTERM', async () => {
    const handlers = new Map<string, () => void>();
    const proc = { env, once: (signal: string, handler: () => void) => handlers.set(signal, handler) };
    const running = await runFromProcess(proc, deps([]));
    // The service is stopped in finally, so a failed expectation does not leave its jobs running after the test.
    try {
      expect(running).toBeDefined();
      expect([...handlers.keys()]).toEqual(['SIGTERM', 'SIGINT']);
      handlers.get('SIGTERM')?.();
    } finally {
      await running?.stop();
    }
  });

  it('stops and sets the exit code when a running job ends the service', async () => {
    const { db, pool } = fakeDb();
    const failing: SyncModuleFactory = (context) => ({
      jobs: [{ name: 'wrong', intervalMs: 60_000, run: async () => context.fatal?.(new Error('another chain')) }],
    });
    const dependencies = deps([failing], db);
    const proc: { env: Record<string, string>; exitCode?: number | string; once: jest.Mock } = { env, once: jest.fn() };
    const running = await runFromProcess(proc, dependencies);
    await pollUntil(() => dependencies.log.messages().includes('sync service stopped'));
    await running?.stop();
    expect(proc.exitCode).toBe(1);
    expect(dependencies.log.entries.find((entry) => entry.message === 'sync service ends')).toMatchObject({
      level: 'error',
      fields: { error: new Error('another chain') },
    });
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('stops when a running job ends the service, also when nobody listens for it', async () => {
    const { db, pool } = fakeDb();
    const failing: SyncModuleFactory = (context) => ({
      jobs: [{ name: 'wrong', intervalMs: 60_000, run: async () => context.fatal?.(new Error('another chain')) }],
    });
    const dependencies = deps([failing], db);
    const running = await startSync(env, dependencies);
    await pollUntil(() => dependencies.log.messages().includes('sync service stopped'));
    await running.stop();
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('sets the exit code when the start fails', async () => {
    const dependencies = deps([]);
    const proc: { env: Record<string, string>; exitCode?: number | string; once: jest.Mock } = {
      env: { ENVIRONMENT: 'loc' },
      once: jest.fn(),
    };
    await expect(runFromProcess(proc, dependencies)).resolves.toBeUndefined();
    expect(proc.exitCode).toBe(1);
    expect(dependencies.log.messages('error')).toEqual(['sync service did not start']);
  });

  it('reads process and the default dependencies when none are given', async () => {
    const saved = process.exitCode;
    const write = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const savedUrl = process.env.SYNC_DATABASE_URL;
    delete process.env.SYNC_DATABASE_URL;
    try {
      await expect(runFromProcess()).resolves.toBeUndefined();
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = saved;
      process.env.SYNC_DATABASE_URL = savedUrl;
      write.mockRestore();
    }
  });
});
