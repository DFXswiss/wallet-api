import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { Queryable } from '../database/read-snapshot';
import { DEURO_FRANKENCOIN_RELOAD_CHANNEL } from '../migrations/1799555000000-DeuroFrankencoinReload';
import { RELOAD_TIME } from './reload-key';

/**
 * How long a request waits for a lock (docs/response-time-rule.md, section 5). Only its own account can hold one: another
 * request of it, the end of its reload, or a change of the account itself. Two such waits stay within the 500 ms of the
 * endpoint.
 */
export const RELOAD_LOCK_TIMEOUT_MS = 200;
/** `Retry-After` of 503 `ContractReloadBusy`, in seconds. */
export const RELOAD_RETRY_AFTER_SECONDS = 1;
/** SQLSTATE of a lock wait that ran past `lock_timeout`, and of a request that found no free time. */
const LOCK_NOT_AVAILABLE = '55P03';

/** The newest reload an account asked for; `doneAt` is null while it runs. */
export type Reload = { requestedAt: Date; doneAt: Date | null };

type ReloadRow = { requested_at: Date; done_at: Date | null };

const toReload = (row: ReloadRow): Reload => ({ requestedAt: row.requested_at, doneAt: row.done_at });

const busy = () => walletError(503, 'ContractReloadBusy', { retryAfter: RELOAD_RETRY_AFTER_SECONDS });

/**
 * The requests in `deuro_frankencoin_reload` (migrations `1799555000000-DeuroFrankencoinReload`,
 * `1799562000000-DeuroFrankencoinReloadTime` and `1799577000000-DeuroFrankencoinReloadId`).
 */
@Injectable()
export class ReloadStore {
  /** The accounts whose request this process has with the database. */
  private readonly asking = new Set<string>();

  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Asks for a reload. Null once the account used its budget of the last 60 seconds: then nothing changes and nobody is
   * woken. The triggers of the table decide that, give the request its time and its ID (`RELOAD_KEY`), clear `done_at` and
   * wake the sync service, without waiting for another account; this service may write none of the ID, the budget or the
   * end. The statement itself sends only the time, for a sync service of before the ID that runs beside this one during a
   * rollout.
   *
   * One request of an account is with the database at a time: a further one answers 503 `ContractReloadBusy` at once, so an
   * account whose row is locked holds one connection of the pool and not all of them. It does not join the first one,
   * because a run may have begun before it came. A lock of the own account that is not free within
   * {@link RELOAD_LOCK_TIMEOUT_MS} answers the same, and nothing is written. That bound ends with the statement, which is a
   * transaction of its own; the row is made only from it, so it holds before the first lock.
   */
  async request(accountId: string): Promise<Reload | null> {
    if (this.asking.has(accountId)) {
      throw busy();
    }
    this.asking.add(accountId);
    try {
      const rows: ReloadRow[] = await this.dataSource.query(
        `WITH "bound" AS MATERIALIZED (
           SELECT set_config('lock_timeout', '${RELOAD_LOCK_TIMEOUT_MS}ms', true)
         ), "asked" AS (
           INSERT INTO "deuro_frankencoin_reload" AS "r" ("wallet_account_id", "requested_at")
           SELECT $1::uuid, clock_timestamp() FROM "bound"
           ON CONFLICT ("wallet_account_id") DO UPDATE SET "requested_at" = EXCLUDED."requested_at"
           RETURNING "r"."requested_at", "r"."done_at"
         )
         SELECT "asked".*, pg_notify($2, ${RELOAD_TIME}) IS NULL AS "notified" FROM "asked"`,
        [accountId, DEURO_FRANKENCOIN_RELOAD_CHANNEL],
      );
      return rows.length === 0 ? null : toReload(rows[0]);
    } catch (error) {
      if ((error as { code?: unknown }).code === LOCK_NOT_AVAILABLE) {
        throw busy();
      }
      throw error;
    } finally {
      this.asking.delete(accountId);
    }
  }

  /** Null while the account never asked. */
  async newest(accountId: string): Promise<Reload | null> {
    const rows: ReloadRow[] = await this.dataSource.query(
      `SELECT "requested_at", "done_at" FROM "deuro_frankencoin_reload" WHERE "wallet_account_id" = $1`,
      [accountId],
    );
    return rows.length === 0 ? null : toReload(rows[0]);
  }
}
