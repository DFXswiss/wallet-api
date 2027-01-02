import { ADDRESS_ASKED, EVM_ADDRESS_CHANNEL } from '../../evm/evm-channels';
import type { Hex } from '../../evm/evm-hex';
import { EvmNetwork, evmChainId } from '../../evm/evm-networks';
import { EVM_OUTGOING_CHANNEL, EVM_PREPARE_CHANNEL } from '../../evm/evm-payment';
import { DEURO_FRANKENCOIN_RELOAD_CHANNEL } from '../../migrations/1799555000000-DeuroFrankencoinReload';
import { RELOAD_NAMED_CHANNEL } from '../../migrations/1799577000000-DeuroFrankencoinReloadId';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory } from '../database-listener';
import type { SyncJob } from '../job-runner';
import { CONTRACT_PRICE_JOB, contractStateEvent } from '../prices/contract-prices';
import type { FetchLike } from '../prices/http-json';
import type { SyncContext, SyncModuleFactory } from '../sync-app';
import { AccountReadUse, AccountReadsCap } from './account-reads-cap';
import { ALCHEMY_URLS, AlchemyProvider } from './alchemy-provider';
import { ComputeBudget, ComputeUse, NoncesCap, ProofsCap, SendsCap } from './compute-budget';
import { DeuroFrankencoinAccountsStore } from './deuro-frankencoin-accounts-store';
import {
  DeuroFrankencoinAccountsJob,
  DeuroFrankencoinChangedAccountsJob,
  DeuroFrankencoinClosedAccountsJob,
  DeuroFrankencoinReloadsJob,
} from './deuro-frankencoin-accounts.job';
import { DeuroFrankencoinStore } from './deuro-frankencoin-store';
import { DeuroFrankencoinJob } from './deuro-frankencoin.job';
import { EvmAccountStore } from './evm-account-store';
import { EvmAddressesJob, wakeIn } from './evm-addresses.job';
import { EvmParents } from './evm-ancestry';
import { EvmBlocks } from './evm-blocks';
import { EvmBroadcastJob } from './evm-broadcast.job';
import { EvmChainGuard, EvmWrongChain } from './evm-chain-guard';
import { EvmChangesJob } from './evm-changes.job';
import { EvmAccess, readEvmSyncConfig } from './evm-config';
import { EvmEstimatesJob } from './evm-estimates.job';
import { EvmFollowJob } from './evm-follow.job';
import { EvmHeadSubscription } from './evm-head-subscription';
import { EvmHeadJob } from './evm-head.job';
import { EvmHistoryJob } from './evm-history.job';
import { EvmHops } from './evm-hops';
import { EvmIndexJob } from './evm-index.job';
import { EvmPaymentSyncStore } from './evm-payment-store';
import type { EvmProvider } from './evm-provider';
import { EvmRpcClient, EvmRpcOptions, WHOLE_BLOCK_BYTES } from './evm-rpc-client';
import type { EvmSocketFactory } from './evm-socket';
import { EvmStore } from './evm-store';
import { EvmWake } from './evm-wake';

/** The provider of one network for one use: its requests take that use's share of the budget. */
export function createEvmProvider(
  network: EvmNetwork,
  access: Exclude<EvmAccess, { kind: 'missing' }>,
  use: ComputeUse,
  budget: ComputeBudget,
  options: Pick<EvmRpcOptions, 'fetchImpl' | 'openSocket' | 'onUnits' | 'charge' | 'maxAnswerBytes'> = {},
): EvmProvider {
  const endpoint =
    access.kind === 'alchemy'
      ? { url: ALCHEMY_URLS[network.id], key: access.key }
      : { url: `${access.origin}/${network.id}` };
  return new AlchemyProvider(network, new EvmRpcClient({ network: network.id, use, budget, ...endpoint, ...options }));
}

/**
 * The EVM part of the sync service (docs/evm-foundation.md). While the wallet family `evm` is off it has no jobs and no
 * checks, reads no variable, creates no client, opens no connection and logs nothing.
 */
export function evmModule(
  options: { fetchImpl?: FetchLike; openSocket?: EvmSocketFactory; listenClient?: ListenClientFactory } = {},
): SyncModuleFactory {
  return (context: SyncContext) => {
    const config = readEvmSyncConfig(context.env, context.config);
    if (!config.enabled) {
      return { jobs: [] };
    }
    const { access, networks } = config;
    if (access.kind === 'missing') {
      const reason = `${access.variable} is required while the wallet family evm is on`;
      context.log.warn('evm sync does not run', { reason });
      // The family is on and cannot be read: no reload of the balances is done until it can.
      context.balanceReloads?.source('evm', () => undefined);
      return { jobs: [], checks: () => [{ name: 'evm', status: 'unhealthy', reason }] };
    }
    const budget = new ComputeBudget();
    const store = new EvmStore(context.db);
    const accountStore = new EvmAccountStore(context.db);
    const paymentStore = new EvmPaymentSyncStore(context.db);
    // One connection for all requests of wallet-api, whatever they ask for.
    const listener = new DatabaseListener(
      context.config.databaseUrl,
      context.log,
      context.metrics,
      DEFAULT_LISTEN_OPTIONS,
      options.listenClient,
    );
    const parts = networks.map((network) => {
      const chainId = evmChainId(network, context.config.environment);
      const onUnits = (units: number) =>
        context.metrics.inc(
          'wallet_sync_evm_compute_units_total',
          'Compute units of the requests to the EVM provider.',
          { network: network.id },
          units,
        );
      const providerFor = (use: ComputeUse, charge?: (units: number) => void) =>
        createEvmProvider(network, access, use, budget, {
          fetchImpl: options.fetchImpl,
          openSocket: options.openSocket,
          onUnits,
          charge,
          // Only these two read a whole block, whatever its size: a proof has to see every transaction of it.
          ...(use === 'follow' || use === 'proof' ? { maxAnswerBytes: WHOLE_BLOCK_BYTES } : {}),
        });
      const provider = providerFor('head');
      const guard = new EvmChainGuard(network.id, chainId, provider);
      const { metrics, log, trigger } = context;
      // What one job learns of the chain of blocks holds for all of them.
      const parents = new EvmParents();
      const proofs = new ProofsCap(network.id);
      const proofProvider = providerFor('proof', () => proofs.take());
      const hops = new EvmHops(network, proofProvider);
      const heads = new EvmHeadSubscription({
        network: network.id,
        provider,
        parents,
        wake: () => trigger(head.name),
        metrics,
        log,
      });
      /** The subscription begins with the confirmation, like everything else that is asked of the network. */
      const confirm = async () => {
        const isFirst = !guard.isConfirmed;
        await guard.confirm();
        heads.start();
        if (isFirst) {
          // Payments that came before it wait for this.
          trigger(estimates.name);
          trigger(broadcast.name);
          trigger(follow.name);
        }
      };
      const confirmChain = () =>
        confirm().catch((error) => {
          if (error instanceof EvmWrongChain) {
            context.fatal?.(error);
          }
          throw error;
        });
      const blocks = new EvmBlocks(providerFor('accounts'), parents);
      const accounts = (use: ComputeUse) => ({
        network,
        store: accountStore,
        provider: providerFor(use),
        headProvider: provider,
        blocks,
        isConfirmed: () => guard.isConfirmed,
        metrics,
        log,
      });
      // Each step wakes the next one; the intervals of the jobs only cover a wake-up that was lost.
      const readAddresses = () => trigger(addresses.name);
      const history: EvmHistoryJob = new EvmHistoryJob({
        ...accounts('history'),
        gapProvider: providerFor('accounts'),
        onRead: readAddresses,
        onStored: () => trigger(follow.name),
      });
      const index: EvmIndexJob = new EvmIndexJob({
        ...accounts('index'),
        onOpened: () => trigger(index.name),
        onHistory: () => trigger(history.name),
        onStored: () => trigger(follow.name),
      });
      const addresses: EvmAddressesJob = new EvmAddressesJob({
        ...accounts('accounts'),
        index,
        onHistory: () => trigger(history.name),
        // Not an interval: one wake-up at the moment the look at the index of an address is due.
        onHeld: wakeIn(readAddresses),
        onStored: () => trigger(follow.name),
        balanceReloads: context.balanceReloads?.source(`evm.${network.id}`, readAddresses),
      });
      const paymentsFor = (wake: EvmWake, use: ComputeUse, charge?: () => void) => ({
        network,
        chainId,
        store: paymentStore,
        provider: providerFor(use, charge),
        parents,
        isConfirmed: () => guard.isConfirmed,
        wake,
        metrics,
        log,
      });
      const estimatesWake = new EvmWake(() => trigger(estimates.name));
      const broadcastWake = new EvmWake(() => trigger(broadcast.name));
      const followWake = new EvmWake(() => trigger(follow.name));
      const estimates: EvmEstimatesJob = new EvmEstimatesJob(paymentsFor(estimatesWake, 'payment'));
      // Sending and following never wait for each other: two jobs, each with its own wake-up, requests and budget.
      const sends = new SendsCap(network.id);
      const broadcast: EvmBroadcastJob = new EvmBroadcastJob({
        ...paymentsFor(broadcastWake, 'payment', () => sends.take()),
        onSent: () => trigger(follow.name),
      });
      const nonces = new NoncesCap(network.id);
      const follow: EvmFollowJob = new EvmFollowJob({
        ...paymentsFor(followWake, 'follow'),
        proofProvider,
        hops,
        nonceProvider: providerFor('follow', () => nonces.take()),
        heads: accountStore,
        onLost: () => trigger(broadcast.name),
      });
      const changes = new EvmChangesJob({ ...accounts('accounts'), onChanged: () => trigger(addresses.name) });
      const hasFrankencoin = config.deuroFrankencoin && network.id === 'Ethereum';
      // One cap for every request of the four jobs of the state per address, each in the share of its use. It bounds the
      // closed wallets too, so they need not wait behind the histories for the rest of the budget.
      const reads = new AccountReadsCap();
      const states = new DeuroFrankencoinAccountsStore(context.db);
      const statesFor = (use: AccountReadUse) => {
        const charge = (units: number) => reads.take(use, units);
        return {
          ...accounts('accounts'),
          provider: providerFor('accounts', charge),
          headProvider: providerFor('head', charge),
          states,
        };
      };
      const openStates = hasFrankencoin ? new DeuroFrankencoinAccountsJob(statesFor('open')) : null;
      const changedStates = hasFrankencoin ? new DeuroFrankencoinChangedAccountsJob(statesFor('changed')) : null;
      const closedStates: DeuroFrankencoinClosedAccountsJob | null = hasFrankencoin
        ? new DeuroFrankencoinClosedAccountsJob({ ...statesFor('closed'), onMore: () => trigger(closedStates.name) })
        : null;
      const reloadStates: DeuroFrankencoinReloadsJob | null = hasFrankencoin
        ? new DeuroFrankencoinReloadsJob({
            ...statesFor('reload'),
            endReloads: (keys, block) => contractState.endReloads(keys, (over) => states.completeReloads(over, block)),
          })
        : null;
      const contractState: DeuroFrankencoinJob | null = hasFrankencoin
        ? new DeuroFrankencoinJob({
            provider,
            store: new DeuroFrankencoinStore(context.db),
            confirmChain,
            // The price of FPS is derived from the stored state (docs/asset-prices.md, "Contract").
            // The event names the state by its block time and its mark: two blocks can have one timestamp.
            onStored: (time, state) => trigger(CONTRACT_PRICE_JOB, contractStateEvent(time, state)),
            log,
            onCompared: (keys, block) => {
              reloadStates.compared(keys, block);
              trigger(reloadStates.name);
            },
          })
        : null;
      const readAccountStates = () => {
        if (openStates !== null) {
          openStates.eventRaised();
          trigger(openStates.name);
          trigger(closedStates.name);
        }
      };
      const onHead = (height: number) => {
        // The due addresses are read once per head, so a new one lets them be read again.
        trigger(addresses.name);
        trigger(changes.name);
        trigger(follow.name);
        // A reorg can have opened a payment that was never sent.
        trigger(broadcast.name);
        // Looks the budget or a node stopped go on with it.
        if (index.isOpen()) {
          trigger(index.name);
        }
        // A run that waits for its turn takes the head along.
        if (contractState?.headStored(height)) {
          trigger(contractState.name);
        }
        if (changedStates !== null) {
          trigger(changedStates.name);
        }
        readAccountStates();
      };
      const head: EvmHeadJob = new EvmHeadJob({
        network,
        chainId,
        provider,
        store,
        parents,
        hops,
        confirmChain,
        heads,
        onHead,
        metrics,
        log,
      });
      // An address that is new is read at once; one the user asked for is compared with the chain, whose newest block is
      // asked for first, and read again where something of it is open. Without a payload, as after a lost connection, it
      // can be either, and any address.
      listener.on(EVM_ADDRESS_CHANNEL, (payload) => {
        if (payload !== ADDRESS_ASKED) {
          addresses.addressAdded((payload || null) as Hex | null);
        }
        if (payload === ADDRESS_ASKED || !payload) {
          heads.asked();
        }
        trigger(addresses.name);
        trigger(changes.name);
        readAccountStates();
      });
      // A prepared and a signed payment of this network. Without a payload, as after a lost connection, there can be any.
      for (const [channel, job] of [
        [EVM_PREPARE_CHANNEL, estimates],
        [EVM_OUTGOING_CHANNEL, broadcast],
      ] as const) {
        listener.on(channel, (payload) => {
          if (!payload) {
            job.listening();
          }
          if (!payload || payload === network.id) {
            trigger(job.name);
          }
        });
      }
      if (contractState !== null) {
        listener.on(RELOAD_NAMED_CHANNEL, (key) => {
          if (contractState.reloadRequested(key)) {
            trigger(contractState.name);
          }
        });
        // All that a database sends in which wallet-api has not run the migration of the channel above yet.
        listener.on(DEURO_FRANKENCOIN_RELOAD_CHANNEL, (time) => {
          if (time !== undefined && contractState.reloadRequestedAt(time)) {
            trigger(contractState.name);
          }
        });
        listener.onListening = (time) => contractState.listening(time);
      }
      const frankencoin = [contractState, openStates, changedStates, closedStates, reloadStates].filter(
        (job) => job !== null,
      );
      const jobs: SyncJob[] = [head, changes, addresses, index, history, estimates, broadcast, follow, ...frankencoin];
      const wakes = [estimatesWake, broadcastWake, followWake];
      const flights = [estimates.flights, broadcast.flights, follow.flights, follow.nonces.flights];
      return { guard, confirm, heads, contractState, wakes, flights, jobs };
    });
    return {
      jobs: parts.flatMap(({ jobs }) => jobs),
      // The start check: a wrong chain id refuses the start. A provider that does not answer stops nothing; the head job
      // asks it again.
      start: async () => {
        await Promise.all(
          parts.map(({ confirm }) =>
            confirm().catch((error) => {
              if (error instanceof EvmWrongChain) {
                throw error;
              }
              context.log.warn('evm chain id not confirmed', { error });
            }),
          ),
        );
        listener.start();
      },
      stop: async () => {
        // The jobs have ended, but what they began for single payments still writes: the database stays open for it.
        const landed = parts.flatMap(({ flights }) => flights.map((open) => open.stop()));
        parts.forEach(({ heads, contractState, wakes }) => {
          heads.stop();
          wakes.forEach((wake) => wake.stop());
          contractState?.stop();
        });
        await Promise.all([...landed, listener.stop()]);
      },
      checks: () => parts.map(({ guard }) => guard.check()),
    };
  };
}
