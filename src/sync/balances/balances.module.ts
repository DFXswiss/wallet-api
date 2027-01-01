import { BALANCE_RELOAD_CHANNEL } from '../../migrations/1799561600000-BalanceReload';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, ListenClientFactory, pgListenClient } from '../database-listener';
import type { SyncModuleFactory } from '../sync-app';

/**
 * The reload of the balances (docs/sync-service.md, "Reload of the balances"): the job that takes the requests of
 * wallet-api up and ends them, woken by `NOTIFY balance_reload`. The sources are those the other modules registered.
 */
export function balancesModule(options: { listenClient?: ListenClientFactory } = {}): SyncModuleFactory {
  return ({ config, log, metrics, balanceReloads }) => {
    if (balanceReloads === undefined) {
      return { jobs: [] };
    }
    const listener = new DatabaseListener(
      config.databaseUrl,
      log,
      metrics,
      DEFAULT_LISTEN_OPTIONS,
      options.listenClient ?? pgListenClient,
    );
    listener.on(BALANCE_RELOAD_CHANNEL, (key) => balanceReloads.requested(key));
    listener.onListening = (time) => balanceReloads.listening(time);
    return {
      jobs: [balanceReloads],
      start: async () => listener.start(),
      stop: () => listener.stop(),
    };
  };
}
