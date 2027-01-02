import { ISOLATED_REGTEST_ENVIRONMENTS } from '../../bitcoin/chain/chain-networks';
import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { readWalletNetworks } from '../../config/wallet-networks';
import { SHARED_ENVIRONMENTS, WAYSTONE_WORK_CHANNEL, readWaystoneLiveConfig } from '../../waystone/live/live-config';
import { switchesOf } from '../config';
import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import { SyncDatabase } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncModule, SyncModuleFactory } from '../sync-app';
import { WaystoneBlockWatch } from './waystone-block-watch';
import { GRANT_RESERVE_KEY_VARIABLE, GrantReserve, ReserveKeyInvalid } from './waystone-grant-reserve';
import { WAYSTONE_INTERVAL_MS, waystoneJob } from './waystone-job';
import {
  NODE_TIMEOUT_MS,
  PostJson,
  WAYSTONE_NODE_METHODS,
  WAYSTONE_SHARED_NODE_METHODS,
  WaystoneNodeClient,
} from './waystone-node-client';
import { waystoneSharedJob } from './waystone-shared-job';
import { waystoneTransactions } from './waystone-store';
import { HttpCall, SUBMIT_TIMEOUT_MS, WaystoneSubmitClient } from './waystone-submit-client';
import { WAKE_DISTANCE_MS, WakePace, WaystoneWake } from './waystone-wake';

export type WaystoneModuleDependencies = {
  /** `waystoneRegtest` of the environment; tests pass their own, production reads the config. */
  enabled?: (environment: WalletEnvironment) => boolean;
  post?: PostJson;
  readCookie?: (path: string) => Promise<string>;
  /** The submission queue of the shared mode. */
  call?: HttpCall;
  readToken?: (path: string) => Promise<string>;
  /** `waystoneWelcomeGrant` of the environment; tests pass their own, production reads the config. */
  grantEnabled?: (environment: WalletEnvironment) => boolean;
  /**
   * The switch of the network `Waystone` (README.md, "Wallet networks") of the environment's own file, as wallet-api reads
   * it (`createWalletNetworks`); tests pass their own, production reads the config.
   */
  networkEnabled?: (environment: WalletEnvironment) => boolean;
  /** The time limit of a run of either mode; tests pass a short one, production has `WAYSTONE_RUN_LIMIT_MS`. */
  runLimitMs?: number;
  /** The database of the job of the shared mode; tests pass their own, production has a pool of one connection. */
  connect?: (url: string, log: SyncLogger) => SyncDatabase;
  /** The connection that listens for the work wallet-api stores (`WAYSTONE_WORK_CHANNEL`). */
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
};

/**
 * How long the pool of the shared job keeps its idle connection: well above the pause between two runs, so the one
 * connection stays open from run to run.
 */
export const SHARED_POOL_IDLE_MS = 6 * WAYSTONE_INTERVAL_MS;

/** The pool of the shared job: its statements run one after the other, so one connection is all it ever needs. */
const connectShared = (url: string, log: SyncLogger): SyncDatabase =>
  SyncDatabase.connect(url, log, undefined, {
    applicationName: 'wallet-sync-waystone',
    max: 1,
    idleTimeoutMs: SHARED_POOL_IDLE_MS,
  });

/**
 * The operator reserve of the welcome grant from `WAYSTONE_GRANT_RESERVE_KEY`, or null (grants stay pending). Read only
 * in the shared mode with `waystoneWelcomeGrant` on; the log names the variable and the reserve's
 * address, never the key.
 */
function readReserve(raw: string | undefined, log: SyncLogger): GrantReserve | null {
  if (raw === undefined || raw.trim() === '') {
    log.warn(`waystone welcome grant not signed: ${GRANT_RESERVE_KEY_VARIABLE} is unset, grants stay pending`);
    return null;
  }
  try {
    const reserve = GrantReserve.fromHex(raw);
    log.info('waystone welcome grant reserve', { address: reserve.address });
    return reserve;
  } catch (error) {
    // `fromHex` checks the value before any library sees it, so it throws only `ReserveKeyInvalid`, whose message
    // names the variable and never its value.
    log.warn(`waystone welcome grant not signed: ${(error as ReserveKeyInvalid).message}, grants stay pending`);
    return null;
  }
}

/**
 * The Waystone regtest part of the sync service (docs/sync-service.md, "Waystone regtest node"). Its job is registered
 * only while the feature `waystoneRegtest` of the environment is on and the environment is one of the mode; otherwise
 * it has no job (with the feature on, it says why). `WAYSTONE_REGTEST_MODE` chooses the job:
 *
 * - `isolated` (unset means `isolated` only on `loc`; elsewhere unset is no job): only on `dev` and `loc`, never on
 *   `stg` or `prd` (`ISOLATED_REGTEST_ENVIRONMENTS`); the job of the harness node, with
 *   `WAYSTONE_REGTEST_NODE_RPC_PORT` and `WAYSTONE_REGTEST_NODE_COOKIE_PATH`.
 * - `shared`: on every environment; the read-only job of the shared test network, with
 *   `WAYSTONE_SHARED_NODE_RPC_PORT`, `WAYSTONE_SHARED_NODE_COOKIE_PATH`, `WAYSTONE_SHARED_SUBMIT_PORT` and
 *   `WAYSTONE_SHARED_SUBMIT_TOKEN_PATH`.
 *
 * Either job is woken by the work wallet-api stores (`WAYSTONE_WORK_CHANNEL`) and by every new tip of its node
 * (`WaystoneBlockWatch`), both from the start of the module to its stop; the interval is the safety net beside them.
 * Each names what it announces: the work by its kind and id, the tip by its hash.
 */
export function waystoneModule(deps: WaystoneModuleDependencies = {}): SyncModuleFactory {
  const enabled = deps.enabled ?? ((environment: WalletEnvironment) => readWalletFeatures(environment).waystoneRegtest);
  const grantEnabled =
    deps.grantEnabled ?? ((environment: WalletEnvironment) => readWalletFeatures(environment).waystoneWelcomeGrant);
  const networkEnabled =
    deps.networkEnabled ?? ((environment: WalletEnvironment) => readWalletNetworks(environment).Waystone);
  return ({ env, config, db, metrics, log, trigger }) => {
    /** Ends the open calls of the clients once the service stops, so a running job never holds the stop up. */
    const stopping = new AbortController();
    /** The module of a job with its two sources of events; `close` ends what belongs to the job alone. */
    const withEvents = (
      node: WaystoneNodeClient,
      jobOf: (wake: WaystoneWake) => SyncJob,
      pace: WakePace = {},
      close: () => Promise<void> = async () => undefined,
    ): SyncModule => {
      const wake = new WaystoneWake(() => trigger(job.name), log, pace);
      const job = jobOf(wake);
      const listener = new DatabaseListener(
        config.databaseUrl,
        log,
        metrics,
        deps.listenOptions ?? DEFAULT_LISTEN_OPTIONS,
        deps.listenClient ?? pgListenClient,
      );
      // A new connection is told by the listener itself. Its call of the handler without a payload says the same again.
      listener.onListening = () => wake.connected();
      listener.on(WAYSTONE_WORK_CHANNEL, (payload) => (payload === undefined ? undefined : wake.work(payload)));
      const blocks = new WaystoneBlockWatch(node, (tip) => (tip ? wake.block(tip.hash) : wake.wake()), log);
      /** The watch first, so it takes the end of its call for its stop and not for a lost node. */
      const end = (): Promise<void> => {
        wake.stop();
        const watched = blocks.stop();
        stopping.abort();
        return watched;
      };
      return {
        jobs: [job],
        start: async () => {
          listener.start();
          blocks.start();
        },
        stopping: () => void end(),
        stop: async () => {
          await Promise.all([listener.stop(), end()]);
          await close();
        },
      };
    };
    // The switches of the switch file (`switchesOf`); the environment lists below still read `ENVIRONMENT`.
    if (!enabled(switchesOf(config))) {
      return { jobs: [] };
    }
    // The network switch fails closed for the sync part as well: no node is read, no queued payment is handed on and no
    // welcome grant is signed while `Waystone` is off, whatever the feature says. Nothing stored is changed; it goes on
    // once the switch is on again.
    if (!networkEnabled(config.environment)) {
      log.warn('waystone regtest node not synced: the network Waystone is switched off');
      return { jobs: [] };
    }
    const live = readWaystoneLiveConfig((name) => env[name]);
    const bounds = { limitMs: deps.runLimitMs };
    if (live.mode === null) {
      log.warn(
        live.modeUnset
          ? 'waystone regtest node not synced: WAYSTONE_REGTEST_MODE is not set (outside loc it must be isolated or shared)'
          : 'waystone regtest node not synced: WAYSTONE_REGTEST_MODE is neither isolated nor shared',
      );
      return { jobs: [] };
    }
    if (live.mode === 'shared') {
      if (!SHARED_ENVIRONMENTS.includes(config.environment)) {
        log.warn('waystone shared network not synced: this environment does not run the shared mode');
        return { jobs: [] };
      }
      if (!live.node || !live.submit) {
        log.warn(
          'waystone shared network not configured: WAYSTONE_SHARED_NODE_RPC_PORT, WAYSTONE_SHARED_NODE_COOKIE_PATH, WAYSTONE_SHARED_SUBMIT_PORT and WAYSTONE_SHARED_SUBMIT_TOKEN_PATH are needed',
        );
        return { jobs: [] };
      }
      const node = new WaystoneNodeClient(
        live.node.port,
        live.node.cookiePath,
        deps.post,
        deps.readCookie,
        NODE_TIMEOUT_MS,
        WAYSTONE_SHARED_NODE_METHODS,
        stopping.signal,
      );
      const queue = new WaystoneSubmitClient(
        live.submit.port,
        live.submit.tokenPath,
        deps.call,
        deps.readToken,
        SUBMIT_TIMEOUT_MS,
        stopping.signal,
      );
      const grantsOn = grantEnabled(switchesOf(config));
      const reserve = grantsOn ? readReserve(env[GRANT_RESERVE_KEY_VARIABLE], log) : null;
      // A connection of its own: a run holds it while it waits for the node and the queue, never one the other jobs share.
      const own = (deps.connect ?? connectShared)(config.databaseUrl, log);
      return withEvents(
        node,
        (wake) => waystoneSharedJob(own, node, queue, log, Date.now, reserve, grantsOn, bounds, wake),
        { distanceMs: WAKE_DISTANCE_MS },
        () => own.close(),
      );
    }
    if (!ISOLATED_REGTEST_ENVIRONMENTS.includes(config.environment)) {
      log.warn('waystone regtest node not synced: the isolated mode runs only on dev and loc');
      return { jobs: [] };
    }
    if (!live.node) {
      log.warn(
        'waystone regtest node not configured: WAYSTONE_REGTEST_NODE_RPC_PORT and WAYSTONE_REGTEST_NODE_COOKIE_PATH are unset',
      );
      return { jobs: [] };
    }
    const node = new WaystoneNodeClient(
      live.node.port,
      live.node.cookiePath,
      deps.post,
      deps.readCookie,
      NODE_TIMEOUT_MS,
      WAYSTONE_NODE_METHODS,
      stopping.signal,
    );
    return withEvents(node, (wake) => waystoneJob(waystoneTransactions(db), node, log, wake, bounds));
  };
}
