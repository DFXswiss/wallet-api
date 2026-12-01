import type { SyncJob } from '../job-runner';
import type { SyncModuleFactory } from '../sync-app';
import { readBitcoinSyncConfig } from './bitcoin-config';
import { BitcoinChainSync } from './bitcoin-chain-sync';
import { BitcoinStore } from './bitcoin-store';
import { Connector, socketConnector } from './electrum-client';
import { DEFAULT_ELECTRUM_OPTIONS, ElectrumConnection, ElectrumConnectionOptions } from './electrum-connection';
import { Resolve, assertOwnChainEndpoints } from './endpoint-guard';

export type BitcoinModuleDependencies = {
  connector: Connector;
  resolve?: Resolve;
  electrumOptions: ElectrumConnectionOptions;
};

/** The job names of a blockchain: `bitcoin.<blockchain>.tip`, `.fees`, `.addresses`. */
export function bitcoinJobName(blockchain: string, kind: 'tip' | 'fees' | 'addresses'): string {
  return `bitcoin.${blockchain}.${kind}`;
}

/**
 * The Bitcoin part of the sync service: per configured blockchain one Electrum connection (its only chain source),
 * the jobs tip (with reorgs and the index lag), fees, and addresses, and the index check of `/health`. No blockchain
 * configured: no jobs.
 */
export function bitcoinModule(
  deps: BitcoinModuleDependencies = { connector: socketConnector, electrumOptions: DEFAULT_ELECTRUM_OPTIONS },
): SyncModuleFactory {
  return async ({ env, config, db, metrics, log, trigger }) => {
    const bitcoin = readBitcoinSyncConfig(env, config.environment);
    await assertOwnChainEndpoints(config.environment, bitcoin, deps.resolve);
    const connections: ElectrumConnection[] = [];
    const syncs: BitcoinChainSync[] = [];
    const jobs: SyncJob[] = [];
    for (const chain of bitcoin.chains) {
      const blockchain = chain.network.blockchain;
      const ref: { electrum?: ElectrumConnection } = {};
      const sync = new BitcoinChainSync(
        chain,
        { gapLimit: bitcoin.gapLimit, reorgDepth: bitcoin.reorgDepth, maxIndexLag: bitcoin.maxIndexLag },
        new BitcoinStore(db, blockchain),
        () => ref.electrum as ElectrumConnection,
        metrics,
        log,
        (kind) => trigger(bitcoinJobName(blockchain, kind)),
      );
      const connection = new ElectrumConnection(
        blockchain,
        chain.electrum,
        chain.genesisHash,
        sync,
        log,
        metrics,
        deps.electrumOptions,
        deps.connector,
      );
      ref.electrum = connection;
      connections.push(connection);
      syncs.push(sync);
      jobs.push(
        { name: bitcoinJobName(blockchain, 'tip'), intervalMs: bitcoin.tipIntervalMs, run: () => sync.syncTip() },
        { name: bitcoinJobName(blockchain, 'fees'), intervalMs: bitcoin.feeIntervalMs, run: () => sync.syncFees() },
        {
          name: bitcoinJobName(blockchain, 'addresses'),
          intervalMs: bitcoin.addressIntervalMs,
          run: () => sync.syncAddresses(),
        },
      );
    }
    return {
      jobs,
      checks: () => syncs.map((sync) => sync.indexHealth()),
      start: async () => connections.forEach((connection) => connection.start()),
      stop: async () => {
        await Promise.all(connections.map((connection) => connection.stop()));
      },
    };
  };
}
