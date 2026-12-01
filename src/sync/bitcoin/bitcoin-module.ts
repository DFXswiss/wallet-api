import type { SyncJob } from '../job-runner';
import type { SyncModuleFactory } from '../sync-app';
import { readBitcoinSyncConfig } from './bitcoin-config';
import { BitcoinChainSync } from './bitcoin-chain-sync';
import { BitcoinStore } from './bitcoin-store';
import { CoreRpcClient } from './core-rpc';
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
 * The Bitcoin part of the sync service: per configured blockchain one Electrum connection, one Bitcoin Core RPC
 * client, and the jobs tip (with reorgs), fees, and addresses. No blockchain configured: no jobs.
 */
export function bitcoinModule(
  deps: BitcoinModuleDependencies = { connector: socketConnector, electrumOptions: DEFAULT_ELECTRUM_OPTIONS },
): SyncModuleFactory {
  return async ({ env, config, db, metrics, log, trigger }) => {
    const bitcoin = readBitcoinSyncConfig(env, config.environment);
    await assertOwnChainEndpoints(config.environment, bitcoin, deps.resolve);
    const connections: ElectrumConnection[] = [];
    const jobs: SyncJob[] = [];
    for (const chain of bitcoin.chains) {
      const blockchain = chain.network.blockchain;
      const ref: { electrum?: ElectrumConnection } = {};
      const sync = new BitcoinChainSync(
        chain,
        { gapLimit: bitcoin.gapLimit, reorgDepth: bitcoin.reorgDepth },
        new BitcoinStore(db, blockchain),
        () => ref.electrum as ElectrumConnection,
        new CoreRpcClient(chain.rpc),
        metrics,
        log,
        (kind) => trigger(bitcoinJobName(blockchain, kind)),
      );
      const connection = new ElectrumConnection(
        blockchain,
        chain.electrum,
        sync,
        log,
        metrics,
        deps.electrumOptions,
        deps.connector,
      );
      ref.electrum = connection;
      connections.push(connection);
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
      start: async () => connections.forEach((connection) => connection.start()),
      stop: async () => {
        await Promise.all(connections.map((connection) => connection.stop()));
      },
    };
  };
}
