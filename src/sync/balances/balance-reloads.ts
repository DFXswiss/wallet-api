import { BALANCE_RELOAD_KEY } from '../../balances/balance-reload-key';
import type { Queryable } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';

/** The safety net alone: every request starts a run, and so does the last answer to one. */
export const BALANCE_RELOAD_INTERVAL_MS = 60_000;

/**
 * Names of requests kept until a run ends them; the least recently named one is dropped beyond. Every run that can read
 * the pending requests forgets those that are over, so only a database that does not answer lets them grow.
 */
export const ANNOUNCED_MAX = 100_000;

/** A reload nobody ended yet: the name of its request (`BALANCE_RELOAD_KEY`) and the account that asked. */
export type PendingReload = { key: string; accountId: string };

/**
 * One source of balances, as the part of the service that reads it sees the reloads. It takes `pending` before it asks
 * its source, and says `answered` once what the source said of the account is stored; also when the account has nothing
 * there. While the source cannot be read it says nothing, and the reload stays open.
 */
export type BalanceReloadSource = {
  /** The reloads this source has not answered, the oldest request first. */
  pending(): readonly PendingReload[];
  answered(key: string): void;
};

/** The requests in `balance_reload` (migration `1799561600000-BalanceReload`), as the sync service sees them. */
export class BalanceReloadSyncStore {
  constructor(private readonly db: Queryable) {}

  /** The reloads nobody ended yet, the oldest request first. */
  pending(): Promise<PendingReload[]> {
    return this.db.query<PendingReload>(
      `SELECT ${BALANCE_RELOAD_KEY} AS "key", "wallet_account_id" AS "accountId" FROM "balance_reload"
       WHERE "done_at" IS NULL ORDER BY "requested_at"`,
    );
  }

  /**
   * Marks these reloads as done, unless the account asked again meanwhile; the trigger of the table tells the accounts
   * that asked. Answers the name of each reload it ended.
   */
  async complete(reloads: readonly PendingReload[]): Promise<string[]> {
    const rows = await this.db.query<{ key: string }>(
      `UPDATE "balance_reload" SET "done_at" = clock_timestamp()
       WHERE "done_at" IS NULL AND "wallet_account_id" = ANY($1::uuid[]) AND ${BALANCE_RELOAD_KEY} = ANY($2::text[])
       RETURNING ${BALANCE_RELOAD_KEY} AS "key"`,
      [reloads.map(({ accountId }) => accountId), reloads.map(({ key }) => key)],
    );
    return rows.map(({ key }) => key);
  }
}

/** The time in the name of a request, in microseconds. */
const timeOf = (key: string): number => Number(key.slice(key.lastIndexOf(':') + 1));

/**
 * The reloads of the balances between wallet-api and the parts of the service that read a source (docs/sync-service.md,
 * "Reload of the balances"). Each part registers its sources while it is built. A notification of wallet-api starts the
 * job; the job takes the pending requests up and wakes every source; a source answers each of them once it has read the
 * account again; the last answer starts the job again, which ends the reload.
 *
 * What is answered is kept in this process only: after a restart every source of an open reload is asked again. The
 * interval of the job is the safety net: a reload it ends although no notification named it is logged.
 */
export class BalanceReloads implements SyncJob {
  readonly name = 'balance-reloads';
  readonly intervalMs = BALANCE_RELOAD_INTERVAL_MS;
  private readonly wakes = new Map<string, () => void>();
  /** The reloads taken up, the oldest request first, each with the sources that have not answered. */
  private readonly open = new Map<string, { accountId: string; left: Set<string> }>();
  /** The requests notifications named and no run ended yet, the least recently named first. */
  private readonly announced = new Set<string>();
  /** The time a request must be later than to be judged, in microseconds; none before the listener connects. */
  private judgedAfter = Infinity;

  constructor(
    private readonly store: Pick<BalanceReloadSyncStore, 'pending' | 'complete'>,
    private readonly log: Pick<SyncLogger, 'warn'>,
    private readonly trigger: (job: string) => void,
  ) {}

  /** Registers a source of balances before the jobs start; `wake` starts the work that reads it. */
  source(name: string, wake: () => void): BalanceReloadSource {
    this.wakes.set(name, wake);
    return {
      pending: () =>
        [...this.open].filter(([, { left }]) => left.has(name)).map(([key, { accountId }]) => ({ key, accountId })),
      answered: (key) => {
        const reload = this.open.get(key);
        if (reload?.left.delete(name) && reload.left.size === 0) {
          this.trigger(this.name);
        }
      },
    };
  }

  /** The listener connected at this time of the database: every later request sends its notification to it. */
  listening(at: string): void {
    this.judgedAfter = Number(at);
  }

  /** wallet-api wrote a request. Without a name the listener has just connected, and any may have been made before. */
  requested(key: string | undefined): void {
    if (key !== undefined) {
      // Named again it moves to the end, which keeps the order of the last use.
      this.announced.delete(key);
      this.announced.add(key);
      if (this.announced.size > ANNOUNCED_MAX) {
        const [oldest] = this.announced;
        this.announced.delete(oldest);
        // What is forgotten cannot be judged any more, nor can an older request.
        this.judgedAfter = Math.max(this.judgedAfter, timeOf(oldest));
      }
    }
    this.trigger(this.name);
  }

  async run(): Promise<void> {
    const known = [...this.announced];
    const pending = await this.store.pending();
    const isPending = new Set(pending.map(({ key }) => key));
    // Over, or replaced by a later request of the account.
    known.filter((key) => !isPending.has(key)).forEach((key) => this.announced.delete(key));
    [...this.open.keys()].filter((key) => !isPending.has(key)).forEach((key) => this.open.delete(key));
    const added = pending.filter(({ key }) => !this.open.has(key));
    added.forEach(({ key, accountId }) => this.open.set(key, { accountId, left: new Set(this.wakes.keys()) }));
    await this.end(pending.filter(({ key }) => this.open.get(key)?.left.size === 0));
    if (added.length > 0) {
      this.wakes.forEach((wake) => wake());
    }
  }

  private async end(reloads: readonly PendingReload[]): Promise<void> {
    if (reloads.length === 0) {
      return;
    }
    const ended = await this.store.complete(reloads);
    reloads.forEach(({ key }) => this.open.delete(key));
    // Judged last: a notification that arrived while the reload ran was not missed.
    const missed = ended.filter((key) => !this.announced.delete(key) && timeOf(key) > this.judgedAfter).length;
    if (missed > 0) {
      this.log.warn('balance reload event missed', { job: this.name, reloads: missed });
    }
  }
}
