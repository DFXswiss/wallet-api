import { walletError } from '../common/wallet-error';
import { parsePriceHosts } from '../proxy/proxy-config';

export type PriceSource = {
  url: URL;
  hosts: ReadonlySet<string>;
};

/**
 * Checks a configured price source URL against the `WALLET_PRICE_HOSTS` allow-list: HTTPS, no credentials, and a host
 * on the list. Anything else, an unset value included, answers 503 `PriceSourceNotConfigured`. Shared by
 * `WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` (after its placeholders are filled in).
 */
export function resolvePriceSource(rawUrl: string | undefined, rawHosts: string | undefined): PriceSource {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    throw walletError(503, 'PriceSourceNotConfigured');
  }
  const hosts = new Set(parsePriceHosts(rawHosts));
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw walletError(503, 'PriceSourceNotConfigured');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !hosts.has(url.hostname.toLowerCase())) {
    throw walletError(503, 'PriceSourceNotConfigured');
  }
  return { url, hosts };
}
