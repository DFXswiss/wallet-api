import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import type { AssetReloadReason, AssetReloadResult } from './asset-reload.dto';
import type { PriceCurrency, PricePeriod } from './price-periods';

/** The newest reload of the price of an asset by an account; `doneAt` and `result` are null while it runs. */
export type AssetReload = {
  currency: PriceCurrency;
  period: PricePeriod;
  requestedAt: Date;
  doneAt: Date | null;
  result: AssetReloadResult | null;
  reason: AssetReloadReason | null;
};

const COLUMNS = `"currency", "period", "requested_at" AS "requestedAt", "done_at" AS "doneAt", "result", "reason"`;

/** The requests in `asset_reload` (migration `1799561500000-AssetReload`) for the part `price`. */
@Injectable()
export class AssetReloadStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * Asks for a reload. The triggers of the table do the rest: they decide the limits, set the time of the request, let it
   * join a comparison of the same series that still runs, and wake the sync service. Null once the account used its limit:
   * then nothing changes and nobody is woken.
   */
  async request(
    accountId: string,
    asset: string,
    currency: PriceCurrency,
    period: PricePeriod,
  ): Promise<AssetReload | null> {
    const rows: AssetReload[] = await this.dataSource.query(
      `INSERT INTO "asset_reload" ("wallet_account_id", "asset", "part", "currency", "period", "requested_at")
       VALUES ($1, $2, 'price', $3, $4, now())
       ON CONFLICT ("wallet_account_id", "asset", "part") DO UPDATE SET
         "currency" = EXCLUDED."currency", "period" = EXCLUDED."period", "requested_at" = EXCLUDED."requested_at"
       RETURNING ${COLUMNS}`,
      [accountId, asset, currency, period],
    );
    return rows[0] ?? null;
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
