import type { WalletEnvironment } from '../../config/environment';
import { switchesOf } from '../config';
import type { SyncModuleFactory } from '../sync-app';
import { DfxFiatClient, FetchLike } from './dfx-fiat-client';
import { readDfxFiatSyncConfig } from './dfx-fiat-config';
import { FIAT_BALANCES_JOB, fiatBalanceJob } from './dfx-fiat-jobs';

export type DfxFiatModuleDependencies = {
  /** `fiatBalances` and `dfxHistory` of the environment; tests pass their own, production reads the config. */
  enabled?: (environment: WalletEnvironment) => boolean;
  fetch?: FetchLike;
};

/**
 * The fiat balance part of the sync service (docs/sync-service.md, "Fiat balances"): the balances and movements of
 * every active DFX link, read with the link's credential. The job `dfx.fiat-rates` (`fiatRateJob`) is not scheduled
 * here: its rows change the price key of the portfolio job, so the portfolio module schedules it together with the
 * portfolio's fiat holdings (src/sync/portfolio/portfolio.module.ts). While the feature `fiatBalances` or `dfxHistory`
 * is off it has no jobs, reads no variable, and logs nothing; while both are on without `SYNC_DFX_API_URL` and
 * `SYNC_DFX_CREDENTIAL_KEY` it has no jobs and warns, and the route answers `notSynced`.
 */
export function dfxFiatModule(deps: DfxFiatModuleDependencies = {}): SyncModuleFactory {
  return ({ env, config, db, log, trigger }) => {
    const fiat = readDfxFiatSyncConfig(env, config.environment, deps.enabled, switchesOf(config));
    if (!fiat.enabled) {
      return { jobs: [] };
    }
    if (!fiat.configured) {
      log.warn('fiat balance sync not configured: SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY are unset');
      return { jobs: [] };
    }
    const client = new DfxFiatClient(fiat.apiUrl, deps.fetch);
    return {
      jobs: [fiatBalanceJob(db, client, fiat.box, fiat, () => trigger(FIAT_BALANCES_JOB), log)],
    };
  };
}
