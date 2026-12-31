import { walletError } from '../../common/wallet-error';
import { BITCOIN_NETWORKS, BitcoinNetwork, bitcoinNetwork } from '../bitcoin-network';

/**
 * The environments of the Waystone regtest experiment (README.md, "Waystone regtest experiment"): every one there is;
 * anything else is refused. The experiment has its own node and its own routes; this list does not decide which
 * blockchains the Bitcoin routes answer (`bitcoinBlockchainsOf`).
 */
export const REGTEST_ENVIRONMENTS: readonly string[] = ['prd', 'stg', 'dev', 'loc'];

/**
 * The environments where the isolated mode of the experiment may run, whose sync service mines the harness node itself;
 * never `stg` or `prd`, which reach only the shared test network.
 */
export const ISOLATED_REGTEST_ENVIRONMENTS: readonly string[] = ['dev', 'loc'];

/**
 * The Bitcoin blockchains of every hosted environment (`dev`, `stg`, and `prd` alike): mainnet and Mutinynet, the test
 * network of the wallet's testnet mode. The Bitcoin routes answer them and the sync service may sync them.
 */
export const HOSTED_BITCOIN_BLOCKCHAINS: readonly string[] = ['Bitcoin', 'BitcoinMutinynet'];

/** The environment of local development and the isolated tests; it alone also has testnet4 and regtest. */
export const LOCAL_ENVIRONMENT = 'loc';

/**
 * The Bitcoin blockchains of an environment: every known network on `loc`, the hosted ones
 * (`HOSTED_BITCOIN_BLOCKCHAINS`) everywhere else, also without a known environment. The routes (`chainNetwork`), the
 * asset list, and the sync service (src/sync/bitcoin/bitcoin-config.ts) take this one list.
 */
export function bitcoinBlockchainsOf(environment: string | undefined): readonly string[] {
  return environment === LOCAL_ENVIRONMENT ? Object.keys(BITCOIN_NETWORKS) : HOSTED_BITCOIN_BLOCKCHAINS;
}

/**
 * The network of a blockchain the database read routes answer for: a known Bitcoin network of the environment
 * (`bitcoinBlockchainsOf`). Answers no longer depend on an Esplora upstream; the rows come from the sync service.
 * Throws 404 `EsploraNotConfigured` (the code the routes answered before) otherwise.
 */
export function chainNetwork(environment: string | undefined, blockchain: string): BitcoinNetwork {
  const network = bitcoinNetwork(blockchain);
  if (!network || !bitcoinBlockchainsOf(environment).includes(blockchain)) {
    throw walletError(404, 'EsploraNotConfigured');
  }
  return network;
}
