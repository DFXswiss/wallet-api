import { WalletEnvironment } from '../../config/environment';
import { BITCOIN_NETWORKS, BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import { Env, integerVariable } from '../config';

export type ElectrumEndpoint = { host: string; port: number };

export type BitcoinChainConfig = {
  network: BitcoinNetwork;
  /** Hash of the network's genesis block; the sync refuses an Electrum server of another chain. */
  genesisHash: string;
  electrum: ElectrumEndpoint;
};

export type BitcoinSyncConfig = {
  chains: BitcoinChainConfig[];
  gapLimit: number;
  /** How many of the newest blocks are compared for a reorg on every tip run. */
  reorgDepth: number;
  /** `/health` is degraded while the Electrum index is more blocks than this behind its node. */
  maxIndexLag: number;
  tipIntervalMs: number;
  feeIntervalMs: number;
  addressIntervalMs: number;
  /** The broadcaster polls this often besides the notifications of wallet-api. */
  broadcastIntervalMs: number;
};

export const GENESIS_HASHES: Readonly<Record<string, string>> = {
  Bitcoin: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  BitcoinTestnet4: '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043',
  BitcoinRegtest: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
};

/** The blockchains a sync environment may name; regtest is play money and never on `prd`. */
const ALLOWED: Readonly<Record<WalletEnvironment, readonly string[]>> = {
  prd: ['Bitcoin'],
  stg: ['Bitcoin', 'BitcoinTestnet4', 'BitcoinRegtest'],
  dev: ['Bitcoin', 'BitcoinTestnet4', 'BitcoinRegtest'],
  loc: ['Bitcoin', 'BitcoinTestnet4', 'BitcoinRegtest'],
};

/** `SYNC_<BLOCKCHAIN>_...`, for example `SYNC_BITCOINREGTEST_ELECTRUM_URL`. */
export function chainVariable(blockchain: string, name: string): string {
  return `SYNC_${blockchain.toUpperCase()}_${name}`;
}

/** Host name of a URL without the brackets of an IPv6 literal. */
export function bareHost(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
}

/** Parses `tcp://host:port`; the error names the variable, never the value. */
export function parseElectrumUrl(raw: string | undefined, name: string): ElectrumEndpoint {
  if (!raw || !raw.trim()) {
    throw new Error(`${name} is required`);
  }
  const invalid = new Error(`${name} must be a tcp://host:port URL without credentials or path`);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw invalid;
  }
  if (
    url.protocol !== 'tcp:' ||
    url.username ||
    url.password ||
    !url.port ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash
  ) {
    throw invalid;
  }
  return { host: bareHost(url), port: Number(url.port) };
}

/**
 * The blockchains the sync service of the environment syncs: `SYNC_BITCOIN_BLOCKCHAINS` (comma-separated, empty:
 * none), each named once and allowed in the environment (on `prd` only `Bitcoin`).
 */
export function syncedBitcoinBlockchains(env: Env, environment: WalletEnvironment): string[] {
  const names = (env.SYNC_BITCOIN_BLOCKCHAINS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (new Set(names).size !== names.length) {
    throw new Error('SYNC_BITCOIN_BLOCKCHAINS names a blockchain twice');
  }
  for (const blockchain of names) {
    if (!ALLOWED[environment].includes(blockchain)) {
      throw new Error(`SYNC_BITCOIN_BLOCKCHAINS: ${blockchain} is not synced when ENVIRONMENT is ${environment}`);
    }
  }
  return names;
}

/**
 * Reads the Bitcoin part of the sync configuration. `SYNC_BITCOIN_BLOCKCHAINS` lists the blockchains to sync
 * (`syncedBitcoinBlockchains`); each needs only its Electrum endpoint (romanz/electrs). The sync service has no RPC
 * access to Bitcoin Core: electrs passes fees, verbose transactions, and broadcasts on to its node. Nothing has a
 * default host.
 */
export function readBitcoinSyncConfig(env: Env, environment: WalletEnvironment): BitcoinSyncConfig {
  const chains = syncedBitcoinBlockchains(env, environment).map((blockchain) => {
    const electrumName = chainVariable(blockchain, 'ELECTRUM_URL');
    return {
      network: BITCOIN_NETWORKS[blockchain],
      genesisHash: GENESIS_HASHES[blockchain],
      electrum: parseElectrumUrl(env[electrumName], electrumName),
    };
  });
  return {
    chains,
    gapLimit: integerVariable(env, 'SYNC_BITCOIN_GAP_LIMIT', 20, 1, 1000),
    reorgDepth: integerVariable(env, 'SYNC_BITCOIN_REORG_DEPTH', 100, 6, 2016),
    maxIndexLag: integerVariable(env, 'SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS', 2, 0, 1000),
    tipIntervalMs: integerVariable(env, 'SYNC_BITCOIN_TIP_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
    feeIntervalMs: integerVariable(env, 'SYNC_BITCOIN_FEE_INTERVAL_SECONDS', 60, 5, 3600) * 1000,
    addressIntervalMs: integerVariable(env, 'SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
    broadcastIntervalMs: integerVariable(env, 'SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
  };
}
