/**
 * The violations of docs/architecture-rule.md that the code has today, listed so the architecture checks stay green
 * while they remain visible. Each step of docs/sync-migration-plan.md removes its entries from this file.
 *
 * The checks compare in both directions:
 * - a violation that is not listed here fails the check (no new violation can come in);
 * - an entry whose violation is gone fails the check as well, until the entry is removed (the list cannot go stale).
 *
 * Nothing may be added to this file. A pull request that adds an entry is rejected (REVIEW.md).
 */

/**
 * Endpoint cases of endpoints-offline.spec.ts (`<route> (<label>)`) that still reach outside the database, with the
 * inventory number of docs/sync-migration-plan.md and the plan step that removes them.
 */
export const KNOWN_ENDPOINT_VIOLATIONS: Readonly<Record<string, string>> = {
  'GET /v1/wallet/esplora/:blockchain/* (Esplora forwarding, Bitcoin)': 'E1, step 3',
  'GET /v1/wallet/esplora/:blockchain/* (Esplora forwarding, BitcoinRegtest)': 'E2, step 3',
  'POST /v1/wallet/esplora/:blockchain/tx (Esplora transaction forwarding)': 'E3, step 6',
  'POST /v1/wallet/evm/:chainId/rpc (EVM JSON-RPC forwarding)': 'E4, step 8',
  'POST /v1/wallet/bitcoin/:blockchain/account (account view (balance, UTXOs, history))': 'E5, step 3',
  'GET /v1/wallet/bitcoin/:blockchain/fees (fee rates)': 'E6, step 3',
  'POST /v1/wallet/bitcoin/:blockchain/prepare (prepare a payment)': 'E7, step 6',
  'POST /v1/wallet/bitcoin/:blockchain/submit (submit a signed payment (send))': 'E8, step 6',
  'POST /v1/wallet/bitcoin/:blockchain/balance-history (balance history)': 'E9, step 5',
  'GET /v1/wallet/prices (prices)': 'E10, step 4',
  'GET /v1/wallet/prices/btc/history (price history)': 'E11, step 4',
  'GET /v1/wallet/lnurl (LNURL lookup)': 'E12, step 7',
  'GET /v1/wallet/lightning-address/:address (Lightning address lookup)': 'E13, step 7',
  'GET /v1/wallet/ens/address (ENS name to address)': 'E14, step 7',
  'GET /v1/wallet/ens/name (ENS address to name)': 'E15, step 7',
};

/**
 * Findings of no-outbound-clients.spec.ts, without line numbers (`<file> <finding>`), so that edits elsewhere in a
 * file do not change them. All of them go with step 9, when the client moves to `src/sync/`.
 */
export const KNOWN_SOURCE_FINDINGS: readonly string[] = [
  "src/outbound/fetch-http-transport.ts imports the network client module 'node:http'",
  "src/outbound/fetch-http-transport.ts imports the network client module 'node:https'",
  "src/outbound/fetch-http-transport.ts uses the network global 'fetch'",
  "src/outbound/system-host-resolver.ts imports the network client module 'node:dns/promises'",
];

/** Modules outside a client package that import one, and controllers that reach one (step 9 removes them). */
export const KNOWN_CLIENT_PACKAGE_USERS: readonly string[] = [
  'src/app.module.ts imports src/outbound/outbound.module.ts',
  'src/lnurl/lnurl.module.ts imports src/outbound/outbound.module.ts',
  'src/lnurl/lnurl.service.ts imports src/outbound/safe-fetch.service.ts',
  'src/prices/price-history.service.ts imports src/outbound/safe-fetch.service.ts',
  'src/prices/prices.module.ts imports src/outbound/outbound.module.ts',
  'src/prices/prices.service.ts imports src/outbound/safe-fetch.service.ts',
  'src/proxy/proxy.module.ts imports src/outbound/outbound.module.ts',
  'src/proxy/proxy.service.ts imports src/outbound/http-transport.ts',
  'src/bitcoin/bitcoin-balance-history.controller.ts reaches src/outbound/safe-fetch.service.ts',
  'src/bitcoin/bitcoin.controller.ts reaches src/outbound/http-transport.ts',
  'src/ens/ens.controller.ts reaches src/outbound/http-transport.ts',
  'src/lnurl/lnurl.controller.ts reaches src/outbound/safe-fetch.service.ts',
  'src/prices/price-history.controller.ts reaches src/outbound/safe-fetch.service.ts',
  'src/prices/prices.controller.ts reaches src/outbound/safe-fetch.service.ts',
  'src/proxy/proxy.controller.ts reaches src/outbound/http-transport.ts',
];

/**
 * Compares what a check found with what is listed. Returns the new violations (found, not listed) and the stale
 * entries (listed, not found); both must be empty.
 */
export function compareWithKnown(found: readonly string[], known: readonly string[]) {
  const foundSet = new Set(found);
  const knownSet = new Set(known);
  return {
    newViolations: [...foundSet].filter((item) => !knownSet.has(item)).sort(),
    fixedButStillListed: [...knownSet].filter((item) => !foundSet.has(item)).sort(),
  };
}
