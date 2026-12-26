import type { WalletEnvironment } from '../../config/environment';
import { FIAT_STALE_AFTER_MS } from '../../fiat/fiat-model';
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
      /** Linked accounts one run syncs at most; with more due, the job runs again right after the run. */
      batch: number;
      /** Entries per page of the movement history, and the pages one account reads at most per currency and run. */
      historyPageSize: number;
      maxHistoryPages: number;
    };

/** Entries the DFX API answers per page of the history; the largest page it is asked for. */
export const DFX_HISTORY_PAGE_SIZE = 100;
export const DFX_MAX_HISTORY_PAGES = 20;

/**
 * The longest interval of `dfx.fiat-balances`: half the age at which the route calls a balance stale
 * (`FIAT_STALE_AFTER_MS`, five minutes), so a run that fails once does not make every balance stale.
 */
export const MAX_INTERVAL_SECONDS = FIAT_STALE_AFTER_MS / 1000 / 2;

/**
 * The switch of the fiat balances in the sync service: the features `fiatBalances` and `dfxHistory` of the environment
 * are both on. The fiat balance job runs, and the matching of the merged history takes the movements in, only then.
 */
export function fiatBalancesEnabled(environment: WalletEnvironment): boolean {
  const features = readWalletFeatures(environment);
  return features.fiatBalances && features.dfxHistory;
}

export function readDfxFiatSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  enabled: (environment: WalletEnvironment) => boolean = fiatBalancesEnabled,
  /** The environment of the switch file (`switchesOf`). */
  switches: WalletEnvironment = environment,
): DfxFiatSyncConfig {
  const dfx = readDfxSyncConfig(env, environment, enabled, switches);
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
    balanceIntervalMs: integerVariable(env, 'SYNC_DFX_FIAT_INTERVAL_SECONDS', 60, 10, MAX_INTERVAL_SECONDS) * 1000,
    batch: integerVariable(env, 'SYNC_DFX_FIAT_BATCH', 50, 1, 1000),
    historyPageSize: DFX_HISTORY_PAGE_SIZE,
    maxHistoryPages: DFX_MAX_HISTORY_PAGES,
  };
}
