import { WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import type { Queryable } from '../database';
import type { GrantReserve, ReserveOutput, SignedGrant } from './waystone-grant-reserve';
import { SharedPayment, StoredBlock, confirmRefused, recordSubmission, submissionSlots } from './waystone-shared-store';
import { StoredAttempt, queuedAttempts } from './waystone-store';

/** A pending grant: the stable live address of its registration, which is never replaced, not signed yet. */
export type PendingGrant = { id: string; script_pubkey: string };

/** The newest confirmed grants whose change `ownChange` looks at. */
export const OWN_CHANGE_GRANTS = 200;

/** Change of a confirmed grant: the height of the block it is in, and whether a queued grant spends it. */
export type OwnChange = ReserveOutput & { height: number; held: boolean };

/** The reason of a pending grant whose account was deleted before it was signed. */
export const GRANT_ACCOUNT_DELETED = 'the account was deleted before the grant was signed';

/** What a refused grant was signed from: see `signedFrom`. */
export type SignedFrom = StoredAttempt & { outpoints: string[]; script: string; renewable: boolean };

/**
 * An input row `i` of the grant `g` that its current transaction spends: no earlier one does. The transactions of a grant
 * never share an input (`heirsOf`), so what an earlier one spends is no input of the current one.
 */
const CURRENT_INPUT = `NOT EXISTS (SELECT 1 FROM "waystone_grant_earlier" e
           WHERE e."grant_id" = g."id" AND e."txid" <> g."txid" AND i."txid" || ':' || i."vout" = ANY(e."inputs"))`;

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

  /**
   * The reserve outputs the current transactions of the queued and confirmed grants spend: never spent again. What only an
   * earlier transaction of a grant spends is free: nobody hands that one out any more, and another grant that spends the
   * same output can only keep it out of the chain.
   */
  async lockedOutpoints(): Promise<Set<string>> {
    const rows = await this.tx.query<{ txid: string; vout: number }>(
      `SELECT i."txid", i."vout" FROM "waystone_grant_input" i JOIN "waystone_grant" g ON g."id" = i."grant_id"
        WHERE g."status" IN ('queued', 'confirmed') AND g."rules_version" = $1 AND ${CURRENT_INPUT}`,
      [WAYSTONE_RULES_VERSION],
    );
    return new Set(rows.map((row) => `${row.txid}:${row.vout}`));
  }

  /**
   * The change of the `OWN_CHANGE_GRANTS` newest confirmed grants that no confirmed grant has spent, from the stored rows
   * alone: each grant is in a block of the scanned chain. An output a grant named that was refused is left out as well.
   * The rows know nothing of a transaction that is no grant: whether the operator spent an output meanwhile, only the
   * blocks since its height tell (`ChainSpends`).
   */
  async ownChange(reserve: GrantReserve): Promise<OwnChange[]> {
    const grants = await this.tx.query<{ txid: string; signed_tx: string; height: number }>(
      `SELECT "txid", "signed_tx", "height" FROM "waystone_grant" WHERE "status" = 'confirmed' AND "rules_version" = $1
        ORDER BY "height" DESC, "id" LIMIT $2`,
      [WAYSTONE_RULES_VERSION, OWN_CHANGE_GRANTS],
    );
    const inputs = await this.tx.query<{ txid: string; vout: number; held: boolean }>(
      `SELECT i."txid", i."vout", bool_and(g."status" = 'queued') AS "held"
         FROM "waystone_grant_input" i JOIN "waystone_grant" g ON g."id" = i."grant_id"
        WHERE i."txid" = ANY($1) AND g."rules_version" = $2 AND ${CURRENT_INPUT} GROUP BY i."txid", i."vout"`,
      [grants.map((grant) => grant.txid), WAYSTONE_RULES_VERSION],
    );
    const held = new Map(inputs.map((input) => [`${input.txid}:${input.vout}`, input.held]));
    return grants.flatMap(({ txid, signed_tx, height }) =>
      reserve
        .changeOf(txid, signed_tx)
        .filter((output) => held.get(`${txid}:${output.vout}`) !== false)
        .map((output) => ({ ...output, height, held: held.has(`${txid}:${output.vout}`) })),
    );
  }

  /**
   * The outputs the current transaction of a grant spends, the script it pays, the block scanned last when the grant was
   * signed first, up to which no output of any of its transactions was spent, and whether it may be signed anew
   * (`replaced`): its account is still there, and its transaction is none a block brought back (`confirmedByEarlier`),
   * because then an output of the one that replaced it may be unspent beside it.
   */
  async signedFrom(id: string): Promise<SignedFrom> {
    const rows = await this.tx.query<
      StoredAttempt & { txid: string; vout: number; script: string; renewable: boolean }
    >(
      `SELECT i."txid", i."vout", g."attempt_height", g."attempt_hash", g."script_pubkey" AS "script",
           g."wallet_account_id" IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM "waystone_grant_earlier" b WHERE b."txid" = g."txid") AS "renewable"
         FROM "waystone_grant_input" i JOIN "waystone_grant" g ON g."id" = i."grant_id"
        WHERE g."id" = $1 AND ${CURRENT_INPUT}`,
      [id],
    );
    const [{ attempt_height, attempt_hash, script, renewable }] = rows;
    return {
      outpoints: rows.map((row) => `${row.txid}:${row.vout}`),
      attempt_height,
      attempt_hash,
      script,
      renewable,
    };
  }

  /** Keeps the current transaction of a grant among its earlier ones, for good. */
  private async keep(id: string): Promise<void> {
    await this.tx.query(
      `INSERT INTO "waystone_grant_earlier" ("txid", "grant_id", "signed_tx", "inputs")
       SELECT g."txid", g."id", g."signed_tx", ARRAY(SELECT i."txid" || ':' || i."vout" FROM "waystone_grant_input" i
           WHERE i."grant_id" = g."id" AND ${CURRENT_INPUT})
         FROM "waystone_grant" g WHERE g."id" = $1
       ON CONFLICT DO NOTHING`,
      [id],
    );
  }

  private async spends(id: string, inputs: readonly ReserveOutput[]): Promise<void> {
    for (const input of inputs) {
      await this.tx.query(
        `INSERT INTO "waystone_grant_input" ("grant_id", "txid", "vout", "amount_sats") VALUES ($1, $2, $3, $4)`,
        [id, input.txid, input.vout, input.amountSats],
      );
    }
  }

  /**
   * Gives a queued grant whose transaction another one excludes from the chain a new transaction; the caller has proven
   * that no chain can hold both (`heirsOf`). The old one stays recorded (`confirmedByEarlier`), and so does the block of
   * the first signing, from which the scan looks for either of them.
   */
  async replaced(id: string, grant: SignedGrant, inputs: readonly ReserveOutput[]): Promise<void> {
    await this.keep(id);
    await this.tx.query(
      `UPDATE "waystone_grant" SET "txid" = $2, "signed_tx" = $3, "fee_sats" = $4, "signed_at" = now(),
         "submitted_at" = NULL, "submit_count" = 0, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, grant.txid, grant.hex, grant.feeSats],
    );
    await this.spends(id, inputs);
  }

  /**
   * Confirms the grants a block of the best chain pays by an earlier transaction: a reorg removed the one that excluded
   * it. That one is the transaction of the grant again, and the one it had is kept among the earlier ones in its place.
   * Answers their ids.
   */
  async confirmedByEarlier(txids: readonly string[], block: StoredBlock): Promise<string[]> {
    const rows = await this.tx.query<{ txid: string; id: string; signed_tx: string }>(
      `SELECT e."txid", e."signed_tx", g."id" FROM "waystone_grant_earlier" e JOIN "waystone_grant" g ON g."id" = e."grant_id"
        WHERE e."txid" = ANY($1) AND g."status" <> 'confirmed' AND g."rules_version" = $2`,
      [txids, WAYSTONE_RULES_VERSION],
    );
    for (const { txid, id, signed_tx } of rows) {
      await this.keep(id);
      // The fee of the earlier transaction is not recorded.
      await this.tx.query(
        `UPDATE "waystone_grant" SET "status" = 'confirmed', "txid" = $2, "signed_tx" = $3, "fee_sats" = NULL,
           "block_hash" = $4, "height" = $5, "reason" = NULL, "updated_at" = now() WHERE "id" = $1`,
        [id, txid, signed_tx, block.hash, block.height],
      );
    }
    return rows.map((row) => row.id);
  }

  /**
   * Records the signed transaction of a pending grant and the reserve outputs it spends; from now on the grant pays
   * exactly this transaction, unless the chain excludes it (`replaced`). Answers false (and records nothing) when the grant is no longer pending to that script.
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
    await this.spends(id, inputs);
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
   * The queued grants of the run's submission slots, as for the payments (`submissionSlots`): only grants whose signature
   * an earlier transaction committed (`signed_at` before the start of this one; `now()` is the start of the
   * transaction, and a grant signed in it has exactly that time). So only bytes that are stored for good ever reach the
   * producer: when this run rolls back after a submission, the grant is still `queued` with the identical
   * transaction, never signed again with other inputs (which could pay the account twice) unless no chain can hold both
   * (`replaced`). `all` and `owed` as for the payments.
   */
  queued(all: boolean, owed: readonly string[]): Promise<SharedPayment[]> {
    return submissionSlots(this.tx, 'waystone_grant', all, owed, 'AND "signed_at" < now()');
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
