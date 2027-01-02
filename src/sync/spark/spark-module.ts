import type { WalletEnvironment } from '../../config/environment';
import { readWalletNetworks } from '../../config/wallet-networks';
import { SPARK_CHANNELS } from '../../spark/spark.store';
import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import { switchesOf } from '../config';
import { Queryable, SyncDatabase } from '../database';
import { MATCH_JOB } from '../dfx/dfx-module';
import type { SyncLogger } from '../logger';
import { PORTFOLIO_JOB } from '../portfolio/portfolio.module';
import type { SyncModuleFactory } from '../sync-app';
import { CheckStorage } from './check-storage';
import { followClaimCalls } from './claim-calls';
import { ClaimFetch, OperatorClaimLeaves, SessionStorage, WAITING_SESSION_MS, claimOperators } from './claim-leaves';
import type { WaitingSource } from './incoming-checks';
import { followEvents } from './operator-events';
import { SparkSdkLoader } from './sdk-port';
import { SignBridge, SignRequestStore } from './sign-bridge';
import { LeafStore, PostgresLeafStore } from './sign-context';
import { SparkAddressStore } from './spark-address-store';
import { SparkAddresses } from './spark-addresses';
import { SparkChainService } from './spark-chain-service';
import { SparkLeafKeyStore, StoredLeafKeys } from './spark-leaf-key-store';
import { readSparkSyncConfig } from './spark-config';
import { SparkSyncStore } from './spark-store';
import { ClaimLeafSource, OperatorEventSource, SparkWallets } from './spark-wallets';

/**
 * Closed sign requests and leaf keys past their retention (`SPARK_LEAF_KEY_RETENTION_DAYS`) are purged once an hour.
 */
export const SPARK_PURGE_INTERVAL_MS = 3_600_000;

export const SPARK_JOBS = {
  sessions: 'spark.sessions',
  sync: 'spark.sync',
  incoming: 'spark.incoming',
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
  /**
   * The switches of the networks Spark and Lightning (README.md, "Wallet networks") of the environment's own file, as
   * wallet-api reads them (`createWalletNetworks`); tests pass their own, production reads the environment config.
   */
  networks?: (environment: WalletEnvironment) => { spark: boolean; lightning: boolean };
  /** The `LISTEN` connection that wakes the jobs and the signer bridge; `pg` by default. */
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
  /**
   * Opens the connections to the SDK's Postgres storage: one for the leaf data (`SyncDatabase.connect` by default) and
   * one for the checks (`CheckStorage` by default).
   */
  connectStorage?: (url: string, log: SyncLogger) => Queryable & { close(): Promise<void> };
  /** The HTTP calls to the coordinator (`claim-leaves.ts`); `fetch` by default. */
  claimFetch?: ClaimFetch;
  /**
   * Where the leaves of the wallets are read, in place of the SDK's Postgres leaf store (`PostgresLeafStore`). No
   * deployed server sets it; the hermetic sync service hands over the leaves of the Spark simulator, which keeps no SDK
   * storage (test/support/sync-hermetic.ts).
   */
  leafStore?: LeafStore;
  /**
   * Where the leaves of a pending transfer are read, for every SDK configuration, in place of its coordinator
   * (`claimLeafSources`). No deployed server sets it; the hermetic sync service hands over the simulator's.
   */
  claimLeaves?: ClaimLeafSource;
};

/**
 * The switches of the networks Spark and Lightning of the environment's own file (`walletNetworks.Spark`,
 * `walletNetworks.Lightning`), as wallet-api reads them (`createWalletNetworks`): the default of `networks`.
 */
export function readSparkNetworks(environment: WalletEnvironment): { spark: boolean; lightning: boolean } {
  const switches = readWalletNetworks(environment);
  return { spark: switches.Spark, lightning: switches.Lightning };
}

/**
 * The configuration the wallets are built with: while the network Lightning is switched off, without the Lightning
 * address, so the SDK instances are built without its domain (step L0 of docs/lightning-address.md) and no sync asks
 * for a metadata signature of the LNURL server; otherwise as read.
 */
export function walletsConfig<T extends { lightningAddress?: unknown }>(spark: T, networks: { lightning: boolean }): T {
  return networks.lightning ? spark : { ...spark, lightningAddress: undefined };
}

/**
 * Makes, for the configuration the SDK instances are built with, the source of the leaves of pending transfers over
 * `storage` (the SDK's Postgres storage, for the operator session) and the operators of that configuration;
 * undefined for a configuration that names no coordinator it can ask.
 */
export function claimLeafSources(
  storage: Queryable,
  claimFetch?: ClaimFetch,
): (sdkConfig: unknown) => ClaimLeafSource | undefined {
  return (sdkConfig) => {
    const operators = claimOperators(sdkConfig);
    if (!operators) {
      return undefined;
    }
    const source = new OperatorClaimLeaves(storage, operators, claimFetch);
    return (identityPublicKey, request) => source.leaves(identityPublicKey, request);
  };
}

/**
 * Makes, like `claimLeafSources` and from the same storage and operators, the source that says which transfers wait for
 * a wallet; undefined for a configuration that names no coordinator it can ask.
 */
export function waitingSources(
  storage: SessionStorage,
  claimFetch?: ClaimFetch,
): (sdkConfig: unknown) => WaitingSource | undefined {
  return (sdkConfig) => {
    const operators = claimOperators(sdkConfig);
    if (!operators) {
      return undefined;
    }
    const source = new OperatorClaimLeaves(storage, operators, claimFetch);
    return (identityPublicKey, signal, admit) => source.waiting(identityPublicKey, signal, admit);
  };
}

/**
 * Makes, like `waitingSources`, the source of the operators' events and of the quick answers that are stored around
 * them; undefined for a configuration that names no coordinator it can ask.
 */
export function eventSources(
  storage: SessionStorage,
  claimFetch?: ClaimFetch,
): (sdkConfig: unknown) => OperatorEventSource | undefined {
  return (sdkConfig) => {
    const operators = claimOperators(sdkConfig);
    if (!operators) {
      return undefined;
    }
    const source = new OperatorClaimLeaves(storage, operators, claimFetch);
    return {
      follow: followEvents(
        operators,
        (identity, signal) => source.sessionToken(identity, WAITING_SESSION_MS, signal),
        claimFetch,
      ),
      balance: (identity, signal) => source.balance(identity, signal),
      waiting: (identity, signal) => source.waiting(identity, signal, () => true),
      recent: (identity, sinceMs, signal) => source.recent(identity, sinceMs, signal),
      named: (identity, ids, signal) => source.named(identity, ids, signal),
      claims: followClaimCalls(operators, (token) => source.sessionOwner(token)),
    };
  };
}

/**
 * Where the wallets read leaf data: the sources given in `deps`, else the SDK's leaf store in `storage` and, for a
 * claim, the coordinator of the operators the SDK instances are built with, asked with the operator session each
 * instance keeps in the same storage. Without either, no sign context is handed over (`sign-context`).
 */
export function leafSources(
  deps: Pick<SparkModuleDependencies, 'leafStore' | 'claimLeaves' | 'claimFetch'>,
  storage: Queryable | undefined,
): { leaves?: LeafStore; claimLeaves?: (sdkConfig: unknown) => ClaimLeafSource | undefined } {
  const { claimLeaves } = deps;
  return {
    leaves: deps.leafStore ?? (storage && new PostgresLeafStore(storage)),
    claimLeaves: claimLeaves ? () => claimLeaves : storage && claimLeafSources(storage, deps.claimFetch),
  };
}

/**
 * The Spark part of the sync service (docs/spark-spike.md, step S2): the Breez SDK in server mode, one instance per live
 * device session, with signers that forward every call to the device through `spark_sign_request`. Off (no jobs, the
 * SDK never loaded) while the spark family of the environment is off (`src/config/environments/<env>.ts`).
 *
 * The jobs poll; a database listener wakes them when wallet-api writes: a session started or ended (`spark.sessions`),
 * a receive or send request, a signature or a refresh (`spark.requests`), and a sign answer (the waiting signer call).
 * What happens at the operators comes as their events, one stream per open wallet (`operator-events.ts`).
 */
export function sparkModule(deps: SparkModuleDependencies = { loader: new SparkSdkLoader() }): SyncModuleFactory {
  return ({ env, config, db, metrics, log, trigger, balanceReloads }) => {
    // The Spark switches of the switch file (`switchesOf`: the test profile of a local run, else the environment).
    const spark = readSparkSyncConfig(env, switchesOf(config), deps.sparkEnabled, deps.lightningAddressEnabled);
    if (!spark.enabled) {
      return { jobs: [] };
    }
    const signRequests = new SignRequestStore(db);
    const store = new SparkSyncStore(db);
    const leafKeyStore = new SparkLeafKeyStore(db);
    const bridge = new SignBridge(signRequests, {
      signTimeoutMs: spark.signTimeoutMs,
      loginSignTimeoutMs: spark.loginSignTimeoutMs,
    });
    // The sign context of a send and of a leaf swap is read from the SDK's own leaf store, which exists as tables
    // only in its Postgres storage: a read-only connection of its own to that database. Not opened when both sources
    // of leaves are given.
    const ownSources = deps.leafStore !== undefined && deps.claimLeaves !== undefined;
    const storage =
      spark.storage.kind === 'postgres' && !ownSources
        ? (deps.connectStorage ?? SyncDatabase.connect)(spark.storage.url, log)
        : undefined;
    const checkStorage =
      spark.storage.kind === 'postgres' && !ownSources
        ? (deps.connectStorage?.(spark.storage.url, log) ?? new CheckStorage(spark.storage.url, log))
        : undefined;
    // The networks Spark and Lightning are switched apart: the session, the sync and the claims of a wallet serve both
    // and run while the spark family is on; what belongs to one network runs only while its switch is on.
    const networks = (deps.networks ?? readSparkNetworks)(config.environment);
    // The Lightning address (docs/lightning-address.md): its job exists only while the feature is on and the network
    // Lightning is switched on; no address is registered and no signature asked for while Lightning is off.
    if (spark.lightningAddress && !networks.lightning) {
      log.warn('spark lightning address not registered: the network Lightning is switched off');
    }
    const addresses =
      spark.lightningAddress && networks.lightning
        ? new SparkAddresses({ config: spark.lightningAddress, store: new SparkAddressStore(db), log })
        : undefined;
    const wallets = new SparkWallets({
      config: walletsConfig(spark, networks),
      loader: deps.loader,
      bridge,
      store,
      chain: new SparkChainService(db),
      log,
      ...leafSources(deps, storage),
      waitingTransfers: checkStorage && waitingSources(checkStorage, deps.claimFetch),
      operatorEvents: checkStorage && eventSources(checkStorage, deps.claimFetch),
      addresses,
      networks,
      leafKeys: new StoredLeafKeys(leafKeyStore, log),
      // Starts the jobs of the total with its graph and of the merged history at the same point, not each at its next
      // interval; each runs at once, or right after its current run. A job that is switched off is unknown to the
      // runner, which ignores its trigger.
      balanceOrPaymentsChanged: () => {
        trigger(PORTFOLIO_JOB);
        trigger(MATCH_JOB);
      },
      balanceReloads: balanceReloads?.source('spark', () => trigger(SPARK_JOBS.sessions)),
    });
    // Runs `spark.requests` the moment the time of a running refresh is over, so its end is a live event right then.
    let refreshEnds: NodeJS.Timeout | undefined;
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
    listener.on(SPARK_CHANNELS.refresh, () => trigger(SPARK_JOBS.requests));
    listener.on(SPARK_CHANNELS.signAnswer, () => bridge.wake());
    return {
      jobs: [
        { name: SPARK_JOBS.sessions, intervalMs: spark.sessionIntervalMs, run: () => wallets.reconcile() },
        { name: SPARK_JOBS.sync, intervalMs: spark.syncIntervalMs, run: () => wallets.syncAll() },
        // The operator session of a wallet is read from the SDK's Postgres storage; without it nobody can be asked.
        ...(checkStorage
          ? [{ name: SPARK_JOBS.incoming, intervalMs: spark.checkIntervalMs, run: () => wallets.checkIncoming() }]
          : []),
        {
          name: SPARK_JOBS.requests,
          intervalMs: spark.requestIntervalMs,
          run: async () => {
            await signRequests.expireOverdue();
            await store.expireRequests(spark.requestTimeoutMs);
            const inMs = await store.expireRefreshes(spark.sessionLiveSeconds);
            clearTimeout(refreshEnds);
            if (inMs !== null) {
              refreshEnds = setTimeout(() => trigger(SPARK_JOBS.requests), inMs).unref();
            }
            await wallets.requests();
          },
        },
        {
          name: SPARK_JOBS.purge,
          intervalMs: SPARK_PURGE_INTERVAL_MS,
          run: async () => {
            await signRequests.purge();
            await leafKeyStore.purge();
            await store.purgeRefreshes();
          },
        },
        ...(addresses
          ? [{ name: SPARK_JOBS.address, intervalMs: spark.sessionIntervalMs, run: () => wallets.addresses() }]
          : []),
      ],
      start: async () => {
        listener.start();
      },
      // An answer that comes in while the service stops starts no sync.
      stopping: () => wallets.stopChecks(),
      stop: async () => {
        clearTimeout(refreshEnds);
        await listener.stop();
        bridge.stop();
        await wallets.closeAll();
        await Promise.all([storage?.close(), checkStorage?.close()]);
      },
    };
  };
}
