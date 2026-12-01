import type { WalletEnvironment } from '../../config/environment';
import type { SyncModuleFactory } from '../sync-app';
import { SparkSdkLoader } from './sdk-port';
import { SignBridge, SignRequestStore } from './sign-bridge';
import { readSparkSyncConfig } from './spark-config';
import { SparkSyncStore } from './spark-store';
import { SparkWallets } from './spark-wallets';

/** Closed sign requests are purged once an hour. */
export const SPARK_PURGE_INTERVAL_MS = 3_600_000;

export type SparkModuleDependencies = {
  loader: SparkSdkLoader;
  /** The spark family switch of the environment; tests pass their own, production reads the environment config. */
  sparkEnabled?: (environment: WalletEnvironment) => boolean;
};

/**
 * The Spark part of the sync service (docs/spark-spike.md, step S2): the Breez SDK in server mode, one instance per live
 * device session, with signers that forward every call to the device through `spark_sign_request`. Off (no jobs, the
 * SDK never loaded) while the spark family of the environment is off, as in every environment today.
 */
export function sparkModule(deps: SparkModuleDependencies = { loader: new SparkSdkLoader() }): SyncModuleFactory {
  return ({ env, config, db, log }) => {
    const spark = readSparkSyncConfig(env, config.environment, deps.sparkEnabled);
    if (!spark.enabled) {
      return { jobs: [] };
    }
    const signRequests = new SignRequestStore(db);
    const store = new SparkSyncStore(db);
    const bridge = new SignBridge(signRequests, {
      signTimeoutMs: spark.signTimeoutMs,
      loginSignTimeoutMs: spark.loginSignTimeoutMs,
    });
    const wallets = new SparkWallets({ config: spark, loader: deps.loader, bridge, store, log });
    return {
      jobs: [
        { name: 'spark.sessions', intervalMs: spark.sessionIntervalMs, run: () => wallets.reconcile() },
        { name: 'spark.sync', intervalMs: spark.syncIntervalMs, run: () => wallets.syncAll() },
        {
          name: 'spark.requests',
          intervalMs: spark.requestIntervalMs,
          run: async () => {
            await signRequests.expireOverdue();
            await store.expireRequests(spark.requestTimeoutMs);
            await wallets.receives();
            await wallets.sends();
          },
        },
        { name: 'spark.purge', intervalMs: SPARK_PURGE_INTERVAL_MS, run: () => signRequests.purge() },
      ],
      stop: () => wallets.closeAll(),
    };
  };
}
