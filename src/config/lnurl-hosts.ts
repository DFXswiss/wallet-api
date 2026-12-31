import { dfxLnurlpPath, dfxTransactionPath } from '../lnurl/lnurl-target';
import type { WalletEnvironment } from './environment';

/**
 * The hosts whose LNURL-pay routes the wallet resolves (docs/spark-scan-to-pay.md, section 4): the public `lnurlp`
 * routes of the DFX API of each environment, called without a login. The list is fixed in code, one per environment;
 * no switch file entry and no environment variable widens it. Only `loc` takes `LNURL_LOCAL_ORIGINS`, pairs
 * `<origin in the link>=<origin to connect to>` separated by commas, because a local DFX API writes
 * `http://localhost:<port>` into its links and is reached under another name (the app's Full-Stack harness); the
 * variable on any other environment stops the start.
 */
export const LNURL_HOSTS: Readonly<Record<WalletEnvironment, readonly string[]>> = Object.freeze({
  prd: Object.freeze(['api.dfx.swiss']),
  stg: Object.freeze(['stg.api.dfx.swiss']),
  dev: Object.freeze(['dev.api.dfx.swiss']),
  loc: Object.freeze([]),
});

/** The variable of the local pairs (`loc` only). */
export const LNURL_LOCAL_ORIGINS_VARIABLE = 'LNURL_LOCAL_ORIGINS';

/** A URL of a listed host: `link` as the link names it, `connect` where the request goes (equal but on `loc`). */
export type ListedLnurl = { link: URL; connect: URL };

/**
 * A URL the wallet resolves: one of a listed DFX API host (`dfx`: the sync service resolves it in a lookup), or of a
 * third-party LNURL server (owner decision D2, reversed flow), whose invoice the device fetches itself; this service
 * makes no request to such a server.
 */
export type ReachableLnurl = ListedLnurl & { dfx: boolean };

/** Name suffixes of networks that are no public internet; a host under one is never a third-party LNURL server. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.corp', '.home.arpa'];
const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * True for a host name that may name a third-party LNURL server (owner decision D2): a DNS name of at least two
 * labels with a top-level label that is no number, and not under a local suffix (so never `localhost`). IP literals are
 * refused: a payment request names its server by name. The device applies the same rule (`sparkLnurlServerHost` of
 * `@dfx.swiss/wallet`) before it asks such a server.
 */
export function publicLnurlHost(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  const labels = name.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => HOST_LABEL.test(label)) &&
    !/^\d+$/.test(labels[labels.length - 1]) &&
    !LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

/**
 * The host name of `url` as the host list compares it: in lower case (as `URL` answers it) without one trailing dot, so
 * the fully qualified form `api.dfx.swiss.` is the listed host `api.dfx.swiss`, never a third-party server.
 */
export function lnurlHostName(url: URL): string {
  return url.hostname.replace(/\.$/, '');
}

/** The origin of `url` with its host name as the host list compares it ({@link lnurlHostName}). */
export function lnurlOrigin(url: URL): string {
  return `${url.protocol}//${lnurlHostName(url)}${url.port ? `:${url.port}` : ''}`;
}

const LOCAL_RULE = `${LNURL_LOCAL_ORIGINS_VARIABLE} must be pairs <origin>=<origin> of http or https origins, separated by commas`;

function parseOrigin(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(LOCAL_RULE);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    raw.replace(/\/$/, '').toLowerCase() !== url.origin
  ) {
    throw new Error(LOCAL_RULE);
  }
  return url;
}

/** Parses `LNURL_LOCAL_ORIGINS` into link origin -> connect origin; throws (stops the start) for anything else. */
export function parseLocalOrigins(raw: string | undefined, environment: WalletEnvironment): ReadonlyMap<string, URL> {
  const text = raw?.trim() ?? '';
  if (text === '') {
    return new Map();
  }
  if (environment !== 'loc') {
    throw new Error(`${LNURL_LOCAL_ORIGINS_VARIABLE} is accepted only on loc`);
  }
  const pairs = new Map<string, URL>();
  for (const pair of text.split(',')) {
    const parts = pair.trim().split('=');
    if (parts.length !== 2) {
      throw new Error(LOCAL_RULE);
    }
    pairs.set(parseOrigin(parts[0].trim()).origin, parseOrigin(parts[1].trim()));
  }
  return pairs;
}

/**
 * The host list of one process. `listed` answers the URL to connect to for a URL of a listed host on a public `lnurlp`
 * route (`dfxLnurlpPath`: a pay request or its callback), and undefined for every other URL: another host, another
 * scheme or port than the list's (`https`, port 443), user info, or any other path of a listed host. Both the
 * endpoints (to refuse a destination before a lookup is written) and the sync service (before every request) ask it.
 */
export class LnurlHostList {
  private readonly hosts: ReadonlySet<string>;

  constructor(
    hosts: readonly string[],
    private readonly localOrigins: ReadonlyMap<string, URL> = new Map(),
  ) {
    this.hosts = new Set(hosts);
  }

  static forEnvironment(environment: WalletEnvironment, localOrigins: string | undefined): LnurlHostList {
    return new LnurlHostList(LNURL_HOSTS[environment], parseLocalOrigins(localOrigins, environment));
  }

  listed(url: URL): ListedLnurl | undefined {
    return dfxLnurlpPath(url.pathname) ? this.onHost(url) : undefined;
  }

  /**
   * The URL to connect to for the route of a listed host that takes the signed transaction of an OpenCryptoPay payment
   * (`dfxTransactionPath`), and undefined for every other URL. Only the hand-over of the sync service asks it: such a URL
   * is never read from a link, so `listed` and `reachable` refuse it.
   */
  handover(url: URL): ListedLnurl | undefined {
    return dfxTransactionPath(url.pathname) ? this.onHost(url) : undefined;
  }

  private onHost(url: URL): ListedLnurl | undefined {
    if (url.username || url.password) {
      return undefined;
    }
    const local = this.localOrigins.get(lnurlOrigin(url));
    if (local) {
      return { link: url, connect: new URL(`${url.pathname}${url.search}`, local) };
    }
    if (url.protocol !== 'https:' || url.port !== '' || !this.hosts.has(lnurlHostName(url))) {
      return undefined;
    }
    // A listed host named with its trailing dot (`api.dfx.swiss.`) is the listed host: it is reached by its listed name.
    const connect = new URL(url.toString());
    connect.hostname = lnurlHostName(url);
    return { link: url, connect };
  }

  /** True for a URL on a listed host or a local origin, whatever its path, scheme or port. */
  private onListedHost(url: URL): boolean {
    return this.hosts.has(lnurlHostName(url)) || this.localOrigins.has(lnurlOrigin(url));
  }

  /**
   * A URL the wallet resolves (owner decision D2): a listed one (`dfx`), else one of a third-party LNURL server over
   * https on the default port without user info whose host is a public name (`publicLnurlHost`). Undefined for every
   * other URL, also every URL of a listed DFX host that `listed` refuses (another path than a public `lnurlp` route):
   * such a host is never a third-party server. The endpoints refuse it with the reason `hostNotAllowed` before a row is
   * written.
   */
  reachable(url: URL): ReachableLnurl | undefined {
    const listed = this.listed(url);
    if (listed) {
      return { ...listed, dfx: true };
    }
    if (
      this.onListedHost(url) ||
      url.username ||
      url.password ||
      url.protocol !== 'https:' ||
      url.port !== '' ||
      !publicLnurlHost(url.hostname)
    ) {
      return undefined;
    }
    return { link: url, connect: url, dfx: false };
  }
}
