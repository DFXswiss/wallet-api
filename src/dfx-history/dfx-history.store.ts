import { Inject, Injectable, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { WalletFeatures } from '../config/wallet-features';
import type { HistoryDetail, HistoryEntry } from './history-entry';
import { historyEntries } from './history-source';

export type LinkState = 'none' | 'active' | 'revoking' | 'refused' | 'revoked';

export type LinkView = {
  state: LinkState;
  linkedAt: string | null;
  lastSyncAt: string | null;
  /** A short code of the last failure of the sync service (`credential-refused`, `unreachable`, ...), or null. */
  lastError: string | null;
};

export type HistoryCursor = { time: string; id: string };

/**
 * The parts of an entry's detail that name assets or a network, read with each entry of a page for the network policy:
 * the rates, fees and chain transactions, and the method of a payment of the Spark wallet (`spark`, null for others).
 */
export type HistoryNetworkParts = Pick<HistoryDetail, 'rates' | 'fees' | 'chainTransactions'> & {
  spark: { method?: unknown } | null;
};

type LinkRow = { state: LinkState; linked_at: Date; last_sync_at: Date | null; last_error: string | null };

const view = (row: LinkRow | undefined): LinkView =>
  row
    ? {
        state: row.state,
        linkedAt: row.linked_at.toISOString(),
        lastSyncAt: row.last_sync_at?.toISOString() ?? null,
        lastError: row.last_error,
      }
    : { state: 'none', linkedAt: null, lastSyncAt: null, lastError: null };

/**
 * The reads and writes of the DFX history routes. They reach nothing but the database of wallet-api: the link (written
 * here, synced by the sync service) and the merged history the sync service stored (docs/architecture-rule.md).
 */
@Injectable()
export class DfxHistoryStore {
  constructor(
    @Inject(DataSource) private readonly db: DataSource,
    // Provided by the module (WalletConfigModule); a store built without it answers the history without the swaps.
    @Optional() private readonly features?: WalletFeatures,
  ) {}

  /** The entries of the history by the switch `dfxSwap` of this service, for a query whose `$1` is the account. */
  private history(page?: string): string {
    return `${historyEntries(this.features?.isEnabled('dfxSwap') === true, page)} "history"`;
  }

  async link(walletAccountId: string): Promise<LinkView> {
    const [row] = await this.db.query(
      `SELECT "state", "linked_at", "last_sync_at", "last_error" FROM "dfx_link" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    return view(row);
  }

  /**
   * Stores a sealed credential as the account's active link: a new link, or again after an unlink or a refusal. Answers
   * undefined and writes nothing while a link is active or being revoked.
   */
  async saveLink(walletAccountId: string, sealed: Buffer, keyId: string): Promise<LinkView | undefined> {
    const [row] = await this.db.query(
      `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id", "linked_at", "updated_at",
         "next_sync_at", "failures", "last_error")
       VALUES ($1, 'active', $2, $3, now(), now(), now(), 0, NULL)
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "state" = 'active', "credential" = EXCLUDED."credential",
         "key_id" = EXCLUDED."key_id", "linked_at" = now(), "updated_at" = now(), "next_sync_at" = now(),
         "failures" = 0, "last_error" = NULL
       WHERE "dfx_link"."state" IN ('refused', 'revoked')
       RETURNING "state", "linked_at", NULL::timestamptz AS "last_sync_at", NULL::text AS "last_error"`,
      [walletAccountId, sealed, keyId],
    );
    return row ? view(row) : undefined;
  }

  /** Marks an active link for revocation; the sync service revokes the credential and deletes it with the DFX rows. */
  async unlink(walletAccountId: string): Promise<void> {
    await this.db.query(
      `UPDATE "dfx_link" SET "state" = 'revoking', "updated_at" = now(), "next_sync_at" = now(), "failures" = 0,
         "last_error" = NULL
       WHERE "wallet_account_id" = $1 AND "state" = 'active'`,
      [walletAccountId],
    );
  }

  /**
   * One page of the account's history, newest first, after the cursor; `limit + 1` rows tell whether more follow. Each
   * entry comes with the parts of its detail that name assets (`networkParts`, same index), which the network policy
   * of the list needs (README.md, "Wallet networks") and the list itself does not answer.
   */
  async page(
    walletAccountId: string,
    cursor: HistoryCursor | null,
    limit: number,
  ): Promise<{ entries: HistoryEntry[]; networkParts: HistoryNetworkParts[]; matchedAt: string | null }> {
    const page = `($2::timestamptz IS NULL OR ("time", "id") < ($2::timestamptz, $3::text))
       ORDER BY "time" DESC, "id" DESC LIMIT $4`;
    const rows: {
      entry: HistoryEntry;
      rates: HistoryNetworkParts['rates'] | null;
      fees: HistoryNetworkParts['fees'] | null;
      chainTransactions: HistoryNetworkParts['chainTransactions'] | null;
      spark: { method?: unknown } | null;
    }[] = await this.db.query(
      `SELECT "entry", "detail"->'rates' AS "rates", "detail"->'fees' AS "fees",
              "detail"->'chainTransactions' AS "chainTransactions", "detail"->'spark' AS "spark"
       FROM ${this.history(page)} WHERE "wallet_account_id" = $1 AND ${page}`,
      [walletAccountId, cursor?.time ?? null, cursor?.id ?? null, limit],
    );
    const [state]: { matched_at: Date | null }[] = await this.db.query(
      `SELECT "matched_at" FROM "wallet_history_state" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    return {
      entries: rows.map((row) => row.entry),
      networkParts: rows.map((row) => ({
        rates: Array.isArray(row.rates) ? row.rates : [],
        fees: Array.isArray(row.fees) ? row.fees : [],
        chainTransactions: Array.isArray(row.chainTransactions) ? row.chainTransactions : [],
        spark: row.spark && typeof row.spark === 'object' ? row.spark : null,
      })),
      matchedAt: state?.matched_at?.toISOString() ?? null,
    };
  }

  async entry(walletAccountId: string, id: string): Promise<(HistoryEntry & HistoryDetail) | undefined> {
    // (The list reads only the parts of the detail its network policy needs, `page`; this route answers all of it.)
    const [row] = await this.db.query(
      `SELECT "entry", "detail" FROM ${this.history()} WHERE "wallet_account_id" = $1 AND "id" = $2`,
      [walletAccountId, id],
    );
    return row ? { ...(row.entry as HistoryEntry), ...(row.detail as HistoryDetail) } : undefined;
  }
}
