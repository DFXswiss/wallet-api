import { parseEnvironment } from '../../src/config/environment';
import type { WalletEnvironment } from '../../src/config/environment';
import { Env, integerVariable } from '../../src/sync/config';
import { SyncDatabase } from '../../src/sync/database';
import type { ListenClientFactory } from '../../src/sync/database-listener';
import { JsonLogger, SyncLogger } from '../../src/sync/logger';
import { SparkSdkLoader } from '../../src/sync/spark/sdk-port';
import type { LeafStore } from '../../src/sync/spark/sign-context';
import type { ClaimLeafSource } from '../../src/sync/spark/spark-wallets';
import { SparkSyncConfig, readSparkSyncConfig } from '../../src/sync/spark/spark-config';
import { sparkModule } from '../../src/sync/spark/spark-module';
import {
  RunningSync,
  SyncDependencies,
  SyncModule,
  SyncModuleFactory,
  defaultDependencies,
  startSync,
} from '../../src/sync/sync-app';
import { PostgresPoolFactory } from './spark-simulator/simulator-store';
import { SparkSimulator, createSparkSimulator } from './spark-simulator/spark-simulator';

/**
 * The hermetic sync service (docs/sync-service.md, "Spark simulator: a test double only"): the sync service of
 * `src/sync/` with the Spark simulator injected through the loader of `sparkModule`, for isolated offline automated
 * tests. It is test code under `test/support/`: the default build (`npm run build`) never compiles it, and only the
 * Docker stage `e2e` (`docker build --target e2e`, start command `sync-hermetic`) ships it. No deployed server runs it.
 *
 * - It refuses `ENVIRONMENT=prd` and a set `SPARK_BREEZ_API_KEY`: it never runs where the SDK on mainnet belongs and
 *   never holds a real key.
 * - It never loads the SDK: the loader of `sparkModule` returns the simulator's module, so `importSparkSdk` is never
 *   called.
 * - It runs exactly the modules of the deployed sync service (`hermeticModules`): prices, Bitcoin, portfolio, the DFX
 *   history and fiat balances, Waystone and every module added to that list later, each with its own variables and
 *   switches, as deployed. Only the Spark module differs: the spark family is on, its loader is the simulator's, and
 *   its wallets read the leaves of sends and claims from the simulator (`leafStore`, `claimLeaves`).
 *   What the other modules reach is what their variables name (in the full-stack harness its own mocks).
 * - `readSparkSyncConfig` keeps requiring `SPARK_BREEZ_API_KEY`; the harness supplies `HERMETIC_BREEZ_KEY_PLACEHOLDER`
 *   itself, a value that names no key and that the simulator ignores.
 */
export const HERMETIC_BREEZ_KEY_PLACEHOLDER = 'sync-hermetic-placeholder-no-breez-key';

/** The play-money faucet of the simulator: the most sats per invoice (0: off) and per identity and UTC day. */
export function readHermeticFaucet(env: Env): { maxSats: number; dailySats: number } {
  return {
    maxSats: integerVariable(env, 'SPARK_SIMULATOR_FAUCET_MAX_SATS', 100_000, 0, 1_000_000),
    dailySats: integerVariable(env, 'SPARK_SIMULATOR_FAUCET_DAILY_SATS', 1_000_000, 0, 100_000_000),
  };
}

/** The environment of the hermetic sync service: refuses `prd` and a Breez key, then adds the placeholder key. */
export function hermeticEnv(env: Env): Env {
  if (parseEnvironment(env.ENVIRONMENT) === 'prd') {
    throw new Error('sync-hermetic is refused in prd: deployed servers run the Spark SDK on mainnet');
  }
  if (env.SPARK_BREEZ_API_KEY?.trim()) {
    throw new Error('SPARK_BREEZ_API_KEY must not be set for sync-hermetic: the simulator holds no Breez key');
  }
  return { ...env, SPARK_BREEZ_API_KEY: HERMETIC_BREEZ_KEY_PLACEHOLDER };
}

export type HermeticOptions = {
  /** The Lightning address switch; the environment file decides by default, as in `sparkModule`. */
  lightningAddressEnabled?: (environment: WalletEnvironment) => boolean;
  listenClient?: ListenClientFactory;
  poolFactory?: PostgresPoolFactory;
  now?: () => number;
};

/** The Spark module of the hermetic sync service, and the loader it hands the wallets (the simulator's module). */
export type HermeticSpark = {
  factory: SyncModuleFactory;
  loader: SparkSdkLoader;
  /** The leaves the wallets of the module read for a send (`leafStore` of `sparkModule`): the simulator's. */
  leafStore: LeafStore;
  /** The leaves of a transfer the wallets of the module read for a claim (`claimLeaves` of `sparkModule`). */
  claimLeaves: ClaimLeafSource;
  /** The simulator, once the factory has built it. */
  simulator(): SparkSimulator | undefined;
};

export function hermeticSpark(options: HermeticOptions = {}): HermeticSpark {
  let simulator: SparkSimulator | undefined;
  const built = (): SparkSimulator => {
    if (!simulator) {
      throw new Error('the Spark simulator is not built yet');
    }
    return simulator;
  };
  const loader = new SparkSdkLoader(async () => built().module);
  // The simulator keeps no SDK storage and has no coordinator: the wallets read the leaves of a send and of a claim
  // from the simulator, so the device gets the sign context it checks (simulator-leaves.ts). Both are read only when a
  // wallet signs, after the factory built the simulator.
  const leafStore: LeafStore = {
    nodes: async (identity, leafIds) => built().leaves.nodes(identity, leafIds),
    held: async (identity, leafIds) => built().leaves.held(identity, leafIds),
    parents: async (identity, leaves) => built().leaves.parents(identity, leaves),
  };
  const claimLeaves: ClaimLeafSource = async (identity, request) => built().claimLeaves(identity, request);
  const sparkEnabled = () => true;
  const factory: SyncModuleFactory = async (context) => {
    // A second line behind `hermeticEnv`: never in prd, never with a real key.
    if (context.config.environment === 'prd' || context.env.SPARK_BREEZ_API_KEY !== HERMETIC_BREEZ_KEY_PLACEHOLDER) {
      throw new Error('the hermetic Spark module runs only behind hermeticEnv, never in prd');
    }
    // The checks of `sparkModule` (storage of its own, Lightning address) with the spark family on.
    const spark = readSparkSyncConfig(
      context.env,
      context.config.environment,
      sparkEnabled,
      options.lightningAddressEnabled,
    ) as Extract<SparkSyncConfig, { enabled: true }>;
    const faucet = readHermeticFaucet(context.env);
    const module: SyncModule = await sparkModule({
      loader,
      sparkEnabled,
      lightningAddressEnabled: options.lightningAddressEnabled,
      listenClient: options.listenClient,
      leafStore,
      claimLeaves,
    })(context);
    // Nothing above opens a connection; the simulator reads its storage only when the first wallet opens.
    const created = createSparkSimulator({
      storage: spark.storage,
      faucet,
      now: options.now,
      poolFactory: options.poolFactory,
    });
    simulator = created;
    return {
      ...module,
      stop: async () => {
        await module.stop?.();
        await created.close();
      },
    };
  };
  return { factory, loader, leafStore, claimLeaves, simulator: () => simulator };
}

export type HermeticBase = Pick<SyncDependencies, 'connect' | 'log'>;

/** The database connection and logger of the process, as in `defaultDependencies` of the sync service. */
export function defaultHermeticBase(): HermeticBase {
  return { connect: (url: string, log: SyncLogger) => SyncDatabase.connect(url, log), log: new JsonLogger() };
}

/**
 * The module list of the hermetic sync service: the deployed list (`defaultDependencies().modules` of
 * `src/sync/sync-app.ts`, in its order) with its one Spark module replaced by the hermetic one. The Spark module of the
 * deployed list is the factory whose source is that of `sparkModule`'s factory (every `sparkModule(...)` call returns
 * the same function, closed over other dependencies). Every other module stays the deployed factory itself, so a module
 * added to the deployed list runs here as well; a list without exactly one Spark module refuses to start.
 */
export function hermeticModules(
  spark: HermeticSpark,
  deployed: readonly SyncModuleFactory[] = defaultDependencies().modules,
): SyncModuleFactory[] {
  // Building a factory loads nothing: the SDK's loader would import only when a wallet opens, and this one never runs.
  const sparkSource = String(sparkModule());
  const found = deployed.filter((factory) => String(factory) === sparkSource).length;
  if (found !== 1) {
    throw new Error(`the deployed module list must hold exactly one Spark module, found ${found}`);
  }
  return deployed.map((factory) => (String(factory) === sparkSource ? spark.factory : factory));
}

/** The dependencies of `startSync` for the hermetic sync service: the deployed modules, Spark on the simulator. */
export function hermeticDependencies(
  base: HermeticBase,
  spark: HermeticSpark = hermeticSpark(),
  deployed?: readonly SyncModuleFactory[],
): SyncDependencies {
  return { ...base, modules: hermeticModules(spark, deployed) };
}

type ProcessLike = {
  env: Env;
  exitCode?: number | string;
  once(signal: 'SIGTERM' | 'SIGINT', handler: () => void): unknown;
};

/** The start of the hermetic sync service (`sync-hermetic`): runs until SIGTERM or SIGINT, fails closed. */
export async function runHermetic(
  proc: ProcessLike,
  base: HermeticBase,
  spark: HermeticSpark = hermeticSpark(),
): Promise<RunningSync | undefined> {
  try {
    const running = await startSync(hermeticEnv(proc.env), hermeticDependencies(base, spark));
    const shutdown = () => void running.stop();
    proc.once('SIGTERM', shutdown);
    proc.once('SIGINT', shutdown);
    return running;
  } catch (error) {
    base.log.error('sync-hermetic did not start', { error });
    proc.exitCode = 1;
    return undefined;
  }
}
