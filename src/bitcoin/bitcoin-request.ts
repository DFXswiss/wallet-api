import { walletError } from '../common/wallet-error';
import { ProxyService } from '../proxy/proxy.service';
import { MAX_WALLET_ADDRESSES } from './bitcoin-limits';
import { BitcoinNetwork, DecodedAddress, bitcoinNetwork, decodeWalletAddress } from './bitcoin-network';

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

/** 1 to 50 P2WPKH addresses on the network; duplicates (also in other case) are merged. Throws 400 `AddressInvalid`. */
export function decodeWalletAddresses(network: BitcoinNetwork, raw: unknown): DecodedAddress[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WALLET_ADDRESSES) {
    throw walletError(400, 'AddressInvalid');
  }
  const decoded = new Map<string, DecodedAddress>();
  for (const address of raw) {
    const entry = decodeWalletAddress(network, address);
    decoded.set(entry.address, entry);
  }
  return [...decoded.values()];
}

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

/** The hash of the chain tip (`blocks/tip/hash`, plain text); anything else answers 502 `OutboundRequestFailed`. */
export async function esploraTipHash(proxy: ProxyService, blockchain: string): Promise<string> {
  const hash = (await esploraText(proxy, blockchain, 'blocks/tip/hash')).trim();
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw walletError(502, 'OutboundRequestFailed');
  }
  return hash;
}
