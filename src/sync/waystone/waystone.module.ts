import { ISOLATED_REGTEST_ENVIRONMENTS } from '../../bitcoin/chain/chain-networks';
import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { readWalletNetworks } from '../../config/wallet-networks';
import { SHARED_ENVIRONMENTS, WAYSTONE_WORK_CHANNEL, readWaystoneLiveConfig } from '../../waystone/live/live-config';
import { switchesOf } from '../config';
import { SyncDatabase } from '../database';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory } from '../database-listener';
import type { SyncLogger } from '../logger';
import type { SyncModuleFactory } from '../sync-app';
import { GRANT_RESERVE_KEY_VARIABLE, GrantReserve, ReserveKeyInvalid } from './waystone-grant-reserve';
import { WaystoneGrantWake } from './waystone-grant-wake';
import { WAYSTONE_INTERVAL_MS, waystoneJob } from './waystone-job';
import { NODE_TIMEOUT_MS, PostJson, WAYSTONE_SHARED_NODE_METHODS, WaystoneNodeClient } from './waystone-node-client';
import { WAYSTONE_SHARED_JOB, waystoneSharedJob } from './waystone-shared-job';
import { WaystoneSyncStore } from './waystone-store';
import { HttpCall, WaystoneSubmitClient } from './waystone-submit-client';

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
  /** The time limit of a run of the shared mode; tests pass a short one, production has `WAYSTONE_RUN_LIMIT_MS`. */
  runLimitMs?: number;
  /** The database of the job of the shared mode; tests pass their own, production has a pool of one connection. */
  connect?: (url: string, log: SyncLogger) => SyncDatabase;
  /** The connection that listens for new welcome grants (`WAYSTONE_WORK_CHANNEL`). */
  listenClient?: ListenClientFactory;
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
 *   `WAYSTONE_SHARED_SUBMIT_TOKEN_PATH`. While it can sign welcome grants (the switch on and a reserve key), it listens
 *   on `WAYSTONE_WORK_CHANNEL`, so the registration that creates a grant wakes it at once.
 */
export function waystoneModule(deps: WaystoneModuleDependencies = {}): SyncModuleFactory {
  const enabled = deps.enabled ?? ((environment: WalletEnvironment) => readWalletFeatures(environment).waystoneRegtest);
  const grantEnabled =
    deps.grantEnabled ?? ((environment: WalletEnvironment) => readWalletFeatures(environment).waystoneWelcomeGrant);
  const networkEnabled =
    deps.networkEnabled ?? ((environment: WalletEnvironment) => readWalletNetworks(environment).Waystone);
  return ({ env, config, db, metrics, log, trigger }) => {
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
      );
      const queue = new WaystoneSubmitClient(live.submit.port, live.submit.tokenPath, deps.call, deps.readToken);
      const grantsOn = grantEnabled(switchesOf(config));
      const reserve = grantsOn ? readReserve(env[GRANT_RESERVE_KEY_VARIABLE], log) : null;
      const bounds = { limitMs: deps.runLimitMs };
      // A connection of its own: a run holds it while it waits for the node and the queue, never one the other jobs share.
      const own = (deps.connect ?? connectShared)(config.databaseUrl, log);
      const wake = new WaystoneGrantWake(() => trigger(WAYSTONE_SHARED_JOB), log);
      const jobs = [waystoneSharedJob(own, node, queue, log, Date.now, reserve, grantsOn, bounds, wake)];
      if (!reserve) {
        return { jobs, stop: () => own.close() };
      }
      const listener = new DatabaseListener(
        config.databaseUrl,
        log,
        metrics,
        DEFAULT_LISTEN_OPTIONS,
        deps.listenClient,
      );
      listener.on(WAYSTONE_WORK_CHANNEL, () => wake.wake());
      return {
        jobs,
        start: async () => {
          listener.start();
        },
        stop: async () => {
          await listener.stop();
          wake.stop();
          await own.close();
        },
      };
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
    const node = new WaystoneNodeClient(live.node.port, live.node.cookiePath, deps.post, deps.readCookie);
    return { jobs: [waystoneJob(new WaystoneSyncStore(db), node, log)] };
  };
}
