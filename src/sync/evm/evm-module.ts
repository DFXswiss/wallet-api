import { EvmNetwork, evmChainId } from '../../evm/evm-networks';
import { DEURO_FRANKENCOIN_RELOAD_CHANNEL } from '../../migrations/1799555000000-DeuroFrankencoinReload';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory } from '../database-listener';
import type { SyncJob } from '../job-runner';
import { CONTRACT_PRICE_JOB, CONTRACT_STATE_EVENT } from '../prices/contract-prices';
import type { FetchLike } from '../prices/http-json';
import type { SyncContext, SyncModuleFactory } from '../sync-app';
import { ALCHEMY_URLS, AlchemyProvider } from './alchemy-provider';
import { ComputeBudget, ComputeUse } from './compute-budget';
import { DeuroFrankencoinStore } from './deuro-frankencoin-store';
import { DeuroFrankencoinJob } from './deuro-frankencoin.job';
import { EvmChainGuard, EvmWrongChain } from './evm-chain-guard';
import { EvmAccess, readEvmSyncConfig } from './evm-config';
import { EvmHeadJob } from './evm-head.job';
import type { EvmProvider } from './evm-provider';
import { EvmRpcClient } from './evm-rpc-client';
import { EvmStore } from './evm-store';

/** The provider of one network for one use: its requests take that use's share of the budget. */
export function createEvmProvider(
  network: EvmNetwork,
  access: Exclude<EvmAccess, { kind: 'missing' }>,
  use: ComputeUse,
  budget: ComputeBudget,
  options: { fetchImpl?: FetchLike; onUnits?: (units: number) => void } = {},
): EvmProvider {
  const endpoint =
    access.kind === 'alchemy'
      ? { url: ALCHEMY_URLS[network.id], key: access.key }
      : { url: `${access.origin}/${network.id}` };
  return new AlchemyProvider(network, new EvmRpcClient({ network: network.id, use, budget, ...endpoint, ...options }));
}

/**
 * The EVM part of the sync service (docs/evm-foundation.md). While the wallet family `evm` is off it has no jobs and no
 * checks, reads no variable, creates no client and logs nothing.
 */
export function evmModule(
  options: { fetchImpl?: FetchLike; listenClient?: ListenClientFactory } = {},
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
      return { jobs: [], checks: () => [{ name: 'evm', status: 'unhealthy', reason }] };
    }
    const budget = new ComputeBudget();
    const store = new EvmStore(context.db);
    const parts = networks.map((network) => {
      const chainId = evmChainId(network, context.config.environment);
      const onUnits = (units: number) =>
        context.metrics.inc(
          'wallet_sync_evm_compute_units_total',
          'Compute units of the requests to the EVM provider.',
          { network: network.id },
          units,
        );
      const provider = createEvmProvider(network, access, 'head', budget, { ...options, onUnits });
      const guard = new EvmChainGuard(network.id, chainId, provider);
      const confirmChain = () =>
        guard.confirm().catch((error) => {
          if (error instanceof EvmWrongChain) {
            context.fatal?.(error);
          }
          throw error;
        });
      const { metrics, log, trigger } = context;
      const jobs: SyncJob[] = [];
      let onHead: (() => void) | undefined;
      let reloads: DatabaseListener | undefined;
      if (config.deuroFrankencoin && network.id === 'Ethereum') {
        const contractStore = new DeuroFrankencoinStore(context.db);
        // The price of FPS is derived from the stored state (docs/asset-prices.md, "Contract").
        const onStored = (time: Date) =>
          trigger(CONTRACT_PRICE_JOB, { name: CONTRACT_STATE_EVENT, at: time.getTime() });
        const contractState = new DeuroFrankencoinJob({
          provider,
          store: contractStore,
          confirmChain,
          onStored,
          log,
        });
        const startIf = (isNeeded: boolean) => {
          if (isNeeded) {
            trigger(contractState.name);
          }
        };
        onHead = () => startIf(contractState.headStored());
        jobs.push(contractState);
        const listener = new DatabaseListener(
          context.config.databaseUrl,
          log,
          metrics,
          DEFAULT_LISTEN_OPTIONS,
          options.listenClient,
        );
        listener.on(DEURO_FRANKENCOIN_RELOAD_CHANNEL, (key) => startIf(contractState.reloadRequested(key)));
        reloads = listener;
      }
      const head = new EvmHeadJob({ network, chainId, provider, store, confirmChain, onHead, metrics, log });
      return { guard, reloads, jobs: [head, ...jobs] };
    });
    return {
      jobs: parts.flatMap(({ jobs }) => jobs),
      // The start check: a wrong chain id refuses the start. A provider that does not answer stops nothing; the head job
      // asks it again.
      start: async () => {
        await Promise.all(
          parts.map(({ guard }) =>
            guard.confirm().catch((error) => {
              if (error instanceof EvmWrongChain) {
                throw error;
              }
              context.log.warn('evm chain id not confirmed', { error });
            }),
          ),
        );
        parts.forEach(({ reloads }) => reloads?.start());
      },
      stop: async () => {
        await Promise.all(parts.map(({ reloads }) => reloads?.stop()));
      },
      checks: () => parts.map(({ guard }) => guard.check()),
    };
  };
}
