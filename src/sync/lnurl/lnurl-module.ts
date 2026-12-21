import type { WalletEnvironment } from '../../config/environment';
import { LNURL_LOCAL_ORIGINS_VARIABLE, LnurlHostList } from '../../config/lnurl-hosts';
import { readWalletFamilies } from '../../config/wallet-families';
import { readWalletLookups } from '../../config/wallet-lookups';
import { LnurlLookupRow } from '../../lnurl/lnurl-lookup.store';
import { LNURL_LOOKUP_CHANNEL } from '../../migrations/1799400000000-LnurlLookup';
import { switchesOf } from '../config';
import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import { FetchLike } from '../prices/http-json';
import type { SyncModuleFactory } from '../sync-app';
import { LnurlClient } from './lnurl-client';
import { LnurlGetJson, resolveLnurl } from './lnurl-resolver';
import { LnurlSyncStore } from './lnurl-store';

export const LNURL_JOBS = { lookups: 'lnurl.lookups', purge: 'lnurl.purge' } as const;

export const LNURL_SYNC_LIMITS = {
  /** How often the job looks for pending lookups besides the notifications. */
  intervalMs: 2_000,
  /** Lookups resolved in one run, at the same time. */
  batch: 10,
  /** A lookup pending for longer ends `unreachable`: the time of two requests and some margin. */
  timeoutMs: 60_000,
  /** Lookups are kept this long, then removed. */
  keepMs: 24 * 60 * 60 * 1000,
  purgeIntervalMs: 60 * 60 * 1000,
} as const;

export type LnurlModuleDependencies = {
  /** Whether the lookup runs in the environment: spark on and the lookup `lnurl` on; tests pass their own. */
  enabled?: (environment: WalletEnvironment) => boolean;
  fetch?: FetchLike;
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
  now?: () => number;
};

/** The lookup runs only while both the spark family and the lookup `lnurl` are on (src/config/environments/<env>.ts). */
export function lnurlLookupEnabled(environment: WalletEnvironment): boolean {
  return readWalletFamilies(environment).spark && readWalletLookups(environment).lnurl;
}

/** Resolves one pending lookup with the resolver of docs/spark-scan-to-pay.md, at the listed host only. */
export function resolveLookup(getJson: LnurlGetJson, row: LnurlLookupRow, now: number) {
  return resolveLnurl(getJson, {
    target: {
      kind: row.kind,
      url: new URL(row.target),
      ...(row.address === null ? {} : { address: row.address }),
    },
    ...(row.amountSats === null ? {} : { amountSats: row.amountSats }),
    ...(row.seenAmountSats === null ? {} : { seenAmountSats: row.seenAmountSats }),
    now,
  });
}

/**
 * The LNURL part of the sync service (docs/spark-scan-to-pay.md; docs/sync-migration-plan.md, step 7b): it resolves the
 * lookups the endpoints wrote, from the hosts of the environment's list only (`src/config/lnurl-hosts.ts`, with
 * `LNURL_LOCAL_ORIGINS` on loc), without a login, and writes the result. Off (no jobs, no listener) unless the spark
 * family and the lookup `lnurl` are on.
 */
export function lnurlModule(deps: LnurlModuleDependencies = {}): SyncModuleFactory {
  return ({ env, config, db, metrics, log, trigger }) => {
    // The switches of the switch file (`switchesOf`); the host list below still reads `ENVIRONMENT`.
    if (!(deps.enabled ?? lnurlLookupEnabled)(switchesOf(config))) {
      return { jobs: [] };
    }
    const hosts = LnurlHostList.forEnvironment(config.environment, env[LNURL_LOCAL_ORIGINS_VARIABLE]);
    const client = new LnurlClient(hosts, deps.fetch);
    const getJson: LnurlGetJson = (url) => client.getJson(url);
    const store = new LnurlSyncStore(db);
    const now = deps.now ?? Date.now;
    const listener = new DatabaseListener(
      config.databaseUrl,
      log,
      metrics,
      deps.listenOptions ?? DEFAULT_LISTEN_OPTIONS,
      deps.listenClient ?? pgListenClient,
    );
    listener.on(LNURL_LOOKUP_CHANNEL, () => trigger(LNURL_JOBS.lookups));
    return {
      jobs: [
        {
          name: LNURL_JOBS.lookups,
          intervalMs: LNURL_SYNC_LIMITS.intervalMs,
          run: async () => {
            await store.expire(LNURL_SYNC_LIMITS.timeoutMs);
            const rows = await store.pending(LNURL_SYNC_LIMITS.batch);
            await Promise.all(rows.map(async (row) => store.resolve(row.id, await resolveLookup(getJson, row, now()))));
          },
        },
        {
          name: LNURL_JOBS.purge,
          intervalMs: LNURL_SYNC_LIMITS.purgeIntervalMs,
          run: async () => {
            await store.purge(LNURL_SYNC_LIMITS.keepMs);
          },
        },
      ],
      start: async () => {
        listener.start();
      },
      stop: async () => {
        await listener.stop();
      },
    };
  };
}
