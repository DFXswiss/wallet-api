import { bitcoinModule } from './bitcoin/bitcoin-module';
import { Env, SyncConfig, readSyncConfig } from './config';
import { SyncDatabase } from './database';
import { dfxFiatModule } from './dfx/dfx-fiat.module';
import { dfxModule } from './dfx/dfx-module';
import { HealthCheck, HealthServer } from './health-server';
import { JobRunner, SyncJob } from './job-runner';
import { JobStateStore } from './job-state.store';
import { JsonLogger, SyncLogger } from './logger';
import { SyncMetrics } from './metrics';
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

/** The parts of the sync service `SYNC_MODULES` can name; the core part (the database job) always runs. */
export const SYNC_MODULE_NAMES = ['prices', 'bitcoin', 'spark', 'portfolio', 'dfx', 'dfxFiat', 'waystone'] as const;

export type SyncModuleName = (typeof SYNC_MODULE_NAMES)[number];

/**
 * The parts `SYNC_MODULES` names (comma-separated), or null while it is unset or empty: then every part runs, as before
 * the variable. A dedicated worker runs only its part, for example `SYNC_MODULES=waystone` for the shared Waystone
 * worker with a database role of its own (docs/sync-service.md, "Welcome grant"), so it starts no other job and never a
 * second instance of another part. An unknown or empty name stops the start (the message names the variable only).
 */
export function selectedModules(env: Env): ReadonlySet<SyncModuleName> | null {
  const raw = env.SYNC_MODULES?.trim() ?? '';
  if (raw === '') {
    return null;
  }
  const names = raw.split(',').map((name) => name.trim());
  if (names.some((name) => !(SYNC_MODULE_NAMES as readonly string[]).includes(name))) {
    throw new Error(`SYNC_MODULES may name only ${SYNC_MODULE_NAMES.join(', ')}`);
  }
  return new Set(names as SyncModuleName[]);
}

export const defaultDependencies = (env: Env = {}): SyncDependencies => {
  const parts: [SyncModuleName, SyncModuleFactory][] = [
    ['prices', pricesModule],
    ['bitcoin', bitcoinModule()],
    ['spark', sparkModule()],
    ['portfolio', portfolioModule],
    ['dfx', dfxModule()],
    ['dfxFiat', dfxFiatModule()],
    ['waystone', waystoneModule()],
  ];
  const only = selectedModules(env);
  return {
    connect: (url, log) => SyncDatabase.connect(url, log),
    log: new JsonLogger(),
    modules: [coreModule, ...parts.filter(([name]) => only === null || only.has(name)).map(([, factory]) => factory)],
  };
};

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
  deps?: SyncDependencies,
): Promise<RunningSync | undefined> {
  let dependencies = deps;
  try {
    // The default parts follow `SYNC_MODULES` of the process; a wrong value is a start failure like any other.
    dependencies ??= defaultDependencies(proc.env);
    const running = await startSync(proc.env, dependencies);
    const shutdown = () => void running.stop();
    proc.once('SIGTERM', shutdown);
    proc.once('SIGINT', shutdown);
    return running;
  } catch (error) {
    (dependencies?.log ?? new JsonLogger()).error('sync service did not start', { error });
    proc.exitCode = 1;
    return undefined;
  }
}
