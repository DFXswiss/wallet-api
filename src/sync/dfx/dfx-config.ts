import { WalletEnvironment } from '../../config/environment';
import { readWalletFeatures } from '../../config/wallet-features';
import { Env } from '../config';
import { isPrivateIpv4 } from '../prices/price-config';
import { CredentialBox } from './credential-box';

/**
 * Configuration of the DFX history part of the sync service (README.md, "DFX history"). It runs only while the feature
 * `dfxHistory` of the environment is on (`src/config/environments/<env>.ts`). Then the matching job always runs; the
 * DFX link job needs both variables:
 *
 * - `SYNC_DFX_API_URL`: the origin of the DFX API, `https://` (for example `https://dev.api.dfx.swiss`), or, outside
 *   `prd`, `http://` on a private IPv4 address or a host name without a dot (a local DFX API).
 * - `SYNC_DFX_CREDENTIAL_KEY`: the private X25519 key (32 bytes, base64url) whose public key wallet-api seals the
 *   history credentials to (`WALLET_DFX_CREDENTIAL_PUBLIC_KEY` of wallet-api). Only the sync service holds it.
 *
 * Without both the link job does not run and the service warns; one without the other stops the start. Error messages
 * name the variable, never its value.
 */
export type DfxSyncConfig = { enabled: false } | { enabled: true; link: { apiUrl: URL; box: CredentialBox } | null };

const SINGLE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const URL_RULE =
  'SYNC_DFX_API_URL must be an https origin, or outside prd an http origin on a private IPv4 address or a host name without a dot';

export function parseDfxApiUrl(raw: string, environment: WalletEnvironment): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(URL_RULE);
  }
  const host = url.hostname.toLowerCase();
  const local = environment !== 'prd' && url.protocol === 'http:' && (isPrivateIpv4(host) || SINGLE_LABEL.test(host));
  if (
    (url.protocol !== 'https:' && !local) ||
    url.username ||
    url.password ||
    raw.replace(/\/$/, '').toLowerCase() !== url.origin
  ) {
    throw new Error(URL_RULE);
  }
  return url;
}

export function readDfxSyncConfig(
  env: Env,
  environment: WalletEnvironment,
  featureOn: (environment: WalletEnvironment) => boolean = (name) => readWalletFeatures(name).dfxHistory,
  /** The environment of the switch file (`switchesOf`); `environment` keeps deciding the URL rule. */
  switches: WalletEnvironment = environment,
): DfxSyncConfig {
  if (!featureOn(switches)) {
    return { enabled: false };
  }
  const url = env.SYNC_DFX_API_URL?.trim();
  const key = env.SYNC_DFX_CREDENTIAL_KEY?.trim();
  if (!url && !key) {
    return { enabled: true, link: null };
  }
  if (!url || !key) {
    throw new Error('SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY must be set together');
  }
  return {
    enabled: true,
    link: {
      apiUrl: parseDfxApiUrl(url, environment),
      box: CredentialBox.fromEncoded(key, 'SYNC_DFX_CREDENTIAL_KEY'),
    },
  };
}
