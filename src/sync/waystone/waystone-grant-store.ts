import { WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import type { Queryable } from '../database';
import type { ReserveOutput, SignedGrant } from './waystone-grant-reserve';
import {
  SHARED_SUBMIT_BATCH,
  SharedPayment,
  StoredBlock,
  confirmRefused,
  firstSubmissionsBounded,
  recordSubmission,
} from './waystone-shared-store';
import { StoredAttempt, queuedAttempts } from './waystone-store';

/** A pending grant: the stable live address of its registration, which is never replaced, not signed yet. */
export type PendingGrant = { id: string; script_pubkey: string };

/** The reason of a pending grant whose account was deleted before it was signed. */
export const GRANT_ACCOUNT_DELETED = 'the account was deleted before the grant was signed';

/**
 * The welcome grants of the shared mode (migration `1799270000000-WaystoneWelcomeGrant`), read and written by the sync
 * service in the one transaction of a run, which holds the advisory lock of the shared mode. Every write names the
 * status it leaves, so a row never moves twice or backwards by accident, and every read that chooses rows names the
 * rules generation (docs/waystone-rules.md, "Generations"): a grant of an earlier chain is never signed, submitted or
 * queued again. Only the hourly budget counts the grants of every generation.
 */
export class WaystoneGrantStore {
  constructor(private readonly tx: Queryable) {}

  /** A pending grant of a deleted account is never signed: it fails. */
  async failOrphans(): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_grant" SET "status" = 'failed', "reason" = $1, "updated_at" = now()
        WHERE "status" = 'pending' AND "wallet_account_id" IS NULL AND "rules_version" = $2`,
      [GRANT_ACCOUNT_DELETED, WAYSTONE_RULES_VERSION],
    );
  }

  /**
   * The oldest pending grants, locked for the run's transaction. wallet-api never changes a grant (it may only insert
   * one, to an address it never replaces afterwards), so the lock only keeps two processes from signing the same row,
   * besides the run's advisory lock.
   */
  pending(limit: number): Promise<PendingGrant[]> {
    return this.tx.query<PendingGrant>(
      `SELECT "id", "script_pubkey" FROM "waystone_grant"
        WHERE "status" = 'pending' AND "wallet_account_id" IS NOT NULL AND "rules_version" = $2
        ORDER BY "created_at", "id" LIMIT $1 FOR UPDATE`,
      [limit, WAYSTONE_RULES_VERSION],
    );
  }

  /** The ids of every grant that is not settled yet: pending ones of an account, and queued ones. */
  async openIds(): Promise<string[]> {
    const rows = await this.tx.query<{ id: string }>(
      `SELECT "id" FROM "waystone_grant" WHERE "rules_version" = $1
          AND ("status" = 'queued' OR ("status" = 'pending' AND "wallet_account_id" IS NOT NULL))`,
      [WAYSTONE_RULES_VERSION],
    );
    return rows.map((row) => row.id);
  }

  /** Grants signed since `secondsAgo` (the hourly budget of the reserve). */
  async signedWithin(secondsAgo: number): Promise<number> {
    const [row] = await this.tx.query<{ n: number }>(
      `SELECT count(*)::int AS "n" FROM "waystone_grant" WHERE "signed_at" > now() - make_interval(secs => $1)`,
      [secondsAgo],
    );
    return row.n;
  }

  /** Milliseconds until fewer than `limit` grants were signed within `seconds`; 0 when it is so now. */
  budgetFreeIn(limit: number, seconds: number): Promise<number> {
    return this.freeIn([seconds, limit - 1]);
  }

  /** Milliseconds until `openWithin` counts fewer than `limit` grants although no block comes; 0 when it is so now. */
  openFreeIn(limit: number, seconds: number): Promise<number> {
    return this.freeIn(
      [seconds, limit - 1, WAYSTONE_RULES_VERSION],
      `AND "status" = 'queued' AND "rules_version" = $3`,
    );
  }

  private async freeIn(params: number[], only = ''): Promise<number> {
    const [row] = await this.tx.query<{ ms: number }>(
      `SELECT greatest(0, ceil(extract(epoch FROM "signed_at" + make_interval(secs => $1) - clock_timestamp()) * 1000))::int
           AS "ms" FROM "waystone_grant" WHERE "signed_at" IS NOT NULL ${only}
        ORDER BY "signed_at" DESC OFFSET $2 LIMIT 1`,
      params,
    );
    return row?.ms ?? 0;
  }

  /** Grants signed since `secondsAgo` that no block holds yet: they wait in the producer's queue or go there next. */
  async openWithin(secondsAgo: number): Promise<number> {
    const [row] = await this.tx.query<{ n: number }>(
      `SELECT count(*)::int AS "n" FROM "waystone_grant"
        WHERE "rules_version" = $2 AND "status" = 'queued' AND "signed_at" > now() - make_interval(secs => $1)`,
      [secondsAgo, WAYSTONE_RULES_VERSION],
    );
    return row.n;
  }

  /** The reserve outputs of grants whose transaction may still be (or is) in a block: never spent again. */
  async lockedOutpoints(): Promise<Set<string>> {
    const rows = await this.tx.query<{ txid: string; vout: number }>(
      `SELECT i."txid", i."vout" FROM "waystone_grant_input" i JOIN "waystone_grant" g ON g."id" = i."grant_id"
        WHERE g."status" IN ('queued', 'confirmed') AND g."rules_version" = $1`,
      [WAYSTONE_RULES_VERSION],
    );
    return new Set(rows.map((row) => `${row.txid}:${row.vout}`));
  }

  /**
   * Records the signed transaction of a pending grant and the reserve outputs it spends; from now on the grant pays
   * exactly this transaction. Answers false (and records nothing) when the grant is no longer pending to that script.
   */
  async signed(
    id: string,
    scriptPubKey: string,
    grant: SignedGrant,
    inputs: readonly ReserveOutput[],
    tip: StoredBlock,
  ): Promise<boolean> {
    // The attempt is the block scanned last when it was signed, so the scan looks for it in every block that came after
    // that one, also after a restart without scanned blocks; it can be in no block below.
    const rows = await this.tx.query<{ id: string }>(
      `UPDATE "waystone_grant" SET "status" = 'queued', "txid" = $3, "signed_tx" = $4, "fee_sats" = $5,
         "attempt_height" = $6, "attempt_hash" = $7, "signed_at" = now(), "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'pending' AND "script_pubkey" = $2 RETURNING "id"`,
      [id, scriptPubKey, grant.txid, grant.hex, grant.feeSats, tip.height, tip.hash],
    );
    if (rows.length === 0) {
      return false;
    }
    for (const input of inputs) {
      await this.tx.query(
        `INSERT INTO "waystone_grant_input" ("grant_id", "txid", "vout", "amount_sats") VALUES ($1, $2, $3, $4)`,
        [id, input.txid, input.vout, input.amountSats],
      );
    }
    return true;
  }

  /** The txids of every queued grant, with their ids. */
  async queuedTxids(): Promise<Map<string, string>> {
    const rows = await this.tx.query<{ id: string; txid: string }>(
      `SELECT "id", "txid" FROM "waystone_grant" WHERE "status" = 'queued' AND "rules_version" = $1`,
      [WAYSTONE_RULES_VERSION],
    );
    return new Map(rows.map((row) => [row.txid, row.id]));
  }

  /** The scanned tips the queued grants were signed at. */
  attempts(): Promise<StoredAttempt[]> {
    return queuedAttempts(this.tx, 'waystone_grant');
  }

  /**
   * The queued grants of the run's submission slots, in the order of the payments' slots: only grants whose signature
   * an earlier transaction committed (`signed_at` before the start of this one; `now()` is the start of the
   * transaction, and a grant signed in it has exactly that time). So only bytes that are stored for good ever reach the
   * producer: when this run rolls back after a submission, the grant is still `queued` with the identical
   * transaction, never signed again with other inputs (which could pay the account twice). `all` as for the payments.
   */
  async queued(all = false): Promise<SharedPayment[]> {
    const rows = await this.tx.query<SharedPayment>(
      `SELECT "id", "txid", "signed_tx", "attempt_height", "submitted_at", "submit_count" FROM "waystone_grant"
        WHERE "status" = 'queued' AND "signed_at" < now() AND "rules_version" = $2
        ORDER BY "submitted_at" IS NOT NULL, "queue_checked_at" NULLS FIRST, "created_at", "id" LIMIT $1`,
      [all ? null : SHARED_SUBMIT_BATCH, WAYSTONE_RULES_VERSION],
    );
    return firstSubmissionsBounded(rows);
  }

  async queueChecked(id: string): Promise<void> {
    await this.tx.query(`UPDATE "waystone_grant" SET "queue_checked_at" = now() WHERE "id" = $1`, [id]);
  }

  async submitted(id: string, tip: StoredBlock): Promise<void> {
    await recordSubmission(this.tx, 'waystone_grant', id, tip);
  }

  async confirmed(id: string, blockHash: string, height: number): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_grant" SET "status" = 'confirmed', "block_hash" = $2, "height" = $3, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, blockHash, height],
    );
  }

  /** Confirms the failed grants a block of the best chain holds after all; their reserve outputs are held again. */
  confirmedAfterAll(txids: readonly string[], block: StoredBlock): Promise<string[]> {
    return confirmRefused(this.tx, 'waystone_grant', txids, block);
  }

  /**
   * The producer refused the transaction for good: the grant fails and is never signed again (no second payment of
   * one grant); its reserve outputs are free again. The txid stays: a block that holds it after all confirms the grant.
   */
  async failed(id: string, reason: string): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_grant" SET "status" = 'failed', "reason" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, reason],
    );
  }

  /** A reorg: the grants confirmed above `height` are queued again (the identical transaction). Answers their ids. */
  async rollbackAbove(height: number): Promise<string[]> {
    const rows = await this.tx.query<{ id: string }>(
      `UPDATE "waystone_grant" SET "status" = 'queued', "block_hash" = NULL, "height" = NULL, "updated_at" = now()
        WHERE "status" = 'confirmed' AND "height" > $1 AND "rules_version" = $2 RETURNING "id"`,
      [height, WAYSTONE_RULES_VERSION],
    );
    return rows.map((row) => row.id).sort();
  }
}
