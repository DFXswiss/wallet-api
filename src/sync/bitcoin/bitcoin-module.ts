import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import type { JobResult, SyncJob } from '../job-runner';
import type { SyncModuleFactory } from '../sync-app';
import {
  ADDRESS_REQUESTED_CHANNEL,
  KEY_RELEASES_CHANNEL,
  WALLET_GAPS_CHANNEL,
  WALLET_KEYS_CHANNEL,
} from '../../migrations/1799470000000-DeviceAccounts';
import { Work, WokenJob } from '../woken-job';
import { WALLET_WORK_INTERVAL_MS, presentKeyWork, syncAddressKeys } from './address-keys';
import { presentKeySetWork, syncKeySets } from './key-sets';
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
import { presentReleaseWork, releaseBoundKeys } from './key-releases';
import { OUTGOING_CHANNEL, OutgoingStore } from './outgoing-store';
import { extendWalletGaps, presentGapWork } from './wallet-gaps';

export type BitcoinModuleDependencies = {
  connector: Connector;
  resolve?: Resolve;
  electrumOptions: ElectrumConnectionOptions;
  /** The `LISTEN` connection that wakes the broadcaster; `pg` by default. */
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
  broadcast?: BroadcastSettings;
};

export type BitcoinJobKind = 'tip' | 'fees' | 'addresses' | 'broadcast' | 'keys' | 'gaps' | 'releases';

/**
 * The job names of a blockchain: `bitcoin.<blockchain>.tip`, `.fees`, `.addresses`, `.broadcast`, `.keys`, `.gaps`,
 * `.releases`.
 */
export function bitcoinJobName(blockchain: string, kind: BitcoinJobKind): string {
  return `bitcoin.${blockchain}.${kind}`;
}

/**
 * The Bitcoin part of the sync service: per configured blockchain three Electrum connections to its one server (its
 * only chain source), for the tip, fees, and broadcasts, for the confirmed addresses, and for the addresses on
 * probation, the jobs tip (with reorgs and the index lag), fees, addresses, broadcast (the outbox of wallet-api), and
 * from the database alone keys (missing public keys and states of wallet addresses, and the key sets), gaps (the scan
 * of `xpub` wallets goes on behind a used address) and releases (the payments of others from a key a proof bound, or whose bound wallet was
 * removed, end), and the index and subscription checks of `/health`. One database listener wakes the jobs of a blockchain
 * with the commit that leaves them work: the broadcaster when wallet-api queued a transaction, the address job when an
 * account asked for an address, keys and gaps by their marks, releases by a proof or a removal. The job gaps is also woken
 * when a request leaves the cap of an account whose wallet the cap had stopped, a time it knows before. A run of these five that fails or
 * leaves work is repeated from there on with a growing, bounded pause (`NextRun`), and an address or a transaction that
 * waits for a time of its own starts its job then, so none of their intervals is the way of an event. No blockchain
 * configured: no jobs.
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
    /** End the runs that are planned or repeated by themselves. */
    const stops: (() => void)[] = [];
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
      const outgoing = new OutgoingStore(db, blockchain);
      const broadcaster = new BitcoinBroadcaster(
        blockchain,
        outgoing,
        electrumOf,
        metrics,
        log,
        () => trigger(broadcastJob),
        deps.broadcast ?? DEFAULT_BROADCAST_SETTINGS,
      );
      /** A job the channel wakes; its interval is the safety net. `present` answers the ids of all its work. */
      const woken = (
        kind: BitcoinJobKind,
        channel: string,
        present: () => Promise<readonly string[]>,
        run: (work: Work, job: WokenJob) => Promise<unknown>,
      ): (() => Promise<void>) => {
        const name = bitcoinJobName(blockchain, kind);
        const job: WokenJob = new WokenJob(name, log, (work) => run(work, job), {
          present,
          trigger: () => trigger(name),
          arrived: () => listener.caughtUp(),
        });
        stops.push(() => job.stop());
        // The payload names the blockchain and the work; none comes after a connect of the listener.
        const own = `${blockchain}:`;
        listener.on(channel, (payload) => {
          if (payload === undefined) {
            job.connected();
          } else if (payload.startsWith(own)) {
            job.wake(payload.slice(own.length));
          } else if (payload === blockchain) {
            // Names no row (`btc_outgoing` of wallet-api): it wakes the job and announces nothing.
            trigger(name);
          }
        });
        return () => job.run();
      };
      let broadcastResult: JobResult;
      const runBroadcast = woken(
        'broadcast',
        OUTGOING_CHANNEL,
        () => outgoing.firstAttempts(),
        async (work, job) => {
          // Named by the statements that changed the rows: a read before them misses a payment queued in between.
          const first: string[] = [];
          try {
            broadcastResult = await broadcaster.run((id) => first.push(id));
          } finally {
            // Judged after the sending: no payment waits for the notifications that may still be on their way.
            await work.read(
              async () => first,
              (id) => [id],
            );
            work.done(first);
            // Those that still wait: of a run that failed or was full, or queued while it ended.
            await work.read(
              () => outgoing.firstAttempts(),
              (id) => [id],
            );
          }
          work.readAll();
          // A transaction the node did not take yet is sent again at its own time, whatever the interval, and one that came
          // due while this run ended at once.
          job.wakeDue(await outgoing.nextAttempt());
        },
      );
      const broadcast = async (): Promise<JobResult> => {
        await runBroadcast();
        return broadcastResult;
      };
      const syncKeys = async (work: Work): Promise<void> => {
        try {
          await syncKeySets(db, chain.network, work);
        } catch (error) {
          // What one part refuses fails the run, never the other part. The run has not read all its work then.
          await syncAddressKeys(db, chain.network, { ...work, readAll: () => undefined });
          throw error;
        }
        await syncAddressKeys(db, chain.network, work);
      };
      const requested = async () => (await store.requestWork()).map(({ id }) => id);
      const syncAddresses = async (work: Work, job: WokenJob): Promise<void> => {
        const requests = await work.read(
          () => store.requestWork(),
          ({ id }) => [id],
        );
        work.readAll();
        await sync.syncAddresses(requests[0]?.at ?? null);
        // Last: a run that fails finds the same work again.
        const ids = requests.map(({ id }) => id);
        await store.requestWorkDone(ids);
        work.done(ids);
        if (sync.unfinished) {
          work.unfinished();
        }
        // An address the server refused is read again when its pause ends; at once when that was while this run ended.
        job.wakeDue(await store.nextRetry());
      };
      jobs.push(
        { name: bitcoinJobName(blockchain, 'tip'), intervalMs: bitcoin.tipIntervalMs, run: () => sync.syncTip() },
        { name: bitcoinJobName(blockchain, 'fees'), intervalMs: bitcoin.feeIntervalMs, run: () => sync.syncFees() },
        {
          name: bitcoinJobName(blockchain, 'addresses'),
          intervalMs: bitcoin.addressIntervalMs,
          run: woken('addresses', ADDRESS_REQUESTED_CHANNEL, requested, syncAddresses),
          advancedAt: () => sync.subscriptionsAdvancedAt,
        },
        { name: broadcastJob, intervalMs: bitcoin.broadcastIntervalMs, run: broadcast },
        {
          name: bitcoinJobName(blockchain, 'keys'),
          intervalMs: WALLET_WORK_INTERVAL_MS,
          run: woken(
            'keys',
            WALLET_KEYS_CHANNEL,
            async () => [...(await presentKeySetWork(db, blockchain)), ...(await presentKeyWork(db, blockchain))],
            syncKeys,
          ),
        },
        {
          name: bitcoinJobName(blockchain, 'gaps'),
          intervalMs: WALLET_WORK_INTERVAL_MS,
          run: woken(
            'gaps',
            WALLET_GAPS_CHANNEL,
            () => presentGapWork(db, blockchain),
            (work, job) => extendWalletGaps(db, blockchain, undefined, (ms) => job.wakeIn(ms), work),
          ),
        },
        {
          name: bitcoinJobName(blockchain, 'releases'),
          intervalMs: WALLET_WORK_INTERVAL_MS,
          run: woken(
            'releases',
            KEY_RELEASES_CHANNEL,
            () => presentReleaseWork(db, blockchain),
            (work) => releaseBoundKeys(db, blockchain, undefined, work),
          ),
        },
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
        stops.forEach((stop) => stop());
        await listener.stop();
        await Promise.all(connections.map((connection) => connection.stop()));
      },
    };
  };
}
