import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from '../../outbound/public-address';
import type { BitcoinSyncConfig } from './bitcoin-config';

export type Resolve = (host: string) => Promise<{ address: string }[]>;

const systemResolve: Resolve = (host) => lookup(host, { all: true, verbatim: true });

/**
 * The `prd` guard of docs/sync-migration-plan.md, 2.2: on `prd` the chain endpoints must be DFX's own servers. The
 * sync service has no list of public servers and no fallback; it refuses to start when an Electrum or RPC host is,
 * or resolves to, a public internet address. DFX's own servers are reached over its private network.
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
    for (const [kind, host] of [
      ['Electrum', chain.electrum.host],
      ['RPC', chain.rpc.host],
    ] as const) {
      let addresses: string[];
      if (isIP(host)) {
        addresses = [host];
      } else {
        try {
          addresses = (await resolve(host)).map((entry) => entry.address);
        } catch {
          throw new Error(`${blockchain} ${kind} host does not resolve`);
        }
      }
      if (addresses.length === 0 || addresses.some((address) => isPublicAddress(address))) {
        throw new Error(`${blockchain} ${kind} endpoint is not one of DFX's own servers (public address) on prd`);
      }
    }
  }
}
