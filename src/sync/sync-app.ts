import { BalanceReloadSyncStore, BalanceReloads } from './balances/balance-reloads';
import { balancesModule } from './balances/balances.module';
import { bitcoinModule } from './bitcoin/bitcoin-module';
import { Env, SyncConfig, readSyncConfig } from './config';
import { SyncDatabase } from './database';
import { dfxFiatModule } from './dfx/dfx-fiat.module';
import { dfxModule } from './dfx/dfx-module';
import { dfxSwapModule } from './dfx/dfx-swap.module';
import { evmModule } from './evm/evm-module';
import { HealthCheck, HealthServer } from './health-server';
import { JobEvent, JobRunner, SyncJob } from './job-runner';
import { JobStateStore } from './job-state.store';
import { lnurlModule } from './lnurl/lnurl-module';
import { JsonLogger, SyncLogger } from './logger';
import { SyncMetrics } from './metrics';
import { openCryptoPayModule } from './open-crypto-pay/open-crypto-pay-module';
import { portfolioModule } from './portfolio/portfolio.module';
import { pricesModule } from './prices/prices.module';
import { sparkModule } from './spark/spark-module';
import { waystoneModule } from './waystone/waystone.module';

/** What a part of the sync service (Bitcoin, prices, Spark, later lookups, ...) gets when it is built. */
export type SyncContext = {
  env: Env;
  config: SyncConfig;
  db: SyncDatabase;
  metrics: SyncMetrics;
  log: SyncLogger;
  /** Runs a job now, for example after a notification; `event` tells it which input is new. */
  trigger(job: string, event?: JobEvent): void;
  /**
   * Ends the service while it runs, with exit code 1: for what no retry and no other part can repair, such as a
   * provider of the wrong chain. During the start a module throws instead. `startSync` always sets it.
   */
  fatal?(error: unknown): void;
  /**
   * The reloads of the balances accounts ask for (docs/sync-service.md, "Reload of the balances"): a module that reads
   * balances registers each of its sources while it is built. `startSync` always sets it.
   */
  balanceReloads?: BalanceReloads;
};

/**
 * A part of the sync service: its jobs, optionally connections it opens before and closes after them, and checks for
 * `/health` besides the jobs.
 */
export type SyncModule = {
  jobs: SyncJob[];
  start?(): Promise<void>;
  /** The service begins to stop: called before it waits for the running jobs, so no new work starts meanwhile. */
  stopping?(): void;
  stop?(): Promise<void>;
  checks?(): HealthCheck[];
};

export type SyncModuleFactory = (context: SyncContext) => Promise<SyncModule> | SyncModule;

/** Checks that the database answers; keeps `/health` honest when no other job is configured. */
export function databaseJob(db: SyncDatabase, intervalMs = 15_000): SyncJob {
  return {
    name: 'database',
    intervalMs,
    run: async () => {
      await db.query('SELECT 1');
    },
  };
}

export const coreModule: SyncModuleFactory = ({ db }) => ({ jobs: [databaseJob(db)] });

/**
 * A module no other part of the service depends on, whose failure stops nothing else: when it cannot be built or
 * started, the error is logged and the service runs without that step, and its jobs are `independent` (job-runner.ts).
 * The test network of the Waystone experiment is one: its node never decides on a function with real value.
 */
export function independentModule(factory: SyncModuleFactory): SyncModuleFactory {
  return async (context) => {
    let module: SyncModule;
    try {
      module = await factory(context);
    } catch (error) {
      context.log.error('independent sync module left out: it was not built', { error });
      return { jobs: [] };
    }
    return {
      ...module,
      jobs: module.jobs.map((job) => ({ ...job, independent: true })),
      start: async () => {
        try {
          await module.start?.();
        } catch (error) {
          context.log.error('independent sync module did not start', { error });
        }
      },
    };
  };
}

export type SyncDependencies = {
  connect(url: string, log: SyncLogger): SyncDatabase;
  log: SyncLogger;
  modules: readonly SyncModuleFactory[];
};

export const defaultDependencies = (): SyncDependencies => ({
  connect: (url, log) => SyncDatabase.connect(url, log),
  log: new JsonLogger(),
  modules: [
    coreModule,
    pricesModule,
    bitcoinModule(),
    sparkModule(),
    lnurlModule(),
    portfolioModule,
    dfxModule(),
    dfxFiatModule(),
    dfxSwapModule(),
    independentModule(waystoneModule()),
    evmModule(),
    openCryptoPayModule(),
    balancesModule(),
  ],
});

export type RunningSync = {
  port: number;
  runner: JobRunner;
  stop(): Promise<void>;
};

/**
 * Builds and starts the sync service: database, modules, job runner, health listener. `onFatal` is told when a module
 * ends the running service (`SyncContext.fatal`), before it stops.
 */
export async function startSync(
  env: Env,
  deps: SyncDependencies,
  onFatal: () => void = () => undefined,
): Promise<RunningSync> {
  const config = readSyncConfig(env);
  const db = deps.connect(config.databaseUrl, deps.log);
  const metrics = new SyncMetrics();
  const modules: SyncModule[] = [];
  let jobs: SyncJob[] = [];
  let runner: JobRunner | undefined;
  let running: RunningSync | undefined = undefined;
  const trigger = (job: string) => runner?.trigger(job);
  const context: SyncContext = {
    env,
    config,
    db,
    metrics,
    log: deps.log,
    trigger: (job, event) => runner?.trigger(job, event),
    balanceReloads: new BalanceReloads(new BalanceReloadSyncStore(db), deps.log, trigger),
    fatal: (error) => {
      deps.log.error('sync service ends', { error });
      onFatal();
      // Not awaited: the job that calls this is one of those `stop` waits for.
      void running?.stop();
    },
  };
  try {
    for (const factory of deps.modules) {
      modules.push(await factory(context));
    }
    jobs = modules.flatMap((module) => module.jobs);
    runner = new JobRunner(jobs, new JobStateStore(db), metrics, deps.log, config.staleAfterMs);
    for (const module of modules) {
      await module.start?.();
    }
  } catch (error) {
    await Promise.all(modules.map((module) => module.stop?.().catch(() => undefined)));
    await db.close().catch(() => undefined);
    throw error;
  }
  const activeRunner = runner;
  const server = new HealthServer(
    {
      health: () => activeRunner.health(),
      checks: () => modules.flatMap((module) => module.checks?.() ?? []),
    },
    metrics,
  );
  const port = await server.listen(config.health.port, config.health.host);
  activeRunner.start();
  deps.log.info('sync service started', {
    environment: config.environment,
    jobs: jobs.map((job) => job.name),
    port,
  });
  let stopping: Promise<void> | undefined;
  running = {
    port,
    runner: activeRunner,
    stop: () => {
      stopping ??= (async () => {
        modules.forEach((module) => module.stopping?.());
        await activeRunner.stop();
        for (const module of [...modules].reverse()) {
          await module.stop?.().catch((error) => deps.log.warn('module did not stop cleanly', { error }));
        }
        await server.close();
        await db.close().catch(() => undefined);
        deps.log.info('sync service stopped');
      })();
      return stopping;
    },
  };
  return running;
}

type ProcessLike = {
  env: Env;
  exitCode?: number | string;
  once(signal: 'SIGTERM' | 'SIGINT', handler: () => void): unknown;
};

/** The start of the `wallet-sync` process: runs until SIGTERM or SIGINT. */
export async function runFromProcess(
  proc: ProcessLike = process,
  deps: SyncDependencies = defaultDependencies(),
): Promise<RunningSync | undefined> {
  try {
    const running = await startSync(proc.env, deps, () => {
      proc.exitCode = 1;
    });
    const shutdown = () => void running.stop();
    proc.once('SIGTERM', shutdown);
    proc.once('SIGINT', shutdown);
    return running;
  } catch (error) {
    deps.log.error('sync service did not start', { error });
    proc.exitCode = 1;
    return undefined;
  }
}
