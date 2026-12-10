import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Queryable } from '../database/read-snapshot';
import type { StoredFiatMovement } from './fiat-history';
import { FiatCurrency, FiatMovementType, toCents } from './fiat-model';

/** What the route reads of one account: its link, its last sync, and its balances (amounts as `numeric` text). */
export type FiatAccountRows = {
  link: { state: string; syncedAt: Date | null } | null;
  balances: { currency: string; available: string; reserved: string; pending: string; syncedAt: Date }[];
};

/**
 * Reads what the sync service keeps of the linked DFX account (`dfx_link`, `fiat_sync_state`, `fiat_balance`). The
 * endpoint only reads these rows; the database role `wallet_api` may not write the `fiat_*` tables.
 */
@Injectable()
export class FiatStore {
  constructor(@Inject(DataSource) private readonly dataSource: Queryable) {}

  /**
   * The link, its last sync, and the balances of one account in one statement, so they come from one snapshot: a link
   * that ends meanwhile (its rows deleted by the sync service) is never answered with the state of before and the
   * balances of after.
   */
  async account(walletAccountId: string): Promise<FiatAccountRows> {
    const rows: {
      state: string;
      link_synced_at: Date | null;
      currency: string | null;
      available: string;
      reserved: string;
      pending: string;
      balance_synced_at: Date;
    }[] = await this.dataSource.query(
      `SELECT l."state", s."synced_at" AS "link_synced_at", b."currency", b."available"::text AS "available",
         b."reserved"::text AS "reserved", b."pending"::text AS "pending", b."synced_at" AS "balance_synced_at"
       FROM "dfx_link" l
       LEFT JOIN "fiat_sync_state" s ON s."wallet_account_id" = l."wallet_account_id"
       LEFT JOIN "fiat_balance" b ON b."wallet_account_id" = l."wallet_account_id"
       WHERE l."wallet_account_id" = $1`,
      [walletAccountId],
    );
    if (rows.length === 0) {
      return { link: null, balances: [] };
    }
    const link = rows[0];
    return {
      link: { state: link.state, syncedAt: link.link_synced_at === null ? null : new Date(link.link_synced_at) },
      balances: rows
        .filter((row) => row.currency !== null)
        .map((row) => ({
          currency: row.currency as string,
          available: row.available,
          reserved: row.reserved,
          pending: row.pending,
          syncedAt: new Date(row.balance_synced_at),
        })),
    };
  }

  /**
   * The sync state of the fiat balances of the linked account, from `fiat_sync_state` only (`last_sync_at` of
   * `dfx_link` is the DFX history's): `lastSyncAt` is the last successful sync, `lastAttemptAt` the last try,
   * `lastError` the short code of the last failure (null after a success). All null before the sync service first
   * looked at the account. No route answers it yet.
   */
  async syncState(
    walletAccountId: string,
  ): Promise<{ lastSyncAt: Date | null; lastAttemptAt: Date | null; lastError: string | null }> {
    const [row]: { synced_at: Date | null; attempted_at: Date; error: string | null }[] = await this.dataSource.query(
      `SELECT "synced_at", "attempted_at", "error" FROM "fiat_sync_state" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    if (!row) {
      return { lastSyncAt: null, lastAttemptAt: null, lastError: null };
    }
    return {
      lastSyncAt: row.synced_at === null ? null : new Date(row.synced_at),
      lastAttemptAt: new Date(row.attempted_at),
      lastError: row.error,
    };
  }

  /** The stored movements of the account's fiat balances, oldest first: the input of the fiat history entries. */
  async movements(walletAccountId: string): Promise<StoredFiatMovement[]> {
    const rows: {
      id: string;
      type: FiatMovementType;
      currency: FiatCurrency;
      amount: string;
      order_id: string | null;
      transaction_uid: string | null;
      created: Date;
    }[] = await this.dataSource.query(
      `SELECT "id", "type", "currency", "amount"::text, "order_id", "transaction_uid", "created"
       FROM "fiat_balance_movement" WHERE "wallet_account_id" = $1 ORDER BY "created", "id"`,
      [walletAccountId],
    );
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      currency: row.currency,
      amount: toCents(row.amount) as bigint,
      orderId: row.order_id,
      transactionUid: row.transaction_uid,
      created: new Date(row.created),
    }));
  }
}
