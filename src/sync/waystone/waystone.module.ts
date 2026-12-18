import { REGTEST_ENVIRONMENTS } from '../../bitcoin/chain/chain-networks';
import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { readWaystoneLiveConfig } from '../../waystone/live/live-config';
import type { SyncModuleFactory } from '../sync-app';
import { waystoneJob } from './waystone-job';
import { PostJson, WaystoneNodeClient } from './waystone-node-client';
import { WaystoneSyncStore } from './waystone-store';

export type WaystoneModuleDependencies = {
  /** `waystoneRegtest` of the environment; tests pass their own, production reads the config. */
  enabled?: (environment: WalletEnvironment) => boolean;
  post?: PostJson;
  readCookie?: (path: string) => Promise<string>;
};

/**
 * The Waystone regtest part of the sync service (docs/sync-service.md, "Waystone regtest node"). Its job is registered
 * only while the feature `waystoneRegtest` of the environment is on, the environment answers `BitcoinRegtest` (never
 * `prd`), and `WAYSTONE_REGTEST_NODE_RPC_PORT` and `WAYSTONE_REGTEST_NODE_COOKIE_PATH` name the node; otherwise it has
 * no job (with the feature on, it says why).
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
