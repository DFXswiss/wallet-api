import type { WalletEnvironment } from '../../config/environment';
import { SPARK_CHANNELS } from '../../spark/spark.store';
import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import type { SyncModuleFactory } from '../sync-app';
import { SparkSdkLoader } from './sdk-port';
import { createSparkSimulator } from './simulator/spark-simulator';
import { SignBridge, SignRequestStore } from './sign-bridge';
import { SparkAddressStore } from './spark-address-store';
import { SparkAddresses } from './spark-addresses';
import { sparkBackendLoader } from './spark-backend';
import { SparkChainService } from './spark-chain-service';
import { readSparkSyncConfig } from './spark-config';
import { SparkSyncStore } from './spark-store';
import { SparkWallets } from './spark-wallets';

/** Closed sign requests are purged once an hour. */
export const SPARK_PURGE_INTERVAL_MS = 3_600_000;

export const SPARK_JOBS = {
  sessions: 'spark.sessions',
  sync: 'spark.sync',
  requests: 'spark.requests',
  purge: 'spark.purge',
  address: 'spark.address',
} as const;

export type SparkModuleDependencies = {
  loader: SparkSdkLoader;
  /** The spark family switch of the environment; tests pass their own, production reads the environment config. */
  sparkEnabled?: (environment: WalletEnvironment) => boolean;
  /** The wallet feature `lightningAddress`; tests pass their own, production reads the environment config. */
  lightningAddressEnabled?: (environment: WalletEnvironment) => boolean;
  /** The `LISTEN` connection that wakes the jobs and the signer bridge; `pg` by default. */
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
};

/**
 * The Spark part of the sync service (docs/spark-spike.md, step S2): the Breez SDK in server mode, one instance per live
 * device session, with signers that forward every call to the device through `spark_sign_request`; outside `prd` the
 * Spark simulator stands in for the SDK (`spark-backend.ts`, `simulator/`). Off (no jobs, the SDK never loaded) while the
 * spark family of the environment is off (`src/config/environments/<env>.ts`).
 *
 * The jobs poll; a database listener wakes them when wallet-api writes: a session started or ended (`spark.sessions`),
 * a receive or send request or a signature (`spark.requests`), and a sign answer (the waiting signer call).
 */
export function sparkModule(deps: SparkModuleDependencies = { loader: new SparkSdkLoader() }): SyncModuleFactory {
  return ({ env, config, db, metrics, log, trigger }) => {
    const spark = readSparkSyncConfig(env, config.environment, deps.sparkEnabled, deps.lightningAddressEnabled);
    if (!spark.enabled) {
      return { jobs: [] };
    }
    // Outside `prd` the wallets run on the simulator (spark-backend.ts); the SDK's loader is then never called.
    const simulator =
      spark.backend.kind === 'simulator'
        ? createSparkSimulator({ storage: spark.storage, faucet: spark.backend.faucet })
        : undefined;
    const signRequests = new SignRequestStore(db);
    const store = new SparkSyncStore(db);
    const bridge = new SignBridge(signRequests, {
      signTimeoutMs: spark.signTimeoutMs,
      loginSignTimeoutMs: spark.loginSignTimeoutMs,
    });
    // The Lightning address (docs/lightning-address.md): its job exists only while the feature is on.
    const addresses = spark.lightningAddress
      ? new SparkAddresses({ config: spark.lightningAddress, store: new SparkAddressStore(db), log })
      : undefined;
    const wallets = new SparkWallets({
      config: spark,
      loader: sparkBackendLoader(spark.backend, config.environment, deps.loader, simulator),
      bridge,
      store,
      chain: new SparkChainService(db),
      log,
      addresses,
    });
    const listener = new DatabaseListener(
      config.databaseUrl,
      log,
      metrics,
      deps.listenOptions ?? DEFAULT_LISTEN_OPTIONS,
      deps.listenClient ?? pgListenClient,
    );
    listener.on(SPARK_CHANNELS.session, () => trigger(SPARK_JOBS.sessions));
    listener.on(SPARK_CHANNELS.receive, () => trigger(SPARK_JOBS.requests));
    listener.on(SPARK_CHANNELS.send, () => trigger(SPARK_JOBS.requests));
    listener.on(SPARK_CHANNELS.signAnswer, () => bridge.wake());
    return {
      jobs: [
        { name: SPARK_JOBS.sessions, intervalMs: spark.sessionIntervalMs, run: () => wallets.reconcile() },
        { name: SPARK_JOBS.sync, intervalMs: spark.syncIntervalMs, run: () => wallets.syncAll() },
        {
          name: SPARK_JOBS.requests,
          intervalMs: spark.requestIntervalMs,
          run: async () => {
            await signRequests.expireOverdue();
            await store.expireRequests(spark.requestTimeoutMs);
            await wallets.requests();
          },
        },
        { name: SPARK_JOBS.purge, intervalMs: SPARK_PURGE_INTERVAL_MS, run: () => signRequests.purge() },
        ...(addresses
          ? [{ name: SPARK_JOBS.address, intervalMs: spark.sessionIntervalMs, run: () => wallets.addresses() }]
          : []),
      ],
      start: async () => {
        listener.start();
      },
      stop: async () => {
        await listener.stop();
        bridge.stop();
        await wallets.closeAll();
        await simulator?.close();
      },
    };
  };
}
