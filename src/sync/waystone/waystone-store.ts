import { WAYSTONE_UTXO_STATE } from '../../waystone/live/live-config';
import type { Queryable, SyncDatabase } from '../database';
import { errorText } from '../job-state.store';

/** The rows of the Waystone regtest path the sync service reads and writes, through its own role. */
export type WaystoneUtxo = {
  txid: string;
  vout: number;
  scriptPubKey: string;
  amountSats: number;
  height: number;
  coinbase: boolean;
};

/**
 * A queued faucet request; `attempt_height` is the height of the node before its payout was mined, `block_hash` the
 * block of the payout once it is known.
 */
export type QueuedFaucetRequest = {
  id: string;
  address: string;
  block_hash: string | null;
  attempt_height: number | null;
};

/** A queued payment; `attempt_height` is the height of the node before its first mining attempt. */
export type QueuedPayment = { id: string; txid: string; signed_tx: string; attempt_height: number | null };

/** Requests and payments one run works off at most. */
export const WAYSTONE_BATCH = 10;

/** UTXOs one statement of `storeUtxos` removes or inserts at most. */
export const UTXO_WRITE_BATCH = 1_000;

type UtxoRow = {
  txid: string;
  vout: number;
  script_pubkey: string;
  amount_sats: string;
  height: number;
  coinbase: boolean;
};

const sameUtxo = (row: UtxoRow, utxo: WaystoneUtxo): boolean =>
  row.script_pubkey === utxo.scriptPubKey &&
  Number(row.amount_sats) === utxo.amountSats &&
  row.height === utxo.height &&
  row.coinbase === utxo.coinbase;

const utxoBatches = <T>(rows: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(rows.length / UTXO_WRITE_BATCH) }, (_, n) =>
    rows.slice(n * UTXO_WRITE_BATCH, (n + 1) * UTXO_WRITE_BATCH),
  );

/**
 * Records in the transaction `tx` how a full scan of the live addresses ended: `missed` is null when `waystone_utxo`
 * holds what the node answered, else why it may be old. It is the row `WAYSTONE_UTXO_STATE` of `sync_job_state`, apart
 * from the state of the node, which may be fine while its scan is missed; wallet-api answers `balanceStale` from it.
 * The time is the one after the scan, not the start of the transaction, which a slow node keeps open for long.
 *
 * A write that changes whether the last scan counts as current tells every account with a live address at the commit
 * (the trigger `waystone_scan_state_changed` of the migration `1799561400000-WaystoneAddressScan`), so an open wallet
 * reloads a balance that became old, or current again, at once.
 */
export async function recordUtxoScan(tx: Queryable, missed: string | null): Promise<void> {
  await tx.query(
    `INSERT INTO "sync_job_state" ("job", "last_run_at", "last_success_at", "last_error", "last_error_at")
     VALUES ($1, clock_timestamp(), CASE WHEN $2::text IS NULL THEN clock_timestamp() END, $2,
       CASE WHEN $2::text IS NOT NULL THEN clock_timestamp() END)
     ON CONFLICT ("job") DO UPDATE SET "last_run_at" = EXCLUDED."last_run_at",
       "last_success_at" = COALESCE(EXCLUDED."last_success_at", "sync_job_state"."last_success_at"),
       "last_error" = EXCLUDED."last_error", "last_error_at" = EXCLUDED."last_error_at"`,
    [WAYSTONE_UTXO_STATE, missed === null ? null : errorText(missed)],
  );
}

/**
 * Records in the transaction `tx` that the stored outputs of `scripts` are those a scan of them just answered: the proof
 * wallet-api asks for before it answers the balance of a live address as current (the function `waystone_scan_covered`
 * of the migration `1799561400000-WaystoneAddressScan`). It is called only for the scripts whose answer is stored, so an
 * address registered after the scan chose its scripts has no proof until a later scan reads it. Only a registration
 * without a proof is written, and its account is told at the commit.
 */
export async function recordScannedScripts(tx: Queryable, scripts: readonly string[]): Promise<void> {
  if (scripts.length > 0) {
    await tx.query(`SELECT "waystone_scan_covered"($1::text[]) AS "covered"`, [scripts]);
  }
}

/** Removes the proofs of registrations that are gone (`waystone_scan_forget` of the same migration). */
export async function forgetScannedScripts(tx: Queryable): Promise<void> {
  await tx.query(`SELECT "waystone_scan_forget"() AS "gone"`);
}

/**
 * Makes `waystone_utxo` hold exactly `utxos`, in the transaction `tx`, and writes only what changed: it removes the
 * outputs that are gone or differ (a reorg moves one to another height) and inserts the new ones, each in batches. A
 * scan without news writes nothing. With `scripts` it does so for the outputs of these scripts alone: the rows of every
 * other script stay, and an output of another script in `utxos` is left out.
 */
export async function storeUtxos(
  tx: Queryable,
  utxos: readonly WaystoneUtxo[],
  scripts?: readonly string[],
): Promise<void> {
  const asked = scripts && new Set(scripts);
  const missing = new Map(
    utxos
      .filter((utxo) => asked?.has(utxo.scriptPubKey) ?? true)
      .map((utxo): [string, WaystoneUtxo] => [`${utxo.txid}:${utxo.vout}`, utxo]),
  );
  const stored = await tx.query<UtxoRow>(
    `SELECT "txid", "vout", "script_pubkey", "amount_sats", "height", "coinbase" FROM "waystone_utxo"
      WHERE $1::text[] IS NULL OR "script_pubkey" = ANY($1::text[])`,
    [scripts ?? null],
  );
  const gone = stored.filter((row) => {
    const outpoint = `${row.txid}:${row.vout}`;
    const utxo = missing.get(outpoint);
    // An unchanged output is neither gone nor missing.
    return utxo === undefined || !sameUtxo(row, utxo) || !missing.delete(outpoint);
  });
  for (const batch of utxoBatches(gone)) {
    await tx.query(
      `DELETE FROM "waystone_utxo" u USING unnest($1::text[], $2::int[]) AS g("txid", "vout")
        WHERE u."txid" = g."txid" AND u."vout" = g."vout"`,
      [batch.map((row) => row.txid), batch.map((row) => row.vout)],
    );
  }
  for (const batch of utxoBatches([...missing.values()])) {
    await tx.query(
      `INSERT INTO "waystone_utxo" ("txid", "vout", "script_pubkey", "amount_sats", "height", "coinbase")
       SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::bigint[], $5::int[], $6::boolean[])`,
      [
        batch.map((utxo) => utxo.txid),
        batch.map((utxo) => utxo.vout),
        batch.map((utxo) => utxo.scriptPubKey),
        batch.map((utxo) => utxo.amountSats),
        batch.map((utxo) => utxo.height),
        batch.map((utxo) => utxo.coinbase),
      ],
    );
  }
}

export class WaystoneSyncStore {
  constructor(private readonly db: SyncDatabase) {}

  /** Records the state of the node, on its own or in the transaction of `tx`. */
  async writeNodeState(
    status: 'ok' | 'unavailable',
    height: number | null,
    reason: string | null,
    tx: Queryable = this.db,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO "waystone_node_state" ("id", "status", "height", "reason", "checked_at") VALUES (1, $1, $2, $3, now())
       ON CONFLICT ("id") DO UPDATE SET "status" = $1, "height" = COALESCE($2, "waystone_node_state"."height"),
         "reason" = $3, "checked_at" = now()`,
      [status, height, reason],
    );
  }

  queuedFaucetRequests(): Promise<QueuedFaucetRequest[]> {
    return this.db.query(
      `SELECT "id", "address", "block_hash", "attempt_height" FROM "waystone_faucet_request" WHERE "status" = 'queued'
        ORDER BY "created_at", "id" LIMIT $1`,
      [WAYSTONE_BATCH],
    );
  }

  /** Records the height of the node right before the payout of a request is mined. */
  async faucetAttempt(id: string, height: number): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_faucet_request" SET "attempt_height" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued' AND "attempt_height" IS NULL`,
      [id, height],
    );
  }

  /** The payout blocks recorded for any request: a retry never takes a block of another request. */
  async faucetBlocks(): Promise<Set<string>> {
    const rows = await this.db.query<{ block_hash: string }>(
      `SELECT "block_hash" FROM "waystone_faucet_request" WHERE "block_hash" IS NOT NULL`,
    );
    return new Set(rows.map((row) => row.block_hash));
  }

  /** Records the block of a payout right after it was mined, before anything else can fail. */
  async faucetMined(id: string, blockHash: string): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_faucet_request" SET "block_hash" = $2, "updated_at" = now() WHERE "id" = $1 AND "status" = 'queued'`,
      [id, blockHash],
    );
  }

  async faucetPaid(id: string, txid: string, blockHash: string, height: number): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_faucet_request" SET "status" = 'paid', "txid" = $2, "block_hash" = $3, "height" = $4,
         "updated_at" = now() WHERE "id" = $1 AND "status" = 'queued'`,
      [id, txid, blockHash, height],
    );
  }

  async faucetFailed(id: string, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_faucet_request" SET "status" = 'failed', "reason" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, reason],
    );
  }

  queuedPayments(): Promise<QueuedPayment[]> {
    return this.db.query(
      `SELECT "id", "txid", "signed_tx", "attempt_height" FROM "waystone_payment" WHERE "status" = 'queued'
        ORDER BY "created_at", "id" LIMIT $1`,
      [WAYSTONE_BATCH],
    );
  }

  /** Records the height of the node before the first mining attempt of a payment. */
  async paymentAttempt(id: string, height: number): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_payment" SET "attempt_height" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued' AND "attempt_height" IS NULL`,
      [id, height],
    );
  }

  async paymentConfirmed(id: string, blockHash: string, height: number): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_payment" SET "status" = 'confirmed', "block_hash" = $2, "height" = $3, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, blockHash, height],
    );
  }

  async paymentRejected(id: string, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_payment" SET "status" = 'rejected', "reason" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, reason],
    );
  }

  async liveScripts(): Promise<string[]> {
    const rows = await this.db.query<{ script_pubkey: string }>(
      `SELECT DISTINCT "script_pubkey" FROM "waystone_live_address" ORDER BY "script_pubkey"`,
    );
    return rows.map((row) => row.script_pubkey);
  }

  /**
   * Replaces the stored UTXOs with the ones of the last scan, which asked for `scripts`, and records that scan and the
   * addresses it read, in one transaction.
   */
  async replaceUtxos(utxos: readonly WaystoneUtxo[], scripts: readonly string[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await storeUtxos(tx, utxos);
      await forgetScannedScripts(tx);
      await recordScannedScripts(tx, scripts);
      await recordUtxoScan(tx, null);
    });
  }
}
