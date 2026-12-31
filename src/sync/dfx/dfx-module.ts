import type { WalletEnvironment } from '../../config/environment';
import { readWalletFamilies } from '../../config/wallet-families';
import { readWalletFeatures } from '../../config/wallet-features';
import { HISTORY_MATCH_CHANNEL } from '../../migrations/1799512000000-DfxSwap';
import { switchesOf } from '../config';
import {
  DEFAULT_LISTEN_OPTIONS,
  DatabaseListener,
  ListenClientFactory,
  ListenOptions,
  pgListenClient,
} from '../database-listener';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncModuleFactory } from '../sync-app';
import type { CredentialBox } from './credential-box';
import { DfxHistoryClient, DfxHttpError } from './dfx-client';
import { readDfxSyncConfig } from './dfx-config';
import { fiatBalancesEnabled } from './dfx-fiat-config';
import { parseDfxHistory } from './dfx-parser';
import { DfxStore, DueLink } from './dfx-store';
import { dfxState, matchHistories } from './history-matcher';
import { HistoryStore, MarkedAccount, SERIALIZATION_FAILURE } from './history-store';
import { RequestBudget } from './request-budget';

export const LINK_JOB = 'dfx.links';
export const MATCH_JOB = 'history.match';
export const LINK_INTERVAL_MS = 10_000;
export const MATCH_INTERVAL_MS = 10_000;
/** Links and accounts per run. */
export const LINK_BATCH = 20;
export const MATCH_BATCH = 50;
/**
 * The next sync of a link: soon while a business transaction created within the last day is open, else every 5 minutes.
 * An unassigned deposit and an older open transaction (one waiting for KYC, for example) keep the 5-minute schedule.
 */
export const OPEN_SYNC_MS = 30_000;
export const IDLE_SYNC_MS = 5 * 60_000;
export const OPEN_WINDOW_MS = 24 * 60 * 60_000;
/** After a failure: 1 minute, doubling with every further failure, at most 1 hour. */
export const RETRY_MIN_MS = 60_000;
export const RETRY_MAX_MS = 60 * 60_000;
/** An unlinked credential the DFX API did not take back within this time is deleted all the same. */
export const REVOKE_GIVE_UP_MS = 24 * 60 * 60_000;
/**
 * Requests per route of the DFX API within one window. The DFX API allows 60 per minute on each history route for one
 * client network, and every link of this service shares that one: the job stays at 50, below the limit.
 */
export const LINK_REQUEST_LIMIT = 50;
export const LINK_REQUEST_WINDOW_MS = 60_000;

/** One budget per route of the DFX API: the revocation and the history read are limited separately there. */
export type LinkBudgets = { revoke: RequestBudget; history: RequestBudget };

/** The budgets of the link job; `startUsed` holds back every request during the first window (RequestBudget). */
export function linkBudgets(now: () => number = Date.now, startUsed = false): LinkBudgets {
  return {
    revoke: new RequestBudget(LINK_REQUEST_LIMIT, LINK_REQUEST_WINDOW_MS, now, startUsed),
    history: new RequestBudget(LINK_REQUEST_LIMIT, LINK_REQUEST_WINDOW_MS, now, startUsed),
  };
}

/** The DFX API refused the request for its limit: the route gets no further request within the window. */
function throttled(error: unknown, budget: RequestBudget): void {
  if (error instanceof DfxHttpError && error.status === 429) {
    budget.useUp();
  }
}

/** States in which a business transaction waits for nothing the next minutes. */
const IDLE_STATES = new Set(['completed', 'failed', 'returned', 'unassigned']);

type Client = Pick<DfxHistoryClient, 'history' | 'revoke'>;
type Links = Pick<DfxStore, 'dueRevocations' | 'dueLinks' | 'end' | 'defer' | 'saveHistory'>;
type Matches = Pick<HistoryStore, 'dueAccounts' | 'rematch'>;

/** A short code of a failure for `dfx_link.last_error`; never an error text, which could carry an answer of the API. */
export function failureCode(error: unknown): string {
  if (error instanceof DfxHttpError) {
    return `http-${error.status}`;
  }
  return error instanceof Error && error.message.startsWith('DFX history answer malformed')
    ? 'malformed'
    : 'unreachable';
}

export function retryAt(failures: number, now: number): Date {
  return new Date(now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(failures, 16)));
}

/**
 * The link job: revokes the credentials of unlinked accounts at the DFX API and deletes them, then reads the history of
 * every due link and replaces its DFX rows. A failing link waits (backoff) and does not stop the others; the run fails
 * only when the DFX API failed every link it tried, so `/health` shows an outage of the DFX API. Every request takes one
 * unit of the budget of its route first; when it is used up, the run stops asking that route and the links left stay
 * due, in the order of their due time, for a later run. A 429 of the DFX API uses the route's budget up for a window.
 */
export function linkJob(
  links: Links,
  client: Client,
  box: Pick<CredentialBox, 'keyId' | 'open'>,
  trigger: (job: string) => void,
  log: SyncLogger,
  now: () => number = Date.now,
  budgets: LinkBudgets = linkBudgets(now),
): SyncJob {
  const open = (link: DueLink) =>
    link.keyId === box.keyId ? box.open(link.credential, link.walletAccountId) : undefined;
  return {
    name: LINK_JOB,
    intervalMs: LINK_INTERVAL_MS,
    run: async () => {
      let tried = 0;
      let failed = 0;
      let changed = false;
      for (const link of await links.dueRevocations(LINK_BATCH)) {
        const credential = open(link);
        if (credential !== undefined && !budgets.revoke.take()) {
          break;
        }
        try {
          if (credential !== undefined) {
            tried += 1;
            await client.revoke(credential);
          }
          // A credential this service cannot open (a new key pair) may still be valid at the DFX API: the link ends with
          // `credential-unreadable`, so the app can tell the user to revoke it there.
          const error = credential === undefined ? 'credential-unreadable' : null;
          changed = (await links.end(link, 'revoking', 'revoked', error)) || changed;
        } catch (error) {
          failed += 1;
          throttled(error, budgets.revoke);
          if (now() - link.updatedAt.getTime() >= REVOKE_GIVE_UP_MS) {
            log.warn('DFX credential not revoked at the DFX API, deleted', { error: failureCode(error) });
            changed = (await links.end(link, 'revoking', 'revoked', 'revoke-failed')) || changed;
          } else {
            await links.defer(link, 'revoking', failureCode(error), retryAt(link.failures, now()));
          }
        }
      }
      for (const link of await links.dueLinks(LINK_BATCH)) {
        const credential = open(link);
        if (credential === undefined) {
          changed = (await links.end(link, 'active', 'refused', 'credential-unreadable')) || changed;
          continue;
        }
        if (!budgets.history.take()) {
          break;
        }
        tried += 1;
        try {
          const answer = await client.history(credential);
          if (answer === undefined) {
            changed = (await links.end(link, 'active', 'refused', 'credential-refused')) || changed;
            continue;
          }
          const history = parseDfxHistory(answer.body);
          if (history.skipped > 0) {
            log.warn('DFX history entries of unknown types left out', { skipped: history.skipped });
          }
          const pending = history.rows.some(
            (row) => !IDLE_STATES.has(dfxState(row.state)) && now() - row.createdAt.getTime() < OPEN_WINDOW_MS,
          );
          const next = new Date(now() + (pending ? OPEN_SYNC_MS : IDLE_SYNC_MS));
          changed = (await links.saveHistory(link, history.rows, next)) || changed;
        } catch (error) {
          failed += 1;
          throttled(error, budgets.history);
          await links.defer(link, 'active', failureCode(error), retryAt(link.failures, now()));
        }
      }
      if (changed) {
        trigger(MATCH_JOB);
      }
      if (tried > 0 && failed === tried) {
        throw new Error(`DFX API failed every link of the run (${failed})`);
      }
    },
  };
}

/**
 * The matching job: recomputes the merged history of every due account (src/sync/dfx/history-matcher.ts). An account
 * whose link changed during its match (a serialization failure) stays due and is matched again in the next run. Any
 * other failure of one account is logged and does not stop the others; the run fails after the loop, so `/health`
 * shows it. A run matches at most `batch` accounts; with more due, the job runs again right after a run that matched
 * at least one account, so a backlog never waits for the interval, while a run in which every account failed waits it.
 */
export function matchJob(
  matches: Matches,
  log: SyncLogger,
  trigger: (job: string) => void,
  batch: number = MATCH_BATCH,
): SyncJob {
  return {
    name: MATCH_JOB,
    intervalMs: MATCH_INTERVAL_MS,
    run: async () => {
      let failed = 0;
      let matched = 0;
      const due = await matches.dueAccounts(batch + 1);
      for (const account of due.slice(0, batch)) {
        try {
          await matches.rematch(account, matchHistories);
          matched += 1;
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          if (code !== SERIALIZATION_FAILURE) {
            failed += 1;
            log.warn('History match of an account failed', { code: typeof code === 'string' ? code : 'unknown' });
          }
        }
      }
      // Only a run that matched something goes on at once: one whose accounts all failed waits its interval, so a
      // persistent failure never loops without a pause.
      if (due.length > batch && matched > 0) {
        log.info('history match backlog', { batch });
        trigger(MATCH_JOB);
      }
      if (failed > 0) {
        throw new Error(`History match failed for ${failed} account(s)`);
      }
    },
  };
}

export type DfxModuleDependencies = {
  /** The `LISTEN` connection that wakes the matching job; `pg` by default. */
  listenClient?: ListenClientFactory;
  listenOptions?: ListenOptions;
  /** The wait, the bound and the clock of the safety net of the swap matching. */
  safetyNet?: SwapSafetyNetOptions;
};

/** The log line of a write of a swap whose notification did not arrive, with the number of its accounts. */
export const SWAP_WAKE_MISSED = 'write of a swap found by the matching without its notification';
/** How long the notification of a write a run has found may still arrive before the write is logged as missed. */
export const SWAP_WAKE_WAIT_MS = 2_000;
/** The marked accounts a run reads, the oldest first. */
export const SWAP_WAKE_BATCH = 1_000;
/** The accounts the safety net keeps at most, of the notified ones and of the ones it waits for. */
export const SWAP_WAKE_KEPT = 10_000;

type Timers = { setTimeout(callback: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };

const unrefTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export type SwapSafetyNetOptions = {
  waitMs?: number;
  kept?: number;
  /** Milliseconds of a clock that only runs forward; only differences of it are used. */
  now?: () => number;
  timers?: Timers;
};

export type SwapSafetyNet = {
  /** The listener received the notification of a write of this account. */
  notified: (account: string) => void;
  /** The listener has connected: the run that follows catches up with what was sent while nothing listened. */
  connected: () => void;
  guard: (job: SyncJob) => SyncJob;
  stop: () => void;
};

/**
 * The safety net of the swap matching (CONTRIBUTING.md, hard rule on events, point 6). The event path is the
 * notification of a write of a swap (its payment, what comes in for it, or a transaction of DFX), which carries the
 * account and starts the matching job at once. Every write also marks its account with its time, so a run of the job,
 * whatever started it, sees the accounts with a write no match has taken (`unmatched`). The net judges each of them by
 * what the listener really received, never by how old the mark is:
 *
 * - `notified` keeps when the last notification of an account arrived. A marked account whose notification arrived
 *   after the mark was written was brought by the event path. The two ages are compared, the one of the mark by the
 *   database's clock and the one of the notification by the clock of this process, so no clock is compared with
 *   another; the age of the notification is taken before the marks are read, which only ever makes it younger.
 * - A marked account without such a notification waits: a run can begin between the commit of a write and the arrival
 *   of its notification. If the notification arrives within `waitMs`, the account was brought by the event path and
 *   nothing is logged. If it does not, the write is logged as a defect of the event path, also when a match has taken
 *   the mark meanwhile. So a notification that is lost is always logged, and one that arrives a moment late never.
 * - An account that was logged counts as told from then on, so a mark that stays, because its match fails, is logged
 *   once.
 *
 * The run that follows a connect of the listener is not judged, the first after the start included: it is the catch-up
 * of the event path for what was sent while nothing listened, and the lost connection is logged by the listener. A run
 * of the interval while the connection is down is judged like every other.
 *
 * Memory: an account is forgotten once a run reads the marks and it is not among them, both maps hold at most `kept`
 * accounts, the oldest notification goes first, and an account that cannot wait any more is logged at once.
 */
export function swapSafetyNet(
  unmatched: (limit: number) => Promise<MarkedAccount[]>,
  log: SyncLogger,
  options: SwapSafetyNetOptions = {},
): SwapSafetyNet {
  const { waitMs = SWAP_WAKE_WAIT_MS, kept = SWAP_WAKE_KEPT, timers = unrefTimers } = options;
  const now = options.now ?? (() => performance.now());
  /** When the last notification of an account arrived, or its missing was logged; the oldest first. */
  const told = new Map<string, number>();
  /** The accounts a run found without a notification, with the time their notification is given; the first first. */
  const waiting = new Map<string, number>();
  let timer: unknown;
  let catchUp = true;

  const tell = (account: string, at: number): void => {
    told.delete(account);
    told.set(account, at);
    if (told.size > kept) {
      told.delete(told.keys().next().value as string);
    }
  };
  const report = (accounts: number): void => {
    if (accounts > 0) {
      log.warn(SWAP_WAKE_MISSED, { accounts });
    }
  };
  const plan = (): void => {
    const [next] = waiting.values();
    if (timer === undefined && next !== undefined) {
      timer = timers.setTimeout(expire, Math.max(0, next - now()));
    }
  };
  function expire(): void {
    timer = undefined;
    const at = now();
    let missed = 0;
    for (const [account, until] of waiting) {
      if (until > at) {
        break;
      }
      waiting.delete(account);
      tell(account, at);
      missed += 1;
    }
    report(missed);
    plan();
  }
  async function judge(): Promise<void> {
    const at = now();
    const marked = await unmatched(SWAP_WAKE_BATCH);
    let missed = 0;
    for (const { id, ageMs } of marked) {
      const arrived = told.get(id);
      if ((arrived !== undefined && at - arrived <= ageMs) || waiting.has(id)) {
        continue;
      }
      if (waiting.size < kept) {
        waiting.set(id, at + waitMs);
      } else {
        tell(id, at);
        missed += 1;
      }
    }
    report(missed);
    if (marked.length < SWAP_WAKE_BATCH) {
      // Every mark was read: an account told before that and not marked now has had its match.
      const ids = new Set(marked.map(({ id }) => id));
      for (const [account, arrived] of told) {
        if (arrived < at && !ids.has(account)) {
          told.delete(account);
        }
      }
    }
    plan();
  }

  return {
    notified: (account) => {
      waiting.delete(account);
      tell(account, now());
    },
    connected: () => {
      catchUp = true;
    },
    guard: (job) => ({
      ...job,
      run: async () => {
        const judged = !catchUp;
        catchUp = false;
        if (judged) {
          await judge();
        }
        return job.run();
      },
    }),
    stop: () => {
      timers.clearTimeout(timer);
      timer = undefined;
      waiting.clear();
    },
  };
}

/**
 * The DFX history part of the sync service. It has no jobs while the feature `dfxHistory` is off; while it is on, the
 * matching job runs, and the link job too when the DFX API and the credential key are configured. The matching takes
 * the movements of the fiat balances in only while `fiatBalances` is on as well (`fiatOn`, the switch of the fiat
 * balance part, src/sync/dfx/dfx-fiat-config.ts); otherwise the history is the same as without the fiat balances. It
 * takes the payments of the Spark wallet in only while the spark family is on (`sparkOn`, `walletFamilies.spark`), and
 * stores the history with the swaps through DFX next to the plain one only while the feature `dfxSwap` is on (`swapOn`).
 *
 * While `dfxSwap` is on, one database listener wakes the matching job when a payment of a swap is stored or changes,
 * when something comes in for an account that can have a swap to join it with, and when the link job stores, changes
 * or deletes a transaction of DFX of an account that has a swap, also in the middle of its batch (`NOTIFY
 * history_match` of the triggers of the migration `1799512000000-DfxSwap`, sent in the transaction of the write, which
 * also marks the account due), and once after every connect, because a notification sent while nothing listened is
 * lost. The interval of the job is then only the safety net of these writes ({@link swapSafetyNet}).
 */
export const dfxModule =
  (
    featureOn?: (environment: WalletEnvironment) => boolean,
    fiatOn: (environment: WalletEnvironment) => boolean = fiatBalancesEnabled,
    sparkOn: (environment: WalletEnvironment) => boolean = (name) => readWalletFamilies(name).spark,
    swapOn: (environment: WalletEnvironment) => boolean = (name) => readWalletFeatures(name).dfxSwap,
    deps: DfxModuleDependencies = {},
  ): SyncModuleFactory =>
  ({ env, config, db, metrics, log, trigger }) => {
    const switches = switchesOf(config);
    const dfx = readDfxSyncConfig(env, config.environment, featureOn, switches);
    if (!dfx.enabled) {
      return { jobs: [] };
    }
    const swap = swapOn(switches);
    const store = new HistoryStore(db, { fiatBalances: fiatOn(switches), spark: sparkOn(switches), swap });
    const net = swap ? swapSafetyNet((limit) => store.unmatchedSwapAccounts(limit), log, deps.safetyNet) : undefined;
    const match = matchJob(store, log, trigger);
    const jobs = [net ? net.guard(match) : match];
    if (dfx.link === null) {
      log.warn('DFX link sync not configured: SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY are unset');
    } else {
      jobs.push(
        linkJob(
          new DfxStore(db),
          new DfxHistoryClient(dfx.link.apiUrl),
          dfx.link.box,
          trigger,
          log,
          Date.now,
          linkBudgets(Date.now, true),
        ),
      );
    }
    if (!net) {
      return { jobs };
    }
    const listener = new DatabaseListener(
      config.databaseUrl,
      log,
      metrics,
      deps.listenOptions ?? DEFAULT_LISTEN_OPTIONS,
      deps.listenClient ?? pgListenClient,
    );
    // The payload is the account of the write. Without one the listener has just connected: the run it starts catches
    // up with what was sent meanwhile.
    listener.on(HISTORY_MATCH_CHANNEL, (payload) => {
      if (payload === undefined) {
        net.connected();
      } else {
        net.notified(payload);
      }
      trigger(MATCH_JOB);
    });
    return {
      jobs,
      start: async () => {
        listener.start();
      },
      stop: async () => {
        net.stop();
        await listener.stop();
      },
    };
  };
