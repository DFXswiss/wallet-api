import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { HistoryDetail, HistoryEntry } from './history-entry';

export type LinkState = 'none' | 'active' | 'revoking' | 'refused' | 'revoked';

export type LinkView = {
  state: LinkState;
  linkedAt: string | null;
  lastSyncAt: string | null;
  /** A short code of the last failure of the sync service (`credential-refused`, `unreachable`, ...), or null. */
  lastError: string | null;
};

export type HistoryCursor = { time: string; id: string };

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
  constructor(@Inject(DataSource) private readonly db: DataSource) {}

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

  /** One page of the account's history, newest first, after the cursor; `limit + 1` rows tell whether more follow. */
  async page(
    walletAccountId: string,
    cursor: HistoryCursor | null,
    limit: number,
  ): Promise<{ entries: HistoryEntry[]; matchedAt: string | null }> {
    const rows: { entry: HistoryEntry }[] = await this.db.query(
      `SELECT "entry" FROM "wallet_history_entry"
       WHERE "wallet_account_id" = $1 AND ($2::timestamptz IS NULL OR ("time", "id") < ($2::timestamptz, $3::text))
       ORDER BY "time" DESC, "id" DESC LIMIT $4`,
      [walletAccountId, cursor?.time ?? null, cursor?.id ?? null, limit],
    );
    const [state]: { matched_at: Date | null }[] = await this.db.query(
      `SELECT "matched_at" FROM "wallet_history_state" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    return {
      entries: rows.map((row) => row.entry),
      matchedAt: state?.matched_at?.toISOString() ?? null,
    };
  }

  async entry(walletAccountId: string, id: string): Promise<(HistoryEntry & HistoryDetail) | undefined> {
    const [row] = await this.db.query(
      `SELECT "entry", "detail" FROM "wallet_history_entry" WHERE "wallet_account_id" = $1 AND "id" = $2`,
      [walletAccountId, id],
    );
    return row ? { ...(row.entry as HistoryEntry), ...(row.detail as HistoryDetail) } : undefined;
  }
}
