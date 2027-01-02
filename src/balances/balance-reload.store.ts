import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import { BALANCE_RELOAD_CHANNEL } from '../migrations/1799561600000-BalanceReload';
import { BALANCE_RELOAD_KEY } from './balance-reload-key';

/** The newest reload of the balances an account asked for; `doneAt` is null while it runs. */
export type BalanceReload = { requestedAt: Date; doneAt: Date | null };

type ReloadRow = { requested_at: Date; done_at: Date | null };

const toReload = (row: ReloadRow): BalanceReload => ({ requestedAt: row.requested_at, doneAt: row.done_at });

/** The requests in `balance_reload` (migration `1799561600000-BalanceReload`). */
@Injectable()
export class BalanceReloadStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Asks for a reload and wakes the sync service, which is told the name of the request (`BALANCE_RELOAD_KEY`). Null once
   * the account used its budget of the last 60 seconds: then nothing changes and nobody is woken. The trigger of the
   * table decides that, sets the time of the request and clears `done_at`; this service may write none of the budget or
   * the end.
   */
  async request(accountId: string): Promise<BalanceReload | null> {
    const rows: ReloadRow[] = await this.dataSource.query(
      `WITH "asked" AS (
         INSERT INTO "balance_reload" ("wallet_account_id", "requested_at") VALUES ($1, now())
         ON CONFLICT ("wallet_account_id") DO UPDATE SET "requested_at" = EXCLUDED."requested_at"
         RETURNING "wallet_account_id", "requested_at", "done_at"
       )
       SELECT "requested_at", "done_at", pg_notify($2, ${BALANCE_RELOAD_KEY}) IS NULL AS "notified" FROM "asked"`,
      [accountId, BALANCE_RELOAD_CHANNEL],
    );
    return rows.length === 0 ? null : toReload(rows[0]);
  }

  /** Null while the account never asked. */
  async newest(accountId: string): Promise<BalanceReload | null> {
    const rows: ReloadRow[] = await this.dataSource.query(
      `SELECT "requested_at", "done_at" FROM "balance_reload" WHERE "wallet_account_id" = $1`,
      [accountId],
    );
    return rows.length === 0 ? null : toReload(rows[0]);
  }
}
