import { ADDRESS_ASKED, EVM_ADDRESS_CHANNEL } from '../../evm/evm-channels';
import type { Hex } from '../../evm/evm-hex';
import { EvmNetwork, evmChainId } from '../../evm/evm-networks';
import { DEURO_FRANKENCOIN_RELOAD_CHANNEL } from '../../migrations/1799555000000-DeuroFrankencoinReload';
import { RELOAD_NAMED_CHANNEL } from '../../migrations/1799577000000-DeuroFrankencoinReloadId';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory } from '../database-listener';
import type { SyncJob } from '../job-runner';
import { CONTRACT_PRICE_JOB, contractStateEvent } from '../prices/contract-prices';
import type { FetchLike } from '../prices/http-json';
import type { SyncContext, SyncModuleFactory } from '../sync-app';
import { AccountReadUse, AccountReadsCap } from './account-reads-cap';
import { ALCHEMY_URLS, AlchemyProvider } from './alchemy-provider';
import { ComputeBudget, ComputeUse } from './compute-budget';
import { DeuroFrankencoinAccountsStore } from './deuro-frankencoin-accounts-store';
import {
  DeuroFrankencoinAccountsJob,
  DeuroFrankencoinClosedAccountsJob,
  DeuroFrankencoinReloadsJob,
} from './deuro-frankencoin-accounts.job';
import { DeuroFrankencoinStore } from './deuro-frankencoin-store';
import { DeuroFrankencoinJob } from './deuro-frankencoin.job';
import { EvmAccountStore } from './evm-account-store';
import { EvmAddressesJob, wakeIn } from './evm-addresses.job';
import { EvmBlocks } from './evm-blocks';
import { EvmChainGuard, EvmWrongChain } from './evm-chain-guard';
import { EvmChangesJob } from './evm-changes.job';
import { EvmAccess, readEvmSyncConfig } from './evm-config';
import { EvmHeadSubscription } from './evm-head-subscription';
import { EvmHeadJob } from './evm-head.job';
import { EvmHistoryJob } from './evm-history.job';
import { EvmIndexJob } from './evm-index.job';
import type { EvmProvider } from './evm-provider';
import { EvmRpcClient, EvmRpcOptions } from './evm-rpc-client';
import type { EvmSocketFactory } from './evm-socket';
import { EvmStore } from './evm-store';

/** The provider of one network for one use: its requests take that use's share of the budget. */
export function createEvmProvider(
  network: EvmNetwork,
  access: Exclude<EvmAccess, { kind: 'missing' }>,
  use: ComputeUse,
  budget: ComputeBudget,
  options: Pick<EvmRpcOptions, 'fetchImpl' | 'openSocket' | 'onUnits' | 'charge'> = {},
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
      const providerFor = (use: ComputeUse, charge?: () => void) =>
        createEvmProvider(network, access, use, budget, {
          fetchImpl: options.fetchImpl,
          openSocket: options.openSocket,
          onUnits,
          charge,
        });
      const provider = providerFor('head');
      const guard = new EvmChainGuard(network.id, chainId, provider);
      const { metrics, log, trigger } = context;
      const heads = new EvmHeadSubscription({
        network: network.id,
        provider,
        wake: () => trigger(head.name),
        metrics,
        log,
      });
      /** The subscription begins with the confirmation, like everything else that is asked of the network. */
      const confirm = async () => {
        await guard.confirm();
        heads.start();
      };
      const confirmChain = () =>
        confirm().catch((error) => {
          if (error instanceof EvmWrongChain) {
            context.fatal?.(error);
          }
          throw error;
        });
      const blocks = new EvmBlocks(providerFor('accounts'));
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
      });
      const index: EvmIndexJob = new EvmIndexJob({
        ...accounts('index'),
        onOpened: () => trigger(index.name),
        onHistory: () => trigger(history.name),
      });
      const addresses: EvmAddressesJob = new EvmAddressesJob({
        ...accounts('accounts'),
        index,
        onHistory: () => trigger(history.name),
        // Not an interval: one wake-up at the moment the look at the index of an address is due.
        onHeld: wakeIn(readAddresses),
        balanceReloads: context.balanceReloads?.source(`evm.${network.id}`, readAddresses),
      });
      const changes = new EvmChangesJob({ ...accounts('accounts'), onChanged: () => trigger(addresses.name) });
      const hasFrankencoin = config.deuroFrankencoin && network.id === 'Ethereum';
      // One cap for every request of the three jobs of the state per address, each in the share of its use. It bounds the
      // closed wallets too, so they need not wait behind the histories for the rest of the budget.
      const reads = new AccountReadsCap();
      const states = new DeuroFrankencoinAccountsStore(context.db);
      const statesFor = (use: AccountReadUse) => {
        const charge = () => reads.take(use);
        return {
          ...accounts('accounts'),
          provider: providerFor('accounts', charge),
          headProvider: providerFor('head', charge),
          states,
        };
      };
      const openStates = hasFrankencoin ? new DeuroFrankencoinAccountsJob(statesFor('open')) : null;
      const closedStates: DeuroFrankencoinClosedAccountsJob | null = hasFrankencoin
        ? new DeuroFrankencoinClosedAccountsJob({ ...statesFor('closed'), onMore: () => trigger(closedStates.name) })
        : null;
      const reloadStates: DeuroFrankencoinReloadsJob | null = hasFrankencoin
        ? new DeuroFrankencoinReloadsJob({
            ...statesFor('reload'),
            endReloads: (keys) => contractState.endReloads(keys, (over) => states.completeReloads(over)),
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
            onCompared: (keys) => {
              reloadStates.compared(keys);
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
        // Looks the budget or a node stopped go on with it.
        if (index.isOpen()) {
          trigger(index.name);
        }
        // A run that waits for its turn takes the head along.
        if (contractState?.headStored(height)) {
          trigger(contractState.name);
        }
        readAccountStates();
      };
      const head: EvmHeadJob = new EvmHeadJob({
        network,
        chainId,
        provider,
        store,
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
      const frankencoin = [contractState, openStates, closedStates, reloadStates].filter((job) => job !== null);
      const jobs: SyncJob[] = [head, changes, addresses, index, history, ...frankencoin];
      return { guard, confirm, heads, contractState, jobs };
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
      stop: () => {
        parts.forEach(({ heads, contractState }) => {
          heads.stop();
          contractState?.stop();
        });
        return listener.stop();
      },
      checks: () => parts.map(({ guard }) => guard.check()),
    };
  };
}
