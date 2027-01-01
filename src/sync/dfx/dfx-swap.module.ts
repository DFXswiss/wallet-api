import type { WalletEnvironment } from '../../config/environment';
import { LNURL_HOSTS, lnurlHostName } from '../../config/lnurl-hosts';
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
 * variable the job does not run and the service warns, and so with the production DFX API in any environment but `prd`:
 * its asset ids are not those of the DFX API the app of that environment orders at. Then only this job stays away, not
 * the whole service, because the DFX history shares the variable and accepts that origin.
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
    const origin = parseDfxApiUrl(url, config.environment);
    // The hosts of the DFX API per environment are those of src/config/lnurl-hosts.ts.
    if (config.environment !== 'prd' && LNURL_HOSTS.prd.includes(lnurlHostName(origin))) {
      log.warn('swap asset sync refused: SYNC_DFX_API_URL is the production DFX API outside prd');
      return { jobs: [] };
    }
    const client = new DfxAssetClient(origin, options.fetch);
    return { jobs: [swapAssetsJob(client, new SwapAssetWriter(db), log)] };
  };
