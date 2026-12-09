import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { Env, integerVariable } from '../config';
import type { CredentialBox } from './credential-box';
import { readDfxSyncConfig } from './dfx-config';

/**
 * Configuration of the fiat balance part of the sync service (docs/sync-service.md, "Fiat balances"). It runs only
 * while the features `fiatBalances` and `dfxHistory` of the environment are both on
 * (`src/config/environments/<env>.ts`): the links it reads are created, unlinked, and ended only by the DFX history, so
 * without it a link could be neither unlinked nor ended while its balances are still read. It reads the DFX API with
 * the credentials of the DFX links, so it needs the same two variables as the DFX link job, with the same rules
 * (src/sync/dfx/dfx-config.ts): `SYNC_DFX_API_URL` and `SYNC_DFX_CREDENTIAL_KEY`. Without both the part has no jobs
 * and warns, like the prices; one without the other stops the start. Nothing has a default that points at a server.
 */
export type DfxFiatSyncConfig =
  | { enabled: false }
  | { enabled: true; configured: false }
  | {
      enabled: true;
      configured: true;
      /** The origin of the DFX API. */
      apiUrl: URL;
      /** The private key of the sealed link credentials. */
      box: CredentialBox;
      /** Interval of `dfx.fiat-balances`. */
      balanceIntervalMs: number;
      /** Interval of `dfx.fiat-rates`. */
      rateIntervalMs: number;
      /** Linked accounts one run syncs at most; with more due, the job runs again right after the run. */
      batch: number;
      /** Entries per page of the movement history, and the pages one account reads at most per currency and run. */
      historyPageSize: number;
      maxHistoryPages: number;
    };

/** Entries the DFX API answers per page of the history; the largest page it is asked for. */
export const DFX_HISTORY_PAGE_SIZE = 100;
export const DFX_MAX_HISTORY_PAGES = 20;

export function readDfxFiatSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  enabled: (environment: WalletEnvironment) => boolean = (name) => {
    const features = readWalletFeatures(name);
    return features.fiatBalances && features.dfxHistory;
  },
): DfxFiatSyncConfig {
  const dfx = readDfxSyncConfig(env, environment, enabled);
  if (!dfx.enabled) {
    return { enabled: false };
  }
  if (dfx.link === null) {
    return { enabled: true, configured: false };
  }
  return {
    enabled: true,
    configured: true,
    apiUrl: dfx.link.apiUrl,
    box: dfx.link.box,
    balanceIntervalMs: integerVariable(env, 'SYNC_DFX_FIAT_INTERVAL_SECONDS', 60, 10, 3600) * 1000,
    rateIntervalMs: integerVariable(env, 'SYNC_DFX_FIAT_RATE_INTERVAL_SECONDS', 60, 10, 3600) * 1000,
    batch: integerVariable(env, 'SYNC_DFX_FIAT_BATCH', 50, 1, 1000),
    historyPageSize: DFX_HISTORY_PAGE_SIZE,
    maxHistoryPages: DFX_MAX_HISTORY_PAGES,
  };
}
