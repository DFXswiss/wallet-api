import { WalletEnvironment } from '../../config/environment';
import { BITCOIN_NETWORKS, BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import { Env, integerVariable } from '../config';

export type ElectrumEndpoint = { host: string; port: number };

export type CoreRpcAuth = { kind: 'password'; user: string; password: string } | { kind: 'cookie'; file: string };

export type CoreRpcEndpoint = { url: string; host: string; auth: CoreRpcAuth };

export type BitcoinChainConfig = {
  network: BitcoinNetwork;
  /** `chain` of Bitcoin Core's `getblockchaininfo` for this network; the sync refuses another node. */
  coreChain: string;
  electrum: ElectrumEndpoint;
  rpc: CoreRpcEndpoint;
};

export type BitcoinSyncConfig = {
  chains: BitcoinChainConfig[];
  gapLimit: number;
  /** How many of the newest blocks are compared for a reorg on every tip run. */
  reorgDepth: number;
  tipIntervalMs: number;
  feeIntervalMs: number;
  addressIntervalMs: number;
};

const CORE_CHAINS: Readonly<Record<string, string>> = {
  Bitcoin: 'main',
  BitcoinTestnet4: 'testnet4',
  BitcoinRegtest: 'regtest',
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

function parseUrl(raw: string | undefined, name: string, protocols: readonly string[]): URL {
  const invalid = new Error(`${name} must be a ${protocols.join(' or ')}//host:port URL without credentials or path`);
  if (!raw || !raw.trim()) {
    throw new Error(`${name} is required`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw invalid;
  }
  if (
    !protocols.includes(url.protocol) ||
    url.username ||
    url.password ||
    !url.port ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash
  ) {
    throw invalid;
  }
  return url;
}

/** Host name of a URL without the brackets of an IPv6 literal. */
export function bareHost(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
}

export function parseElectrumUrl(raw: string | undefined, name: string): ElectrumEndpoint {
  const url = parseUrl(raw, name, ['tcp:']);
  return { host: bareHost(url), port: Number(url.port) };
}

function readRpc(env: Env, blockchain: string): CoreRpcEndpoint {
  const urlName = chainVariable(blockchain, 'RPC_URL');
  const url = parseUrl(env[urlName], urlName, ['http:', 'https:']);
  const userName = chainVariable(blockchain, 'RPC_USER');
  const passwordName = chainVariable(blockchain, 'RPC_PASSWORD');
  const cookieName = chainVariable(blockchain, 'RPC_COOKIE_FILE');
  const user = env[userName]?.trim();
  const password = env[passwordName];
  const cookie = env[cookieName]?.trim();
  let auth: CoreRpcAuth;
  if (user && password) {
    if (cookie) {
      throw new Error(`set either ${userName} and ${passwordName} or ${cookieName}, not both`);
    }
    auth = { kind: 'password', user, password };
  } else if (cookie && !user && !password) {
    auth = { kind: 'cookie', file: cookie };
  } else {
    throw new Error(`${userName} and ${passwordName}, or ${cookieName}, are required`);
  }
  return { url: url.origin, host: bareHost(url), auth };
}

/**
 * Reads the Bitcoin part of the sync configuration. `SYNC_BITCOIN_BLOCKCHAINS` lists the blockchains to sync
 * (comma-separated, empty: none); each needs its Electrum endpoint and its Bitcoin Core RPC endpoint with the
 * credentials of the sync service's own RPC user. Nothing has a default host.
 */
export function readBitcoinSyncConfig(env: Env, environment: WalletEnvironment): BitcoinSyncConfig {
  const names = (env.SYNC_BITCOIN_BLOCKCHAINS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (new Set(names).size !== names.length) {
    throw new Error('SYNC_BITCOIN_BLOCKCHAINS names a blockchain twice');
  }
  const chains = names.map((blockchain) => {
    if (!ALLOWED[environment].includes(blockchain)) {
      throw new Error(`SYNC_BITCOIN_BLOCKCHAINS: ${blockchain} is not synced when ENVIRONMENT is ${environment}`);
    }
    const electrumName = chainVariable(blockchain, 'ELECTRUM_URL');
    return {
      network: BITCOIN_NETWORKS[blockchain],
      coreChain: CORE_CHAINS[blockchain],
      electrum: parseElectrumUrl(env[electrumName], electrumName),
      rpc: readRpc(env, blockchain),
    };
  });
  return {
    chains,
    gapLimit: integerVariable(env, 'SYNC_BITCOIN_GAP_LIMIT', 20, 1, 1000),
    reorgDepth: integerVariable(env, 'SYNC_BITCOIN_REORG_DEPTH', 100, 6, 2016),
    tipIntervalMs: integerVariable(env, 'SYNC_BITCOIN_TIP_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
    feeIntervalMs: integerVariable(env, 'SYNC_BITCOIN_FEE_INTERVAL_SECONDS', 60, 5, 3600) * 1000,
    addressIntervalMs: integerVariable(env, 'SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
  };
}
