import { walletError } from '../common/wallet-error';
import { ProxyService } from '../proxy/proxy.service';
import { BitcoinNetwork, bitcoinNetwork } from './bitcoin-network';

// Request steps shared by every /v1/wallet/bitcoin/:blockchain/* service, so each route resolves the blockchain,
// checks the wallet addresses, and reads Esplora the same way.

/** Unknown ids and ids without an Esplora upstream (always `BitcoinRegtest` on prd) answer 404. */
export function resolveBitcoinNetwork(proxy: ProxyService, blockchain: string): BitcoinNetwork {
  const network = bitcoinNetwork(blockchain);
  if (!network || !proxy.esploraBase(blockchain)) {
    throw walletError(404, 'EsploraNotConfigured');
  }
  return network;
}

export { decodeWalletAddresses } from './bitcoin-network';

/** An Esplora GET that must answer 200; anything else answers 502 `OutboundRequestFailed`. */
export async function esploraText(proxy: ProxyService, blockchain: string, path: string): Promise<string> {
  const response = await proxy.esploraGet(blockchain, path);
  if (response.status !== 200) {
    throw walletError(502, 'OutboundRequestFailed');
  }
  return Buffer.from(response.body).toString('utf8');
}

/** An Esplora GET that must answer 200 with JSON; anything else answers 502 `OutboundRequestFailed`. */
export async function esploraJson(proxy: ProxyService, blockchain: string, path: string): Promise<unknown> {
  const text = await esploraText(proxy, blockchain, path);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw walletError(502, 'OutboundRequestFailed');
  }
}
