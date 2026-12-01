import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from '../../outbound/public-address';
import type { BitcoinSyncConfig } from './bitcoin-config';

export type Resolve = (host: string) => Promise<{ address: string }[]>;

const systemResolve: Resolve = (host) => lookup(host, { all: true, verbatim: true });

/**
 * The `prd` guard of docs/sync-migration-plan.md, 2.2: on `prd` the chain endpoint must be DFX's own server. The sync
 * service has no list of public servers and no fallback; it refuses to start when an Electrum host is, or resolves to,
 * a public internet address. DFX's own index is reached over its private network or a local tunnel endpoint.
 */
export async function assertOwnChainEndpoints(
  environment: string,
  config: BitcoinSyncConfig,
  resolve: Resolve = systemResolve,
): Promise<void> {
  if (environment !== 'prd') {
    return;
  }
  for (const chain of config.chains) {
    const blockchain = chain.network.blockchain;
    const host = chain.electrum.host;
    let addresses: string[];
    if (isIP(host)) {
      addresses = [host];
    } else {
      try {
        addresses = (await resolve(host)).map((entry) => entry.address);
      } catch {
        throw new Error(`${blockchain} Electrum host does not resolve`);
      }
    }
    if (addresses.length === 0 || addresses.some((address) => isPublicAddress(address))) {
      throw new Error(`${blockchain} Electrum endpoint is not one of DFX's own servers (public address) on prd`);
    }
  }
}
