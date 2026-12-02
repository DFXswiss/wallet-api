import type { Env } from '../config';

/**
 * The price source of the sync service: the same variables wallet-api read before step 4 of
 * docs/sync-migration-plan.md, now read by the sync service only.
 *
 * - `WALLET_PRICE_URL`: the current price, a CoinGecko `simple/price` URL for `bitcoin`, for example
 *   `https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd&include_last_updated_at=true`.
 * - `WALLET_PRICE_HISTORY_URL`: the series, a CoinGecko `market_chart` URL template with `{currency}` and `{days}`.
 * - `WALLET_PRICE_HOSTS`: the hosts both may name, comma-separated.
 *
 * Both URLs are HTTPS, without credentials, on a listed host. Error messages name the variable, never its value.
 */
export type PriceSyncConfig = {
  quoteUrl: URL;
  historyTemplate: string;
  hosts: ReadonlySet<string>;
};

const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function parsePriceHosts(raw: string | undefined): ReadonlySet<string> {
  const hosts = (raw ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== '');
  if (hosts.length === 0 || hosts.some((host) => !HOST_PATTERN.test(host))) {
    throw new Error('WALLET_PRICE_HOSTS must be a comma-separated list of host names');
  }
  return new Set(hosts);
}

/** The URL, when it is HTTPS without credentials on a listed host; else an error that names `name`. */
export function checkPriceUrl(value: string, name: string, hosts: ReadonlySet<string>): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an HTTPS URL on a host of WALLET_PRICE_HOSTS`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || !hosts.has(url.hostname.toLowerCase())) {
    throw new Error(`${name} must be an HTTPS URL on a host of WALLET_PRICE_HOSTS`);
  }
  return url;
}

/** Fills `{currency}` and `{days}` into the history template. */
export function historyUrl(template: string, currency: string, days: string): string {
  return template.split('{currency}').join(currency).split('{days}').join(days);
}

/**
 * The price source, or null when neither URL is set (then the sync service keeps no prices and the price routes answer
 * 503 `PricesNotSynced`). One URL without the other, or a value that breaks the rules above, stops the start.
 */
export function readPriceSyncConfig(env: Env): PriceSyncConfig | null {
  const quote = env.WALLET_PRICE_URL?.trim();
  const template = env.WALLET_PRICE_HISTORY_URL?.trim();
  if (!quote && !template) {
    return null;
  }
  if (!quote || !template) {
    throw new Error('WALLET_PRICE_URL and WALLET_PRICE_HISTORY_URL must be set together');
  }
  const hosts = parsePriceHosts(env.WALLET_PRICE_HOSTS);
  const quoteUrl = checkPriceUrl(quote, 'WALLET_PRICE_URL', hosts);
  if (!template.includes('{currency}') || !template.includes('{days}')) {
    throw new Error('WALLET_PRICE_HISTORY_URL must contain {currency} and {days}');
  }
  checkPriceUrl(historyUrl(template, 'chf', '1'), 'WALLET_PRICE_HISTORY_URL', hosts);
  return { quoteUrl, historyTemplate: template, hosts };
}
