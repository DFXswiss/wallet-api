import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import { DEURO_FRANKENCOIN_RELOAD_CHANNEL } from '../migrations/1799555000000-DeuroFrankencoinReload';

/** The newest reload an account asked for; `doneAt` is null while it runs. */
export type Reload = { requestedAt: Date; doneAt: Date | null };

type ReloadRow = { requested_at: Date; done_at: Date | null };

const toReload = (row: ReloadRow): Reload => ({ requestedAt: row.requested_at, doneAt: row.done_at });

/** The requests in `deuro_frankencoin_reload` (migration `1799555000000-DeuroFrankencoinReload`). */
@Injectable()
export class ReloadStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Asks for a reload and wakes the sync service. One that still runs is joined: its request keeps its time. The trigger of
   * the table clears `done_at`, which this service may not write.
   */
  async request(accountId: string): Promise<Reload> {
    const [row]: ReloadRow[] = await this.dataSource.query(
      `WITH "asked" AS (
         INSERT INTO "deuro_frankencoin_reload" AS "r" ("wallet_account_id", "requested_at")
         VALUES ($1, clock_timestamp())
         ON CONFLICT ("wallet_account_id") DO UPDATE SET
           "requested_at" = CASE WHEN "r"."done_at" IS NULL THEN "r"."requested_at" ELSE clock_timestamp() END
         RETURNING "r"."requested_at", "r"."done_at"
       )
       SELECT "asked".*, pg_notify($2, '') IS NULL AS "notified" FROM "asked"`,
      [accountId, DEURO_FRANKENCOIN_RELOAD_CHANNEL],
    );
    return toReload(row);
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
