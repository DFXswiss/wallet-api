import { WalletEnvironment } from '../../config/environment';
import { MAX_REORG_DEPTH_BLOCKS } from '../../bitcoin/bitcoin-limits';
import { BITCOIN_NETWORKS, BitcoinNetwork } from '../../bitcoin/bitcoin-network';
import { bitcoinBlockchainsOf } from '../../bitcoin/chain/chain-networks';
import { Env, integerVariable } from '../config';

export type ElectrumEndpoint = { host: string; port: number };

/** A block of a chain by height and hash: a chain is the one whose block at that height has that hash. */
export type ChainCheckpoint = { height: number; hash: string };

/**
 * What tells a chain from every other one: the hash of its genesis block, and for a chain that shares its genesis block
 * with others (every signet has the same) a checkpoint as well. The sync refuses an Electrum server that serves
 * another chain.
 */
export type ChainIdentity = { genesisHash: string; checkpoint?: ChainCheckpoint };

export type BitcoinChainConfig = ChainIdentity & {
  network: BitcoinNetwork;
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
  // The genesis block of every signet (BIP-325), Mutinynet's as well: alone it does not tell Mutinynet from the
  // default signet or any other one, so Mutinynet has a checkpoint (`CHECKPOINTS`).
  BitcoinMutinynet: '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
};

/**
 * The checkpoints of the chains that share their genesis block with others. Mutinynet: block 2000000, as
 * https://mutinynet.com/api/block-height/2000000 answers it. Its node runs with
 * `signetchallenge=512102f7561d208dd9ae99bf497273e16f389bdbd6c4742ddb8e6b216e64fa2928ad8f51ae` and `signetblocktime=30`
 * (https://blog.mutinywallet.com/mutinynet/; docs/sync-service.md, "Mutinynet").
 */
export const CHECKPOINTS: Readonly<Record<string, ChainCheckpoint>> = {
  BitcoinMutinynet: { height: 2_000_000, hash: '0000033ea7f4cb1016a27257ceb32a7900f92436dbd3080873a6344508c7a9b9' },
};

/** The identity of a known blockchain: its genesis hash, and its checkpoint where it has one. */
export function chainIdentityOf(blockchain: string): ChainIdentity {
  const checkpoint = Object.hasOwn(CHECKPOINTS, blockchain) ? CHECKPOINTS[blockchain] : undefined;
  return checkpoint
    ? { genesisHash: GENESIS_HASHES[blockchain], checkpoint }
    : { genesisHash: GENESIS_HASHES[blockchain] };
}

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
 * none), each named once and one of the environment (`bitcoinBlockchainsOf` of src/bitcoin/chain/chain-networks.ts,
 * the list the routes answer): on `dev`, `stg`, and `prd` alike `Bitcoin` and `BitcoinMutinynet`; `BitcoinTestnet4`
 * and `BitcoinRegtest` only on `loc`.
 */
export function syncedBitcoinBlockchains(env: Env, environment: WalletEnvironment): string[] {
  const names = (env.SYNC_BITCOIN_BLOCKCHAINS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (new Set(names).size !== names.length) {
    throw new Error('SYNC_BITCOIN_BLOCKCHAINS names a blockchain twice');
  }
  const allowed = bitcoinBlockchainsOf(environment);
  for (const blockchain of names) {
    if (!allowed.includes(blockchain)) {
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
      ...chainIdentityOf(blockchain),
      electrum: parseElectrumUrl(env[electrumName], electrumName),
    };
  });
  return {
    chains,
    gapLimit: integerVariable(env, 'SYNC_BITCOIN_GAP_LIMIT', 20, 1, 1000),
    reorgDepth: integerVariable(env, 'SYNC_BITCOIN_REORG_DEPTH', 100, 6, MAX_REORG_DEPTH_BLOCKS),
    maxIndexLag: integerVariable(env, 'SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS', 2, 0, 1000),
    tipIntervalMs: integerVariable(env, 'SYNC_BITCOIN_TIP_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
    feeIntervalMs: integerVariable(env, 'SYNC_BITCOIN_FEE_INTERVAL_SECONDS', 60, 5, 3600) * 1000,
    addressIntervalMs: integerVariable(env, 'SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
    broadcastIntervalMs: integerVariable(env, 'SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS', 5, 1, 3600) * 1000,
  };
}
