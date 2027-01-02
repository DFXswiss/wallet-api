import { WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import type { Queryable } from '../database';
import {
  StoredAttempt,
  WAYSTONE_RUN_LOCK,
  WaystoneUtxo,
  forgetScanOf,
  forgetScannedScripts,
  queuedAttempts,
  recordScannedScripts,
  recordUtxoScan,
  storeNodeState,
  storeUtxos,
  tryRunLock,
} from './waystone-store';

/** The advisory lock of one run of the shared mode: two sync processes never scan or submit at the same time. */
export const WAYSTONE_SHARED_LOCK = WAYSTONE_RUN_LOCK;

/** Rows of one table one run hands to the submission queue for the first time at most, and those it looks up. */
export const SHARED_SUBMIT_BATCH = 10;

/** A queued payment of the shared mode, with its submissions. */
export type SharedPayment = {
  id: string;
  txid: string;
  signed_tx: string;
  attempt_height: number | null;
  submitted_at: Date | null;
  submit_count: number;
};

/**
 * The queued rows of a table (`only`: a further condition) in the submission slots of a run. Those never submitted and
 * those the queue already had have `SHARED_SUBMIT_BATCH` slots each, so neither holds the other back: not the next try of
 * a row the queue gave no clear answer for, and not a submitted row the queue has lost. Within each the least recently
 * answered comes first (never asked before any other), oldest first among equals, so a row that is stuck in one answer
 * goes to the back after it. They take turns, so a run that ends early got on with both. With `all` (after a new block)
 * every row the queue has. Beside the slots the rows of the ids `owed`, for which the queue still owes an answer.
 */
export function submissionSlots(
  tx: Queryable,
  table: 'waystone_payment' | 'waystone_grant',
  all: boolean,
  owed: readonly string[],
  only = '',
): Promise<SharedPayment[]> {
  return tx.query<SharedPayment>(
    `SELECT "id", "txid", "signed_tx", "attempt_height", "submitted_at", "submit_count" FROM (
       SELECT "id", "txid", "signed_tx", "attempt_height", "submitted_at", "submit_count", row_number() OVER (
           PARTITION BY "submitted_at" IS NULL ORDER BY "queue_checked_at" NULLS FIRST, "created_at", "id") AS "turn"
         FROM "${table}" WHERE "status" = 'queued' AND "rules_version" = $2 ${only}) AS "slot"
      WHERE "turn" <= $1 OR ($3::boolean AND "submitted_at" IS NOT NULL) OR "id" = ANY($4::uuid[])
      ORDER BY "turn", "submitted_at" IS NOT NULL`,
    [SHARED_SUBMIT_BATCH, WAYSTONE_RULES_VERSION, all, owed],
  );
}

export type StoredBlock = { height: number; hash: string };

/** Counts a submission of a queued row; the first attempt keeps its block, height and hash together. */
export async function recordSubmission(
  tx: Queryable,
  table: 'waystone_payment' | 'waystone_grant',
  id: string,
  tip: StoredBlock,
): Promise<void> {
  await tx.query(
    `UPDATE "${table}" SET "submitted_at" = now(), "submit_count" = "submit_count" + 1,
       "attempt_hash" = CASE WHEN "attempt_height" IS NULL THEN $3 ELSE "attempt_hash" END,
       "attempt_height" = COALESCE("attempt_height", $2), "updated_at" = now()
      WHERE "id" = $1 AND "status" = 'queued'`,
    [id, tip.height, tip.hash],
  );
}

/** The status of a row the producer refused, by table. */
const REFUSED = { waystone_payment: 'rejected', waystone_grant: 'failed' } as const;

/**
 * Confirms the refused rows whose transaction is in a block of the best chain after all: the chain went back to a block
 * it had left when the producer refused the transaction. A block is the proof, the refusal was one for another chain.
 * Answers their ids.
 */
export async function confirmRefused(
  tx: Queryable,
  table: keyof typeof REFUSED,
  txids: readonly string[],
  block: StoredBlock,
): Promise<string[]> {
  const rows = await tx.query<{ id: string }>(
    `UPDATE "${table}" SET "status" = 'confirmed', "block_hash" = $2, "height" = $3, "reason" = NULL, "updated_at" = now()
      WHERE "status" = '${REFUSED[table]}' AND "txid" = ANY($1) AND "rules_version" = $4 RETURNING "id"`,
    [txids, block.hash, block.height, WAYSTONE_RULES_VERSION],
  );
  return rows.map((row) => row.id);
}

/**
 * The rows of the shared mode (migration `1799250000000-WaystoneSharedMode`), read and written by the sync service in
 * the one transaction of a run, which holds the advisory lock `WAYSTONE_SHARED_LOCK`. Every statement names the rules
 * generation (docs/waystone-rules.md, "Generations"): the payments, blocks and outputs of an earlier chain are never
 * queued, rolled back, submitted or removed by the chain of this one, whatever its heights.
 */
export class WaystoneSharedStore {
  constructor(private readonly tx: Queryable) {}

  /** Takes the lock of the run for the transaction, or answers false when another run holds it. */
  tryLock(): Promise<boolean> {
    return tryRunLock(this.tx);
  }

  /** The highest scanned block, or undefined before the first scan. */
  async tip(): Promise<StoredBlock | undefined> {
    const [row] = await this.tx.query<StoredBlock>(
      `SELECT "height", "hash" FROM "waystone_chain_block" WHERE "rules_version" = $1 ORDER BY "height" DESC LIMIT 1`,
      [WAYSTONE_RULES_VERSION],
    );
    return row;
  }

  /** The scanned blocks, highest first. */
  blocks(): Promise<StoredBlock[]> {
    return this.tx.query<StoredBlock>(
      `SELECT "height", "hash" FROM "waystone_chain_block" WHERE "rules_version" = $1 ORDER BY "height" DESC`,
      [WAYSTONE_RULES_VERSION],
    );
  }

  async addBlock(height: number, hash: string): Promise<void> {
    await this.tx.query(`INSERT INTO "waystone_chain_block" ("height", "hash", "rules_version") VALUES ($1, $2, $3)`, [
      height,
      hash,
      WAYSTONE_RULES_VERSION,
    ]);
  }

  /** Forgets the scanned blocks below `height`; their payments stay confirmed. */
  async pruneBelow(height: number): Promise<void> {
    await this.tx.query(`DELETE FROM "waystone_chain_block" WHERE "height" < $1 AND "rules_version" = $2`, [
      height,
      WAYSTONE_RULES_VERSION,
    ]);
  }

  /**
   * A reorg: removes the scanned blocks above `height` and queues the payments confirmed in them again. Answers the
   * ids of those payments.
   */
  async rollbackAbove(height: number): Promise<string[]> {
    const above = [height, WAYSTONE_RULES_VERSION];
    await this.tx.query(`DELETE FROM "waystone_chain_block" WHERE "height" > $1 AND "rules_version" = $2`, above);
    await this.tx.query(`DELETE FROM "waystone_incoming" WHERE "height" > $1 AND "rules_version" = $2`, above);
    const rows = await this.tx.query<{ id: string }>(
      `UPDATE "waystone_payment" SET "status" = 'queued', "block_hash" = NULL, "height" = NULL, "updated_at" = now()
        WHERE "status" = 'confirmed' AND "height" > $1 AND "rules_version" = $2 RETURNING "id"`,
      above,
    );
    return rows.map((row) => row.id).sort();
  }

  /** The txids of every queued payment, with their ids. */
  async queuedTxids(): Promise<Map<string, string>> {
    const rows = await this.tx.query<{ id: string; txid: string }>(
      `SELECT "id", "txid" FROM "waystone_payment" WHERE "status" = 'queued' AND "rules_version" = $1`,
      [WAYSTONE_RULES_VERSION],
    );
    return new Map(rows.map((row) => [row.txid, row.id]));
  }

  /** The scanned tips before the first submissions of the queued payments. */
  attempts(): Promise<StoredAttempt[]> {
    return queuedAttempts(this.tx, 'waystone_payment');
  }

  /** The queued payments of the run's submission slots, and those of `owed` (`submissionSlots`). */
  queuedPayments(all: boolean, owed: readonly string[]): Promise<SharedPayment[]> {
    return submissionSlots(this.tx, 'waystone_payment', all, owed);
  }

  /** Records that the queue answered for the payment (a submission, a lookup or a refusal) in this run. */
  async queueChecked(id: string): Promise<void> {
    await this.tx.query(`UPDATE "waystone_payment" SET "queue_checked_at" = now() WHERE "id" = $1`, [id]);
  }

  /** Confirms a queued payment by the block that holds it. */
  async confirmed(id: string, blockHash: string, height: number): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_payment" SET "status" = 'confirmed', "block_hash" = $2, "height" = $3, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, blockHash, height],
    );
  }

  /** Confirms the rejected payments a block of the best chain holds after all. */
  confirmedAfterAll(txids: readonly string[], block: StoredBlock): Promise<string[]> {
    return confirmRefused(this.tx, 'waystone_payment', txids, block);
  }

  async rejected(id: string, reason: string): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_payment" SET "status" = 'rejected', "reason" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, reason],
    );
  }

  /** Records a submission of the payment's signed transaction (the first one also the block scanned last before it). */
  async submitted(id: string, tip: StoredBlock): Promise<void> {
    await recordSubmission(this.tx, 'waystone_payment', id, tip);
  }

  /** The shared network has no faucet: queued requests (of an earlier isolated mode) fail with the reason. */
  async failQueuedFaucetRequests(reason: string): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_faucet_request" SET "status" = 'failed', "reason" = $1, "updated_at" = now()
        WHERE "status" = 'queued' AND "rules_version" = $2`,
      [reason, WAYSTONE_RULES_VERSION],
    );
  }

  /** Records an output to a live address in a scanned block of the best chain (once per outpoint). */
  async addIncoming(output: {
    txid: string;
    vout: number;
    scriptPubKey: string;
    amountSats: number;
    blockHash: string;
    height: number;
  }): Promise<void> {
    await this.tx.query(
      `INSERT INTO "waystone_incoming" ("txid", "vout", "script_pubkey", "amount_sats", "block_hash", "height",
         "rules_version")
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT ("rules_version", "txid", "vout") DO NOTHING`,
      [
        output.txid,
        output.vout,
        output.scriptPubKey,
        output.amountSats,
        output.blockHash,
        output.height,
        WAYSTONE_RULES_VERSION,
      ],
    );
  }

  async liveScripts(): Promise<string[]> {
    const rows = await this.tx.query<{ script_pubkey: string }>(
      `SELECT DISTINCT "script_pubkey" FROM "waystone_live_address" WHERE "rules_version" = $1 ORDER BY "script_pubkey"`,
      [WAYSTONE_RULES_VERSION],
    );
    return rows.map((row) => row.script_pubkey);
  }

  /** Those of the scripts that belong to a live address of this generation. */
  async liveAmong(scripts: readonly string[]): Promise<string[]> {
    const rows = await this.tx.query<{ script_pubkey: string }>(
      `SELECT DISTINCT "script_pubkey" FROM "waystone_live_address"
        WHERE "rules_version" = $1 AND "script_pubkey" = ANY($2) ORDER BY "script_pubkey"`,
      [WAYSTONE_RULES_VERSION, scripts],
    );
    return rows.map((row) => row.script_pubkey);
  }

  /**
   * Replaces the stored UTXOs with the ones of the last scan (the node's best chain), in the run's transaction; with
   * `scripts` only those of these scripts, and the others stay as they are.
   */
  async replaceUtxos(utxos: readonly WaystoneUtxo[], scripts?: readonly string[]): Promise<void> {
    await storeUtxos(this.tx, utxos, scripts);
  }

  /**
   * Records that the stored outputs of `scripts` are those a scan of them just answered (`recordScannedScripts`): the
   * proof wallet-api needs for a current balance. After a scan of all live addresses (`all`) the proofs of registrations
   * that are gone are removed first.
   */
  async scanned(scripts: readonly string[], all: boolean): Promise<void> {
    if (all) {
      await forgetScannedScripts(this.tx);
    }
    await recordScannedScripts(this.tx, scripts);
  }

  /** Takes the proof from the addresses of `scripts`, which a scan left out (`forgetScanOf`). */
  unscanned(scripts: readonly string[]): Promise<void> {
    return forgetScanOf(this.tx, scripts);
  }

  /**
   * Removes the stored UTXOs of this generation whose script is no live address of it any more. A scan of all live
   * addresses does that by itself; one that left an address out replaces only what it read.
   */
  async forgetUtxos(): Promise<void> {
    await this.tx.query(
      `DELETE FROM "waystone_utxo" u WHERE u."rules_version" = $1 AND NOT EXISTS (
         SELECT 1 FROM "waystone_live_address" a
          WHERE a."script_pubkey" = u."script_pubkey" AND a."rules_version" = $1)`,
      [WAYSTONE_RULES_VERSION],
    );
  }

  /** Records how the scan of all live addresses ended (`recordUtxoScan`), with everything else of the run. */
  utxosScanned(missed: string | null): Promise<void> {
    return recordUtxoScan(this.tx, missed);
  }

  /**
   * Records the node as usable at `height`, at which its outputs were scanned, in the transaction that stores them. A run
   * that stored no outputs passes null: the height stays the one of the stored outputs.
   */
  async nodeUsable(height: number | null): Promise<void> {
    await storeNodeState(this.tx, 'ok', height, null);
  }
}
