import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { switchesOf } from '../config';
import type { FetchLike } from '../prices/http-json';
import type { SyncModuleFactory } from '../sync-app';
import { parseDfxApiUrl } from './dfx-config';
import { DfxAssetClient, SwapAssetWriter, swapAssetsJob } from './swap-assets';

/** The switch of the swap through DFX (`walletFeatures.dfxSwap`); it needs no other feature and no wallet family. */
export const dfxSwapEnabled = (environment: WalletEnvironment): boolean => readWalletFeatures(environment).dfxSwap;

export type DfxSwapModuleOptions = {
  enabled?: (environment: WalletEnvironment) => boolean;
  fetch?: FetchLike;
};

/**
 * The swap part of the sync service (docs/sync-service.md, "Swap assets"): while the feature `dfxSwap` is off it has no
 * job, reads no variable and logs nothing. While it is on, one job reads DFX's public asset list from the DFX API of
 * the environment (`SYNC_DFX_API_URL`, the variable of the DFX history; the list needs no credential). Without the
 * variable the job does not run and the service warns.
 */
export const dfxSwapModule =
  (options: DfxSwapModuleOptions = {}): SyncModuleFactory =>
  ({ env, config, db, log }) => {
    if (!(options.enabled ?? dfxSwapEnabled)(switchesOf(config))) {
      return { jobs: [] };
    }
    const url = env.SYNC_DFX_API_URL?.trim();
    if (!url) {
      log.warn('swap asset sync not configured: SYNC_DFX_API_URL is unset');
      return { jobs: [] };
    }
    const client = new DfxAssetClient(parseDfxApiUrl(url, config.environment), options.fetch);
    return { jobs: [swapAssetsJob(client, new SwapAssetWriter(db))] };
  };
