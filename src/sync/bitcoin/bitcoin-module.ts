import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import type { SyncJob } from '../job-runner';
import type { SyncModuleFactory } from '../sync-app';
import { readBitcoinSyncConfig } from './bitcoin-config';
import { BitcoinBroadcaster, BroadcastSettings, DEFAULT_BROADCAST_SETTINGS } from './bitcoin-broadcaster';
import { BitcoinChainSync } from './bitcoin-chain-sync';
import { BitcoinStore } from './bitcoin-store';
import { Connector, socketConnector } from './electrum-client';
import {
  DEFAULT_ELECTRUM_OPTIONS,
  ElectrumConnection,
  ElectrumConnectionOptions,
  ElectrumRole,
} from './electrum-connection';
import { Resolve, assertOwnChainEndpoints } from './endpoint-guard';
import { OUTGOING_CHANNEL, OutgoingStore } from './outgoing-store';

export type BitcoinModuleDependencies = {
  connector: Connector;
  resolve?: Resolve;
  electrumOptions: ElectrumConnectionOptions;
  /** The `LISTEN` connection that wakes the broadcaster; `pg` by default. */
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
  broadcast?: BroadcastSettings;
};

export type BitcoinJobKind = 'tip' | 'fees' | 'addresses' | 'broadcast';

/** The job names of a blockchain: `bitcoin.<blockchain>.tip`, `.fees`, `.addresses`, `.broadcast`. */
export function bitcoinJobName(blockchain: string, kind: BitcoinJobKind): string {
  return `bitcoin.${blockchain}.${kind}`;
}

/**
 * The Bitcoin part of the sync service: per configured blockchain two Electrum connections to its one server (its only
 * chain source), one for the tip, fees, and broadcasts and one for the watched addresses, the jobs tip (with reorgs and the index lag), fees, addresses, and broadcast (the outbox of wallet-api), and the
 * index check of `/health`. One database listener wakes the broadcaster of a blockchain when wallet-api queued a
 * transaction. No blockchain configured: no jobs.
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
    const listener = new DatabaseListener(
      config.databaseUrl,
      log,
      metrics,
      deps.listenOptions ?? DEFAULT_LISTEN_OPTIONS,
      deps.listenClient ?? pgListenClient,
    );
    for (const chain of bitcoin.chains) {
      const blockchain = chain.network.blockchain;
      // Two connections: the address work has its own, so a slow or failing address never holds up the tip, the
      // fees, or a broadcast (a request that times out closes its connection, and electrs answers in order).
      const ref: Partial<Record<ElectrumRole, ElectrumConnection>> = {};
      const electrumOf = () => ref.chain as ElectrumConnection;
      const sync = new BitcoinChainSync(
        chain,
        { gapLimit: bitcoin.gapLimit, reorgDepth: bitcoin.reorgDepth, maxIndexLag: bitcoin.maxIndexLag },
        new BitcoinStore(db, blockchain),
        electrumOf,
        metrics,
        log,
        (kind) => trigger(bitcoinJobName(blockchain, kind)),
        () => ref.addresses as ElectrumConnection,
      );
      for (const role of ['chain', 'addresses'] as const) {
        const connection = new ElectrumConnection(
          blockchain,
          chain.electrum,
          chain.genesisHash,
          sync,
          log,
          metrics,
          deps.electrumOptions,
          deps.connector,
          role,
        );
        ref[role] = connection;
        connections.push(connection);
      }
      syncs.push(sync);
      const broadcastJob = bitcoinJobName(blockchain, 'broadcast');
      const broadcaster = new BitcoinBroadcaster(
        blockchain,
        new OutgoingStore(db, blockchain),
        electrumOf,
        metrics,
        log,
        () => trigger(broadcastJob),
        deps.broadcast ?? DEFAULT_BROADCAST_SETTINGS,
      );
      // The payload names the blockchain; none (after a reconnect of the listener) wakes every broadcaster.
      listener.on(OUTGOING_CHANNEL, (payload) => {
        if (payload === undefined || payload === blockchain) {
          trigger(broadcastJob);
        }
      });
      jobs.push(
        { name: bitcoinJobName(blockchain, 'tip'), intervalMs: bitcoin.tipIntervalMs, run: () => sync.syncTip() },
        { name: bitcoinJobName(blockchain, 'fees'), intervalMs: bitcoin.feeIntervalMs, run: () => sync.syncFees() },
        {
          name: bitcoinJobName(blockchain, 'addresses'),
          intervalMs: bitcoin.addressIntervalMs,
          run: () => sync.syncAddresses(),
        },
        { name: broadcastJob, intervalMs: bitcoin.broadcastIntervalMs, run: () => broadcaster.run() },
      );
    }
    return {
      jobs,
      checks: () => syncs.map((sync) => sync.indexHealth()),
      start: async () => {
        connections.forEach((connection) => connection.start());
        listener.start();
      },
      stop: async () => {
        await listener.stop();
        await Promise.all(connections.map((connection) => connection.stop()));
      },
    };
  };
}
