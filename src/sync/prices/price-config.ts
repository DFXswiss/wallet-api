import type { Env } from '../config';

/**
 * The price source of the sync service: the same variables wallet-api read before step 4 of
 * docs/sync-migration-plan.md, now read by the sync service only.
 *
 * - `WALLET_PRICE_URL`: the current price, a CoinGecko `simple/price` URL for `bitcoin`, for example
 *   `https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd&include_last_updated_at=true`.
 *   The jobs put the ids of every market asset into `ids`, and always ask for the time of each price, also when the
 *   variable lacks `include_last_updated_at=true` (`quoteUrlOf`).
 * - `WALLET_PRICE_HISTORY_URL`: the series, a CoinGecko `market_chart` URL template with `{currency}` and `{days}`. Its
 *   path segment `/coins/bitcoin/` stands for the coin asked (`historyUrl`).
 * - `WALLET_PRICE_HOSTS`: the HTTPS hosts both may name, comma-separated.
 * - `WALLET_PRICE_PROXY_ORIGIN`: the origin of the internal price proxy (DFXswiss/pricing-proxy), for example
 *   `http://10.206.0.30:8080`. The proxy holds the CoinGecko key; the URLs may name this one origin over plain HTTP.
 *   Its host is a private IPv4 address or a host name without a dot (a Docker service name).
 *
 * Each URL is either HTTPS on a host of `WALLET_PRICE_HOSTS` or on `WALLET_PRICE_PROXY_ORIGIN`, without credentials
 * and without a CoinGecko key parameter (`x_cg_…`): the key belongs to the proxy. `WALLET_PRICE_HOSTS` may be left
 * out when the proxy origin is set. Error messages name the variable, never its value.
 */
export type PriceAccess = {
  hosts: ReadonlySet<string>;
  proxyOrigin: string | null;
};

export type PriceSyncConfig = {
  quoteUrl: URL;
  historyTemplate: string;
  access: PriceAccess;
};

const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const SINGLE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const KEY_PARAMETER = /^x[-_]cg[-_]/i;

const PROXY_ORIGIN_RULE =
  'WALLET_PRICE_PROXY_ORIGIN must be an http origin on a private IPv4 address or a host name without a dot';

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

/** True for an address of 10.0.0.0/8, 172.16.0.0/12, or 192.168.0.0/16. */
export function isPrivateIpv4(host: string): boolean {
  const match = IPV4.exec(host);
  if (!match) {
    return false;
  }
  const [a, b, c, d] = match.slice(1).map(Number);
  if ([a, b, c, d].some((octet) => octet > 255)) {
    return false;
  }
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** The origin of the price proxy, or null when the variable is unset; else an error that names the variable. */
export function parsePriceProxyOrigin(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(PROXY_ORIGIN_RULE);
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== 'http:' ||
    url.username ||
    url.password ||
    value.replace(/\/$/, '').toLowerCase() !== url.origin ||
    !(isPrivateIpv4(host) || SINGLE_LABEL.test(host))
  ) {
    throw new Error(PROXY_ORIGIN_RULE);
  }
  return url.origin;
}

/** True when a request to `url` is allowed: HTTPS on a listed host, or the proxy origin; never with credentials. */
export function isAllowedPriceUrl(url: URL, access: PriceAccess): boolean {
  if (url.username || url.password) {
    return false;
  }
  if (access.proxyOrigin !== null && url.origin === access.proxyOrigin) {
    return true;
  }
  return url.protocol === 'https:' && access.hosts.has(url.hostname.toLowerCase());
}

/** The URL, when `isAllowedPriceUrl` allows it and it carries no CoinGecko key; else an error that names `name`. */
export function checkPriceUrl(value: string, name: string, access: PriceAccess): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      `${name} must be an HTTPS URL on a host of WALLET_PRICE_HOSTS or a URL on WALLET_PRICE_PROXY_ORIGIN`,
    );
  }
  if (!isAllowedPriceUrl(url, access)) {
    throw new Error(
      `${name} must be an HTTPS URL on a host of WALLET_PRICE_HOSTS or a URL on WALLET_PRICE_PROXY_ORIGIN`,
    );
  }
  if ([...url.searchParams.keys()].some((key) => KEY_PARAMETER.test(key))) {
    throw new Error(`${name} must not carry a CoinGecko key; the price proxy holds it`);
  }
  return url;
}

/** The id of Bitcoin at the source, and its place in both configured URLs. */
export const BITCOIN_MARKET_ID = 'bitcoin';
const HISTORY_COIN = `/coins/${BITCOIN_MARKET_ID}/`;
const QUOTE_IDS = /([?&]ids=)[^&]*/;
const QUOTE_TIME = 'include_last_updated_at';
/** Whether a parameter of a query is `QUOTE_TIME`, also when its name is percent-encoded. */
const isQuoteTime = (parameter: string) => new URLSearchParams(`?${parameter}`).has(QUOTE_TIME);

/** Whether both URLs name the coin at the place the jobs put another one; else they serve Bitcoin only. */
export function servesEveryCoin(config: PriceSyncConfig): boolean {
  return QUOTE_IDS.test(config.quoteUrl.search) && config.historyTemplate.includes(HISTORY_COIN);
}

/**
 * The quote URL with `ids` naming the coins `marketIds`, and asking for the time of each price: without it nobody could
 * tell an old price from a current one. The rest of the URL stays as configured.
 */
export function quoteUrlOf(url: URL, marketIds: readonly string[]): URL {
  const asked = new URL(url);
  const configured = asked.search === '' ? [] : asked.search.slice(1).split('&');
  const parameters = configured.map((parameter) => (isQuoteTime(parameter) ? `${QUOTE_TIME}=true` : parameter));
  if (!configured.some(isQuoteTime)) {
    parameters.push(`${QUOTE_TIME}=true`);
  }
  asked.search = `?${parameters.join('&')}`.replace(QUOTE_IDS, (_match, name: string) => name + marketIds.join(','));
  return asked;
}

/** Fills `{currency}` and `{days}` into the history template; the coin takes the place of `/coins/bitcoin/`. */
export function historyUrl(
  template: string,
  currency: string,
  days: string,
  marketId: string = BITCOIN_MARKET_ID,
): string {
  return template
    .split(HISTORY_COIN)
    .join(`/coins/${marketId}/`)
    .split('{currency}')
    .join(currency)
    .split('{days}')
    .join(days);
}

/**
 * The price source, or null when neither URL is set (`pricesModule` says what runs then). One URL without the other, or
 * a value that breaks the rules above, stops the start.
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
  const proxyOrigin = parsePriceProxyOrigin(env.WALLET_PRICE_PROXY_ORIGIN);
  const hosts =
    proxyOrigin !== null && !env.WALLET_PRICE_HOSTS?.trim()
      ? new Set<string>()
      : parsePriceHosts(env.WALLET_PRICE_HOSTS);
  const access: PriceAccess = { hosts, proxyOrigin };
  const quoteUrl = checkPriceUrl(quote, 'WALLET_PRICE_URL', access);
  if (!template.includes('{currency}') || !template.includes('{days}')) {
    throw new Error('WALLET_PRICE_HISTORY_URL must contain {currency} and {days}');
  }
  checkPriceUrl(historyUrl(template, 'chf', '1'), 'WALLET_PRICE_HISTORY_URL', access);
  return { quoteUrl, historyTemplate: template, access };
}
