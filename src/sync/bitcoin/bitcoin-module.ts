import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import type { SyncJob } from '../job-runner';
import type { SyncModuleFactory } from '../sync-app';
import { SwapSafetyNet, SwapSafetyNetOptions, swapSafetyNet } from '../dfx/dfx-module';
import { ADDRESS_REQUEST_CHANNEL } from '../../bitcoin/chain/address-request';
import { RELAY_FEE_REQUEST_CHANNEL } from '../../bitcoin/relay-fee-request';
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
  /** The `LISTEN` connection that wakes the broadcaster, the address job, and relayFee; `pg` by default. */
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
  broadcast?: BroadcastSettings;
  /** The clock and the timers of the two safety nets (`swapSafetyNet`), for tests. */
  safetyNet?: SwapSafetyNetOptions;
};

/** The log line of the requests for an address whose notification did not arrive, with their number. */
export const ADDRESS_WAKE_MISSED = 'request for a Bitcoin address found by the address job without its notification';

/** The log line of the questions for the node's lowest fee rate whose notification did not arrive, with their number. */
export const RELAY_FEE_WAKE_MISSED = 'question for the lowest fee rate of the node found without its notification';

export type BitcoinJobKind = 'tip' | 'fees' | 'addresses' | 'broadcast' | 'relayFee';

/** The job names of a blockchain: `bitcoin.<blockchain>.tip`, `.fees`, `.addresses`, `.broadcast`, `.relayFee`. */
export function bitcoinJobName(blockchain: string, kind: BitcoinJobKind): string {
  return `bitcoin.${blockchain}.${kind}`;
}

/**
 * The Bitcoin part of the sync service: per configured blockchain three Electrum connections to its one server (its
 * only chain source), for the tip, fees, and broadcasts, for the confirmed addresses, and for the addresses on
 * probation, the jobs tip (with reorgs and the index lag), fees, addresses, broadcast (the outbox of wallet-api), and
 * relayFee (the lowest fee rate the node relays, for wallet-api), and the index and subscription checks of `/health`. One
 * database listener wakes the broadcaster of a blockchain when wallet-api queued a transaction, its address job when an
 * account asked for an address that has to be read, and relayFee when a payment is judged. No blockchain configured: no
 * jobs.
 */
export function bitcoinModule(
  deps: BitcoinModuleDependencies = { connector: socketConnector, electrumOptions: DEFAULT_ELECTRUM_OPTIONS },
): SyncModuleFactory {
  return async ({ env, config, db, metrics, log, trigger, balanceReloads }) => {
    const bitcoin = readBitcoinSyncConfig(env, config.environment);
    await assertOwnChainEndpoints(config.environment, bitcoin, deps.resolve);
    const connections: ElectrumConnection[] = [];
    const syncs: BitcoinChainSync[] = [];
    const jobs: SyncJob[] = [];
    const nets: SwapSafetyNet[] = [];
    const listener = new DatabaseListener(
      config.databaseUrl,
      log,
      metrics,
      deps.listenOptions ?? DEFAULT_LISTEN_OPTIONS,
      deps.listenClient ?? pgListenClient,
    );
    for (const chain of bitcoin.chains) {
      const blockchain = chain.network.blockchain;
      // Three connections: a request that times out closes its connection, and electrs answers in order. The address
      // work has its own, so a timed-out address read never closes the connection of the tip, the fees, and the
      // broadcasts; the addresses on probation (never synced, or failed) are read on a third one, so a timed-out read
      // on probation never closes the connection of the confirmed addresses. The connections do not isolate the
      // server's work: electrs 0.12 serves all of them one request after the other, so a slow address lookup still
      // delays the tip, the fees, and a broadcast, and can make them time out. Isolating that needs a separate Electrum
      // server for the addresses on probation. Only the subscription that confirms an address after its read goes to
      // the address connection; if the server does not answer it in time, that connection closes like after any
      // timeout and subscribes the confirmed addresses again when it reconnects.
      const ref: Partial<Record<ElectrumRole, ElectrumConnection>> = {};
      const electrumOf = () => ref.chain as ElectrumConnection;
      const store = new BitcoinStore(db, blockchain);
      const sync = new BitcoinChainSync(
        chain,
        { gapLimit: bitcoin.gapLimit, reorgDepth: bitcoin.reorgDepth, maxIndexLag: bitcoin.maxIndexLag },
        store,
        electrumOf,
        metrics,
        log,
        (kind) => trigger(bitcoinJobName(blockchain, kind)),
        () => ref.addresses as ElectrumConnection,
        () => ref.probe as ElectrumConnection,
        balanceReloads?.source(`bitcoin.${blockchain}`, () => trigger(bitcoinJobName(blockchain, 'addresses'))),
      );
      for (const role of ['chain', 'addresses', 'probe'] as const) {
        const connection = new ElectrumConnection(
          blockchain,
          chain.electrum,
          // Its genesis hash and, where it has one, its checkpoint (`ChainIdentity`).
          chain,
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
      // An account asked for an address that has to be read: the address job runs now, not at its next interval. The
      // payload also names the mark that request left (`NOTIFY_ADDRESS_REQUEST`). Every run takes the marks, so one whose
      // notification never arrived is logged as a defect of this event path; without a payload the listener has just
      // connected, and the run it starts catches up with what was sent meanwhile (`swapSafetyNet`).
      const addressJob = bitcoinJobName(blockchain, 'addresses');
      const net = swapSafetyNet(log, { ...deps.safetyNet, missedLine: ADDRESS_WAKE_MISSED });
      nets.push(net);
      listener.on(ADDRESS_REQUEST_CHANNEL, (payload) => {
        if (payload === undefined) {
          net.connected();
        } else if (payload.startsWith(`${blockchain}:`)) {
          net.notified(payload);
        } else {
          return;
        }
        trigger(addressJob);
      });
      // wallet-api judges the fee of a prepared payment and asks for the lowest rate the node relays: it is read now, for
      // that question. Like the addresses, every run takes the questions, and the interval is only the safety net that
      // logs one whose notification never arrived; a run without a question asks the node nothing.
      const relayFeeJob = bitcoinJobName(blockchain, 'relayFee');
      const relayFeeNet = swapSafetyNet(log, { ...deps.safetyNet, missedLine: RELAY_FEE_WAKE_MISSED });
      nets.push(relayFeeNet);
      listener.on(RELAY_FEE_REQUEST_CHANNEL, (payload) => {
        if (payload === undefined) {
          relayFeeNet.connected();
        } else if (payload.startsWith(`${blockchain}:`)) {
          relayFeeNet.notified(payload);
        } else {
          return;
        }
        trigger(relayFeeJob);
      });
      jobs.push(
        { name: bitcoinJobName(blockchain, 'tip'), intervalMs: bitcoin.tipIntervalMs, run: () => sync.syncTip() },
        { name: bitcoinJobName(blockchain, 'fees'), intervalMs: bitcoin.feeIntervalMs, run: () => sync.syncFees() },
        net.guard({
          name: addressJob,
          intervalMs: bitcoin.addressIntervalMs,
          run: async () => {
            net.taken(await store.takeAddressWakes(), 0);
            return sync.syncAddresses();
          },
          advancedAt: () => sync.subscriptionsAdvancedAt,
        }),
        { name: broadcastJob, intervalMs: bitcoin.broadcastIntervalMs, run: () => broadcaster.run() },
        relayFeeNet.guard({
          name: relayFeeJob,
          intervalMs: bitcoin.feeIntervalMs,
          run: async () => {
            const questions = await store.takeRelayFeeRequests();
            relayFeeNet.taken(questions, 0);
            return sync.answerRelayFee(questions);
          },
        }),
      );
    }
    return {
      jobs,
      checks: () => syncs.flatMap((sync) => [sync.indexHealth(), sync.subscriptionHealth()]),
      start: async () => {
        connections.forEach((connection) => connection.start());
        listener.start();
      },
      stop: async () => {
        nets.forEach((net) => net.stop());
        await listener.stop();
        await Promise.all(connections.map((connection) => connection.stop()));
      },
    };
  };
}
