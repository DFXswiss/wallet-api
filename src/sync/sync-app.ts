import { bitcoinModule } from './bitcoin/bitcoin-module';
import { Env, SyncConfig, readSyncConfig } from './config';
import { SyncDatabase } from './database';
import { dfxFiatModule } from './dfx/dfx-fiat.module';
import { dfxModule } from './dfx/dfx-module';
import { HealthCheck, HealthServer } from './health-server';
import { JobRunner, SyncJob } from './job-runner';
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
  /** Runs a job now, for example after a notification. */
  trigger(job: string): void;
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
    waystoneModule(),
    openCryptoPayModule(),
  ],
});

export type RunningSync = {
  port: number;
  runner: JobRunner;
  stop(): Promise<void>;
};

/** Builds and starts the sync service: database, modules, job runner, health listener. */
export async function startSync(env: Env, deps: SyncDependencies): Promise<RunningSync> {
  const config = readSyncConfig(env);
  const db = deps.connect(config.databaseUrl, deps.log);
  const metrics = new SyncMetrics();
  const modules: SyncModule[] = [];
  let runner: JobRunner | undefined;
  const context: SyncContext = {
    env,
    config,
    db,
    metrics,
    log: deps.log,
    trigger: (job) => runner?.trigger(job),
  };
  try {
    for (const factory of deps.modules) {
      modules.push(await factory(context));
    }
    runner = new JobRunner(
      modules.flatMap((module) => module.jobs),
      new JobStateStore(db),
      metrics,
      deps.log,
      config.staleAfterMs,
    );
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
    jobs: activeRunner.health().map((job) => job.job),
    port,
  });
  let stopping: Promise<void> | undefined;
  return {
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
    const running = await startSync(proc.env, deps);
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
