import type { Queryable } from '../database';
import { WaystoneUtxo, forgetScannedScripts, recordScannedScripts, recordUtxoScan, storeUtxos } from './waystone-store';

/** The advisory lock of one run of the shared mode: two sync processes never scan or submit at the same time. */
export const WAYSTONE_SHARED_LOCK = 7_249_000_002;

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

export type StoredBlock = { height: number; hash: string };

/**
 * The rows of the shared mode (migration `1799250000000-WaystoneSharedMode`), read and written by the sync service in
 * the one transaction of a run, which holds the advisory lock `WAYSTONE_SHARED_LOCK`.
 */
export class WaystoneSharedStore {
  constructor(private readonly tx: Queryable) {}

  /** Takes the lock of the run for the transaction, or answers false when another run holds it. */
  async tryLock(): Promise<boolean> {
    const [row] = await this.tx.query<{ locked: boolean }>(`SELECT pg_try_advisory_xact_lock($1) AS "locked"`, [
      WAYSTONE_SHARED_LOCK,
    ]);
    return row.locked;
  }

  /** The highest scanned block, or undefined before the first scan. */
  async tip(): Promise<StoredBlock | undefined> {
    const [row] = await this.tx.query<StoredBlock>(
      `SELECT "height", "hash" FROM "waystone_chain_block" ORDER BY "height" DESC LIMIT 1`,
    );
    return row;
  }

  /** The scanned blocks, highest first. */
  blocks(): Promise<StoredBlock[]> {
    return this.tx.query<StoredBlock>(`SELECT "height", "hash" FROM "waystone_chain_block" ORDER BY "height" DESC`);
  }

  async addBlock(height: number, hash: string): Promise<void> {
    await this.tx.query(`INSERT INTO "waystone_chain_block" ("height", "hash") VALUES ($1, $2)`, [height, hash]);
  }

  /** Forgets the scanned blocks below `height`; their payments stay confirmed. */
  async pruneBelow(height: number): Promise<void> {
    await this.tx.query(`DELETE FROM "waystone_chain_block" WHERE "height" < $1`, [height]);
  }

  /**
   * A reorg: removes the scanned blocks above `height` and queues the payments confirmed in them again. Answers the
   * ids of those payments.
   */
  async rollbackAbove(height: number): Promise<string[]> {
    await this.tx.query(`DELETE FROM "waystone_chain_block" WHERE "height" > $1`, [height]);
    await this.tx.query(`DELETE FROM "waystone_incoming" WHERE "height" > $1`, [height]);
    const rows = await this.tx.query<{ id: string }>(
      `UPDATE "waystone_payment" SET "status" = 'queued', "block_hash" = NULL, "height" = NULL, "updated_at" = now()
        WHERE "status" = 'confirmed' AND "height" > $1 RETURNING "id"`,
      [height],
    );
    return rows.map((row) => row.id).sort();
  }

  /** The txids of every queued payment, with their ids. */
  async queuedTxids(): Promise<Map<string, string>> {
    const rows = await this.tx.query<{ id: string; txid: string }>(
      `SELECT "id", "txid" FROM "waystone_payment" WHERE "status" = 'queued'`,
    );
    return new Map(rows.map((row) => [row.txid, row.id]));
  }

  /** The lowest node height before a first submission of a queued payment, or null. */
  async earliestAttempt(): Promise<number | null> {
    const [row] = await this.tx.query<{ earliest: number | null }>(
      `SELECT min("attempt_height") AS "earliest" FROM "waystone_payment" WHERE "status" = 'queued'`,
    );
    return row.earliest;
  }

  /**
   * The queued payments of the run's submission slots: never asked first, then the least recently answered by the
   * queue, oldest first among equals. A payment the queue keeps answering the same way (for example `mined` in a block
   * that left the best chain) goes to the back after each answer, so it never holds back newer payments.
   */
  queuedPayments(): Promise<SharedPayment[]> {
    return this.tx.query<SharedPayment>(
      `SELECT "id", "txid", "signed_tx", "attempt_height", "submitted_at", "submit_count" FROM "waystone_payment"
        WHERE "status" = 'queued' ORDER BY "queue_checked_at" NULLS FIRST, "created_at", "id" LIMIT $1`,
      [SHARED_SUBMIT_BATCH],
    );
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

  async rejected(id: string, reason: string): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_payment" SET "status" = 'rejected', "reason" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, reason],
    );
  }

  /** Records a submission of the payment's signed transaction (the first one also the node's height before it). */
  async submitted(id: string, height: number): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_payment" SET "submitted_at" = now(), "submit_count" = "submit_count" + 1,
         "attempt_height" = COALESCE("attempt_height", $2), "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, height],
    );
  }

  /** The shared network has no faucet: queued requests (of an earlier isolated mode) fail with the reason. */
  async failQueuedFaucetRequests(reason: string): Promise<void> {
    await this.tx.query(
      `UPDATE "waystone_faucet_request" SET "status" = 'failed', "reason" = $1, "updated_at" = now()
        WHERE "status" = 'queued'`,
      [reason],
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
      `INSERT INTO "waystone_incoming" ("txid", "vout", "script_pubkey", "amount_sats", "block_hash", "height")
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT ("txid", "vout") DO NOTHING`,
      [output.txid, output.vout, output.scriptPubKey, output.amountSats, output.blockHash, output.height],
    );
  }

  async liveScripts(): Promise<string[]> {
    const rows = await this.tx.query<{ script_pubkey: string }>(
      `SELECT DISTINCT "script_pubkey" FROM "waystone_live_address" ORDER BY "script_pubkey"`,
    );
    return rows.map((row) => row.script_pubkey);
  }

  /**
   * Replaces the stored UTXOs of `scripts` with the ones a scan of them answered (the node's best chain), and records
   * that these addresses were read (`recordScannedScripts`): the proof wallet-api needs for a current balance.
   */
  async replaceUtxos(utxos: readonly WaystoneUtxo[], scripts: readonly string[]): Promise<void> {
    await storeUtxos(this.tx, utxos, scripts);
    await recordScannedScripts(this.tx, scripts);
  }

  /**
   * Removes the stored UTXOs of scripts that are no live address any more: no scan asks for them. The proofs of
   * registrations that are gone go with them.
   */
  async forgetUtxos(): Promise<void> {
    await this.tx.query(
      `DELETE FROM "waystone_utxo" u WHERE NOT EXISTS (
         SELECT 1 FROM "waystone_live_address" a WHERE a."script_pubkey" = u."script_pubkey")`,
    );
    await forgetScannedScripts(this.tx);
  }

  /** Records how the scan of all live addresses ended (`recordUtxoScan`), with everything else of the run. */
  utxosScanned(missed: string | null): Promise<void> {
    return recordUtxoScan(this.tx, missed);
  }
}
