import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';

/** Advisory transaction lock that lets the requests of all accounts write one after the other. */
export const PRICE_RELOAD_ADVISORY_LOCK = 481201051;

/** How a reload ended (migration `1799561700000-AssetPriceReload`). */
export const PRICE_RELOAD_RESULTS = ['changed', 'unchanged', 'failed'] as const;
export type PriceReloadResult = (typeof PRICE_RELOAD_RESULTS)[number];

/** Why a reload ended without a comparison. */
export const PRICE_RELOAD_REASONS = ['source_failed', 'limit'] as const;
export type PriceReloadReason = (typeof PRICE_RELOAD_REASONS)[number];

/**
 * The newest reload of the prices an account asked for. `doneAt` and `result` are null while it runs; `reason` is set
 * exactly for the result `failed`.
 */
export type PriceReload = {
  requestedAt: Date;
  doneAt: Date | null;
  result: PriceReloadResult | null;
  reason: PriceReloadReason | null;
};

type ReloadRow = {
  requested_at: Date;
  done_at: Date | null;
  result: PriceReloadResult | null;
  reason: PriceReloadReason | null;
};

const COLUMNS = `"requested_at", "done_at", "result", "reason"`;

const toReload = (row: ReloadRow): PriceReload => ({
  requestedAt: row.requested_at,
  doneAt: row.done_at,
  result: row.result,
  reason: row.reason,
});

/** The requests in `asset_price_reload` (migration `1799561700000-AssetPriceReload`). */
@Injectable()
export class PriceReloadStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Asks for a reload. Null once the account used its budget of the last 60 seconds: then nothing changes. The trigger
   * of the table decides that, sets the time of the request and clears the end; this service may write none of the
   * budget or the end. Nobody is woken: the quote job of the sync service finds the request with its next run and
   * sends no request to the source for it. Each request waits for the commit of the one before it, so each has a time
   * of its own, which names it (`PRICE_RELOAD_KEY`): the row is made only from the lock, and the trigger reads the
   * clock after that.
   */
  async request(accountId: string): Promise<PriceReload | null> {
    const rows: ReloadRow[] = await this.dataSource.query(
      `WITH "turn" AS MATERIALIZED (
         SELECT pg_advisory_xact_lock(${PRICE_RELOAD_ADVISORY_LOCK}::bigint)
       ), "asked" AS (
         INSERT INTO "asset_price_reload" AS "r" ("wallet_account_id", "requested_at")
         SELECT $1::uuid, clock_timestamp() FROM "turn"
         ON CONFLICT ("wallet_account_id") DO UPDATE SET "requested_at" = EXCLUDED."requested_at"
         RETURNING "r"."requested_at", "r"."done_at", "r"."result", "r"."reason"
       )
       SELECT * FROM "asked"`,
      [accountId],
    );
    return rows.length === 0 ? null : toReload(rows[0]);
  }

  /** Null while the account never asked. */
  async newest(accountId: string): Promise<PriceReload | null> {
    const rows: ReloadRow[] = await this.dataSource.query(
      `SELECT ${COLUMNS} FROM "asset_price_reload" WHERE "wallet_account_id" = $1`,
      [accountId],
    );
    return rows.length === 0 ? null : toReload(rows[0]);
  }
}
