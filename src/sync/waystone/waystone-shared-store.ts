import { WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import type { Queryable } from '../database';
import {
  StoredAttempt,
  WAYSTONE_RUN_LOCK,
  WaystoneUtxo,
  queuedAttempts,
  storeNodeState,
  storeUtxos,
  tryRunLock,
} from './waystone-store';

/** The advisory lock of one run of the shared mode: two sync processes never scan or submit at the same time. */
export const WAYSTONE_SHARED_LOCK = WAYSTONE_RUN_LOCK;

/** Payments one run hands to the submission queue at most. */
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

/** The rows without the first submissions beyond `SHARED_SUBMIT_BATCH`, in their order. */
export function firstSubmissionsBounded(rows: readonly SharedPayment[]): SharedPayment[] {
  let first = 0;
  return rows.filter((row) => row.submitted_at !== null || ++first <= SHARED_SUBMIT_BATCH);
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

  /**
   * The queued payments of the run's submission slots: never submitted first, so the next try of one the queue gave no
   * clear answer for never waits behind those it has; then the least recently answered by the queue (never asked before
   * any other), oldest first among equals. A payment the queue keeps answering the same way (for example `mined` in a block
   * that left the best chain) goes to the back after each answer, so it never holds back newer payments. With `all`
   * (after a new block) every payment the queue has, and of those never submitted as many as one run has slots.
   */
  async queuedPayments(all: boolean): Promise<SharedPayment[]> {
    const rows = await this.tx.query<SharedPayment>(
      `SELECT "id", "txid", "signed_tx", "attempt_height", "submitted_at", "submit_count" FROM "waystone_payment"
        WHERE "status" = 'queued' AND "rules_version" = $2
        ORDER BY "submitted_at" IS NOT NULL, "queue_checked_at" NULLS FIRST, "created_at", "id" LIMIT $1`,
      [all ? null : SHARED_SUBMIT_BATCH, WAYSTONE_RULES_VERSION],
    );
    return firstSubmissionsBounded(rows);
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
   * Records the node as usable at `height`, at which its outputs were scanned, in the transaction that stores them. A run
   * that stored no outputs passes null: the height stays the one of the stored outputs.
   */
  async nodeUsable(height: number | null): Promise<void> {
    await storeNodeState(this.tx, 'ok', height, null);
  }
}
