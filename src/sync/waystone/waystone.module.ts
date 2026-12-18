import { REGTEST_ENVIRONMENTS } from '../../bitcoin/chain/chain-networks';
import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { SHARED_ENVIRONMENTS, readWaystoneLiveConfig } from '../../waystone/live/live-config';
import type { SyncModuleFactory } from '../sync-app';
import { waystoneJob } from './waystone-job';
import { NODE_TIMEOUT_MS, PostJson, WAYSTONE_SHARED_NODE_METHODS, WaystoneNodeClient } from './waystone-node-client';
import { waystoneSharedJob } from './waystone-shared-job';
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
};

/**
 * The Waystone regtest part of the sync service (docs/sync-service.md, "Waystone regtest node"). Its job is registered
 * only while the feature `waystoneRegtest` of the environment is on and the environment answers `BitcoinRegtest`
 * (never `prd`); otherwise it has no job (with the feature on, it says why). `WAYSTONE_REGTEST_MODE` chooses the job:
 *
 * - `isolated` (unset means `isolated` only on `loc`; elsewhere unset is no job): the job of the harness node, with
 *   `WAYSTONE_REGTEST_NODE_RPC_PORT` and `WAYSTONE_REGTEST_NODE_COOKIE_PATH`.
 * - `shared`: only on `dev` and `loc`; the read-only job of the shared DEV network, with
 *   `WAYSTONE_SHARED_NODE_RPC_PORT`, `WAYSTONE_SHARED_NODE_COOKIE_PATH`, `WAYSTONE_SHARED_SUBMIT_PORT` and
 *   `WAYSTONE_SHARED_SUBMIT_TOKEN_PATH`.
 */
export function waystoneModule(deps: WaystoneModuleDependencies = {}): SyncModuleFactory {
  const enabled = deps.enabled ?? ((environment: WalletEnvironment) => readWalletFeatures(environment).waystoneRegtest);
  return ({ env, config, db, log }) => {
    if (!enabled(config.environment)) {
      return { jobs: [] };
    }
    if (!REGTEST_ENVIRONMENTS.includes(config.environment)) {
      log.warn('waystone regtest node not synced: this environment does not answer BitcoinRegtest');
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
        log.warn('waystone shared network not synced: the shared mode runs only on dev and loc');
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
      return { jobs: [waystoneSharedJob(db, node, queue, log)] };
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
