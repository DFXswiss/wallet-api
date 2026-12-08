import type { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { Env, integerVariable } from '../config';

/**
 * Configuration of the fiat balance part of the sync service (docs/sync-service.md, "Fiat balances"). It runs only
 * while the feature `fiatBalances` of the environment is on (`src/config/environments/<env>.ts`). Then
 * `SYNC_DFX_API_URL` names the DFX API; without it the part has no jobs and warns, like the prices. Nothing has a
 * default that points at a server.
 */
export type DfxFiatSyncConfig =
  | { enabled: false }
  | { enabled: true; configured: false }
  | {
      enabled: true;
      configured: true;
      /** The origin (and optional path prefix) of the DFX API, ending in `/`. */
      apiUrl: URL;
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

/**
 * `SYNC_DFX_API_URL`: an `https:` URL without credentials, query, or fragment. Plain `http:` is accepted only on `loc`
 * (a local DFX API or a test server). Error messages name the variable, never its value.
 */
export function parseDfxApiUrl(raw: string, environment: WalletEnvironment): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('SYNC_DFX_API_URL must be a URL');
  }
  const allowedProtocol = url.protocol === 'https:' || (url.protocol === 'http:' && environment === 'loc');
  if (!allowedProtocol) {
    throw new Error('SYNC_DFX_API_URL must be an https:// URL');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('SYNC_DFX_API_URL must carry no credentials, query, or fragment');
  }
  if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

export function readDfxFiatSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  enabled: (environment: WalletEnvironment) => boolean = (name) => readWalletFeatures(name).fiatBalances,
): DfxFiatSyncConfig {
  if (!enabled(environment)) {
    return { enabled: false };
  }
  const raw = env.SYNC_DFX_API_URL?.trim();
  if (!raw) {
    return { enabled: true, configured: false };
  }
  return {
    enabled: true,
    configured: true,
    apiUrl: parseDfxApiUrl(raw, environment),
    balanceIntervalMs: integerVariable(env, 'SYNC_DFX_FIAT_INTERVAL_SECONDS', 60, 10, 3600) * 1000,
    rateIntervalMs: integerVariable(env, 'SYNC_DFX_FIAT_RATE_INTERVAL_SECONDS', 60, 10, 3600) * 1000,
    batch: integerVariable(env, 'SYNC_DFX_FIAT_BATCH', 50, 1, 1000),
    historyPageSize: DFX_HISTORY_PAGE_SIZE,
    maxHistoryPages: DFX_MAX_HISTORY_PAGES,
  };
}
