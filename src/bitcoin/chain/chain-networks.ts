import { walletError } from '../../common/wallet-error';
import { BitcoinNetwork, bitcoinNetwork } from '../bitcoin-network';

/** Regtest is play money: never on `prd`. */
export const REGTEST_ENVIRONMENTS: readonly string[] = ['stg', 'dev', 'loc'];

/**
 * The network of a blockchain the database read routes answer for: a known Bitcoin network, `BitcoinRegtest` only on
 * stg, dev, and loc. Answers no longer depend on an Esplora upstream; the rows come from the sync service. Throws 404
 * `EsploraNotConfigured` (the code the routes answered before) otherwise.
 */
export function chainNetwork(environment: string | undefined, blockchain: string): BitcoinNetwork {
  const network = bitcoinNetwork(blockchain);
  if (!network || (blockchain === 'BitcoinRegtest' && !REGTEST_ENVIRONMENTS.includes(environment ?? ''))) {
    throw walletError(404, 'EsploraNotConfigured');
  }
  return network;
}
