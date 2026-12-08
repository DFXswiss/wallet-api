import type { WalletEnvironment } from '../../config/environment';
import type { SyncModuleFactory } from '../sync-app';
import { DfxFiatClient, FetchLike } from './dfx-fiat-client';
import { readDfxFiatSyncConfig } from './dfx-fiat-config';
import { FIAT_BALANCES_JOB, fiatBalanceJob, fiatRateJob } from './dfx-fiat-jobs';

export type DfxFiatModuleDependencies = {
  /** The `fiatBalances` switch of the environment; tests pass their own, production reads the environment config. */
  enabled?: (environment: WalletEnvironment) => boolean;
  fetch?: FetchLike;
};

/**
 * The fiat balance part of the sync service (docs/sync-service.md, "Fiat balances"): the balances and movements of
 * every linked DFX account, read with its own credential, and the exchange rates of EUR and CHF derived from the stored
 * BTC prices. While the feature `fiatBalances` is off it has no jobs, reads no variable, and logs nothing; while it is on
 * without `SYNC_DFX_API_URL` it has no jobs and warns, and the route answers `notSynced`.
 */
export function dfxFiatModule(deps: DfxFiatModuleDependencies = {}): SyncModuleFactory {
  return ({ env, config, db, log, trigger }) => {
    const fiat = readDfxFiatSyncConfig(env, config.environment, deps.enabled);
    if (!fiat.enabled) {
      return { jobs: [] };
    }
    if (!fiat.configured) {
      log.warn('fiat balance sync not configured: SYNC_DFX_API_URL is unset');
      return { jobs: [] };
    }
    const client = new DfxFiatClient(fiat.apiUrl, deps.fetch);
    return {
      jobs: [
        fiatBalanceJob(db, client, fiat, () => trigger(FIAT_BALANCES_JOB), log),
        fiatRateJob(db, fiat.rateIntervalMs),
      ],
    };
  };
}
