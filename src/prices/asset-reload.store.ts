import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { Queryable } from '../database/read-snapshot';
import type { AssetReloadReason, AssetReloadResult } from './asset-reload.dto';
import type { PriceCurrency, PricePeriod } from './price-periods';

/**
 * How long a request waits for a lock (docs/response-time-rule.md, section 5). Only its own account can hold one: another
 * request of it, the end of its reload, or a change of the account itself. Two such waits stay within the 500 ms of the
 * endpoint.
 */
export const ASSET_RELOAD_LOCK_TIMEOUT_MS = 200;
/** `Retry-After` of 503 `AssetReloadBusy`, in seconds. */
export const ASSET_RELOAD_RETRY_AFTER_SECONDS = 1;
/** SQLSTATE of a lock wait that ran past `lock_timeout`, and of a request that found no free time. */
const LOCK_NOT_AVAILABLE = '55P03';

/** The newest reload of the price of an asset by an account; `doneAt` and `result` are null while it runs. */
export type AssetReload = {
  currency: PriceCurrency;
  period: PricePeriod;
  requestedAt: Date;
  doneAt: Date | null;
  result: AssetReloadResult | null;
  reason: AssetReloadReason | null;
};

const busy = () => walletError(503, 'AssetReloadBusy', { retryAfter: ASSET_RELOAD_RETRY_AFTER_SECONDS });

const COLUMNS = `"currency", "period", "requested_at" AS "requestedAt", "done_at" AS "doneAt", "result", "reason"`;

/** The requests in `asset_reload` (migration `1799561500000-AssetReload`) for the part `price`. */
@Injectable()
export class AssetReloadStore {
  /** The accounts whose request this process has with the database. */
  private readonly asking = new Set<string>();

  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Asks for a reload. The triggers of the table do the rest: they decide the limits, give the request a time of its own,
   * let it join a comparison of the same series that still runs, and wake the sync service. Null once the account used its
   * limit: then nothing changes and nobody is woken.
   *
   * No request waits for another account. One request of an account is with the database at a time: a further one answers
   * 503 `AssetReloadBusy` at once, so an account whose row is locked holds one connection of the pool and not all of them.
   * A lock of the own account (a request of it at another instance, the end of its reload, or a change of the account
   * itself) that is not free within {@link ASSET_RELOAD_LOCK_TIMEOUT_MS} answers the same, and nothing is written. That
   * bound ends with the statement, which is a transaction of its own; the row is made only from it, so it holds before
   * the first lock.
   */
  async request(
    accountId: string,
    asset: string,
    currency: PriceCurrency,
    period: PricePeriod,
  ): Promise<AssetReload | null> {
    if (this.asking.has(accountId)) {
      throw busy();
    }
    this.asking.add(accountId);
    try {
      const rows: AssetReload[] = await this.dataSource.query(
        `WITH "bound" AS MATERIALIZED (
           SELECT set_config('lock_timeout', '${ASSET_RELOAD_LOCK_TIMEOUT_MS}ms', true)
         )
         INSERT INTO "asset_reload" ("wallet_account_id", "asset", "part", "currency", "period", "requested_at")
         SELECT $1::uuid, $2::text, 'price', $3::text, $4::text, now() FROM "bound"
         ON CONFLICT ("wallet_account_id", "asset", "part") DO UPDATE SET
           "currency" = EXCLUDED."currency", "period" = EXCLUDED."period", "requested_at" = EXCLUDED."requested_at"
         RETURNING ${COLUMNS}`,
        [accountId, asset, currency, period],
      );
      return rows[0] ?? null;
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
  async newest(accountId: string, asset: string): Promise<AssetReload | null> {
    const rows: AssetReload[] = await this.dataSource.query(
      `SELECT ${COLUMNS} FROM "asset_reload" WHERE "wallet_account_id" = $1 AND "asset" = $2 AND "part" = 'price'`,
      [accountId, asset],
    );
    return rows[0] ?? null;
  }
}
