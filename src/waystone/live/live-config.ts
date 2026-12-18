/**
 * The settings of the live Waystone regtest path (README.md, "Live regtest path"), read from the variables of the
 * process by wallet-api and by the sync service alike. Only the sync service talks to the node; wallet-api only needs
 * to know whether one is configured. The node is always on 127.0.0.1: there is no variable for its host or a URL.
 */

/** The only host of the node. */
export const WAYSTONE_NODE_HOST = '127.0.0.1';

/** The one form of an explorer URL that is answered: a port on 127.0.0.1, nothing else. */
const EXPLORER_URL = /^http:\/\/127\.0\.0\.1:[0-9]{2,5}\/$/;

export type WaystoneLiveConfig = {
  /** The node's RPC port and cookie file, or null when either is missing or malformed (the live path is off). */
  node: { port: number; cookiePath: string } | null;
  /** `WAYSTONE_REGTEST_EXPLORER_URL` when it has the one accepted form, else null. */
  explorerUrl: string | null;
  /** Whether `WAYSTONE_REGTEST_EXPLORER_URL` was set but ignored (the caller logs it). */
  explorerIgnored: boolean;
};

export function readWaystoneLiveConfig(get: (name: string) => string | undefined): WaystoneLiveConfig {
  const rawPort = get('WAYSTONE_REGTEST_NODE_RPC_PORT')?.trim() ?? '';
  const cookiePath = get('WAYSTONE_REGTEST_NODE_COOKIE_PATH')?.trim() ?? '';
  const port = /^[0-9]{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
  const rawExplorer = get('WAYSTONE_REGTEST_EXPLORER_URL')?.trim() ?? '';
  const explorerUrl = EXPLORER_URL.test(rawExplorer) ? rawExplorer : null;
  return {
    node: port >= 1 && port <= 65535 && cookiePath !== '' ? { port, cookiePath } : null,
    explorerUrl,
    explorerIgnored: rawExplorer !== '' && explorerUrl === null,
  };
}
