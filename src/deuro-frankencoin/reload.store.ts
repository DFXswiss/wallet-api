import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import { DEURO_FRANKENCOIN_RELOAD_CHANNEL } from '../migrations/1799555000000-DeuroFrankencoinReload';
import { RELOAD_KEY } from './reload-key';

/** Advisory transaction lock that lets the requests of all accounts write one after the other. */
export const RELOAD_ADVISORY_LOCK = 481201050;

/** The newest reload an account asked for; `doneAt` is null while it runs. */
export type Reload = { requestedAt: Date; doneAt: Date | null };

type ReloadRow = { requested_at: Date; done_at: Date | null };

const toReload = (row: ReloadRow): Reload => ({ requestedAt: row.requested_at, doneAt: row.done_at });

/** The requests in `deuro_frankencoin_reload` (migration `1799555000000-DeuroFrankencoinReload`). */
@Injectable()
export class ReloadStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Asks for a reload and wakes the sync service, which is told the time of the request and nothing else. Null once the
   * account used its budget of the last 60 seconds: then nothing changes and nobody is woken. The trigger of the table
   * decides that, sets the time of the request and clears `done_at`; this service may write none of the budget or the end.
   * Each request waits for the commit of the one before it, so each has a time of its own, which names it (`RELOAD_KEY`):
   * the row is made only from the lock, and the trigger reads the clock after that.
   */
  async request(accountId: string): Promise<Reload | null> {
    const rows: ReloadRow[] = await this.dataSource.query(
      `WITH "turn" AS MATERIALIZED (
         SELECT pg_advisory_xact_lock(${RELOAD_ADVISORY_LOCK}::bigint)
       ), "asked" AS (
         INSERT INTO "deuro_frankencoin_reload" AS "r" ("wallet_account_id", "requested_at")
         SELECT $1::uuid, clock_timestamp() FROM "turn"
         ON CONFLICT ("wallet_account_id") DO UPDATE SET "requested_at" = EXCLUDED."requested_at"
         RETURNING "r"."requested_at", "r"."done_at"
       )
       SELECT "asked".*, pg_notify($2, ${RELOAD_KEY}) IS NULL AS "notified" FROM "asked"`,
      [accountId, DEURO_FRANKENCOIN_RELOAD_CHANNEL],
    );
    return rows.length === 0 ? null : toReload(rows[0]);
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
