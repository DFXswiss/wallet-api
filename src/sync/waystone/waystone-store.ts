import { WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import { WAYSTONE_UTXO_STATE } from '../../waystone/live/live-config';
import type { Queryable, SyncDatabase } from '../database';
import { errorText } from '../job-state.store';
import type { NodeTip } from './waystone-node-client';
import { boundedStatements } from './waystone-statements';

/** The rows of the Waystone regtest path the sync service reads and writes, through its own role. */
export type WaystoneUtxo = {
  txid: string;
  vout: number;
  scriptPubKey: string;
  amountSats: number;
  height: number;
  coinbase: boolean;
};

/** The tip of the node before the first attempt of a row; without an attempt both are null. */
export type StoredAttempt = { attempt_height: number | null; attempt_hash: string | null };

/** A queued faucet request, with the block of its payout once it is known. */
export type QueuedFaucetRequest = StoredAttempt & { id: string; address: string; block_hash: string | null };

/** A queued payment. */
export type QueuedPayment = StoredAttempt & { id: string; txid: string; signed_tx: string };

/** UTXOs one statement of `storeUtxos` removes or inserts at most. */
export const UTXO_WRITE_BATCH = 1_000;

/** Stored UTXOs `storeUtxos` holds at once at most, about 5 MiB. */
export const UTXO_READ_BATCH = 10_000;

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

/**
 * Removes in the transaction `tx` the proofs of the registrations of `scripts`, whose scan was left out: wallet-api
 * answers their balances as old from the commit on, and their accounts are told (`waystone_scan_uncovered` of the
 * migration `1799561400000-WaystoneAddressScan`). A script without a proof changes nothing and tells nobody.
 */
export async function forgetScanOf(tx: Queryable, scripts: readonly string[]): Promise<void> {
  if (scripts.length > 0) {
    await tx.query(`SELECT "waystone_scan_uncovered"($1::text[]) AS "uncovered"`, [scripts]);
  }
}

/**
 * Removes the proofs of registrations that are gone (`waystone_scan_forget` of the same migration), and what the portfolio
 * kept of their scripts (migration `1799581500000-WaystonePortfolio`).
 */
export async function forgetScannedScripts(tx: Queryable): Promise<void> {
  await tx.query(`SELECT "waystone_scan_forget"() AS "gone"`);
}

/**
 * Makes the stored UTXOs of this rules generation exactly `utxos`, in the transaction `tx`, and writes only what
 * changed: it removes the outputs that are gone or differ (a reorg moves one to another height) and inserts the new
 * ones, each in batches. A scan without news writes nothing and sends no live event. With `scripts`, the ones the scan
 * asked for, it compares and changes only the outputs of these.
 *
 * The stored ones are read in parts through a cursor of the transaction, and each part is compared and its rows removed
 * before the next one: the outputs of scripts that scans left out stay stored, so there may be far more of them than a
 * scan keeps. The cursor sees the rows as they were when it was opened, so what is removed meanwhile does not move it.
 */
export async function storeUtxos(
  tx: Queryable,
  utxos: readonly WaystoneUtxo[],
  scripts?: readonly string[],
): Promise<void> {
  const missing = new Map(utxos.map((utxo) => [`${utxo.txid}:${utxo.vout}`, utxo]));
  await tx.query(
    `DECLARE "waystone_utxo_stored" NO SCROLL CURSOR FOR
     SELECT "txid", "vout", "script_pubkey", "amount_sats", "height", "coinbase" FROM "waystone_utxo"
      WHERE "rules_version" = $1${scripts ? ` AND "script_pubkey" = ANY($2)` : ''}`,
    scripts ? [WAYSTONE_RULES_VERSION, scripts] : [WAYSTONE_RULES_VERSION],
  );
  let more = true;
  while (more) {
    const stored = await tx.query<UtxoRow>(`FETCH ${UTXO_READ_BATCH} FROM "waystone_utxo_stored"`);
    more = stored.length === UTXO_READ_BATCH;
    const gone = stored.filter((row) => {
      const outpoint = `${row.txid}:${row.vout}`;
      const utxo = missing.get(outpoint);
      // An unchanged output is neither gone nor missing.
      return utxo === undefined || !sameUtxo(row, utxo) || !missing.delete(outpoint);
    });
    for (const batch of utxoBatches(gone)) {
      await tx.query(
        `DELETE FROM "waystone_utxo" u USING unnest($2::text[], $3::int[]) AS g("txid", "vout")
          WHERE u."rules_version" = $1 AND u."txid" = g."txid" AND u."vout" = g."vout"`,
        [WAYSTONE_RULES_VERSION, batch.map((row) => row.txid), batch.map((row) => row.vout)],
      );
    }
  }
  await tx.query('CLOSE "waystone_utxo_stored"');
  for (const batch of utxoBatches([...missing.values()])) {
    await tx.query(
      `INSERT INTO "waystone_utxo" ("rules_version", "txid", "vout", "script_pubkey", "amount_sats", "height", "coinbase")
       SELECT $1::smallint, n.*
         FROM unnest($2::text[], $3::int[], $4::text[], $5::bigint[], $6::int[], $7::boolean[]) AS n`,
      [
        WAYSTONE_RULES_VERSION,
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

/**
 * The state of the node, on its own or in the transaction of `tx`; `rules_checked_at` marks it as a check of this rules
 * generation. A height of an earlier generation is one of another chain and is not kept. The time is that of the
 * statement: a run may take long before it writes the state at its end.
 */
export async function storeNodeState(
  tx: Queryable,
  status: 'ok' | 'unavailable',
  height: number | null,
  reason: string | null,
): Promise<void> {
  await tx.query(
    `INSERT INTO "waystone_node_state" AS s ("id", "status", "height", "reason", "checked_at", "rules_checked_at",
       "rules_version") VALUES (1, $1, $2, $3, statement_timestamp(), statement_timestamp(), $4)
     ON CONFLICT ("id") DO UPDATE SET "status" = $1, "height" = CASE
         WHEN s."rules_version" = $4 AND s."rules_checked_at" = s."checked_at" THEN COALESCE($2, s."height")
         ELSE $2 END,
       "reason" = $3, "checked_at" = statement_timestamp(), "rules_checked_at" = statement_timestamp(),
       "rules_version" = $4`,
    [status, height, reason, WAYSTONE_RULES_VERSION],
  );
}

/** The recorded tips of the queued rows of a table that have an attempt, each once. */
export function queuedAttempts(tx: Queryable, table: 'waystone_payment' | 'waystone_grant'): Promise<StoredAttempt[]> {
  return tx.query<StoredAttempt>(
    `SELECT DISTINCT "attempt_height", "attempt_hash" FROM "${table}"
      WHERE "status" = 'queued' AND "attempt_height" IS NOT NULL AND "rules_version" = $1`,
    [WAYSTONE_RULES_VERSION],
  );
}

/**
 * The advisory lock of one run of either job (only one of the two modes runs in an environment): two sync processes never
 * scan, mine or submit at the same time.
 */
export const WAYSTONE_RUN_LOCK = 7_249_000_002;

/** Takes the lock of the run for the transaction, or answers false when another run holds it. */
export async function tryRunLock(tx: Queryable): Promise<boolean> {
  const [row] = await tx.query<{ locked: boolean }>(`SELECT pg_try_advisory_xact_lock($1) AS "locked"`, [
    WAYSTONE_RUN_LOCK,
  ]);
  return row.locked;
}

/** Requests and payments one run works off at most. */
export const WAYSTONE_BATCH = 10;

/** The work of the isolated mode that is queued in a table of its own. */
const WORK_TABLES = { 'faucet request': 'waystone_faucet_request', payment: 'waystone_payment' } as const;
export type IsolatedWork = keyof typeof WORK_TABLES;

/**
 * The order of a batch: the rows of the ids `$3` last, the least recently tried of them first, so every queued row has
 * its turn whatever keeps the others; any other row by its age.
 */
const IN_TURN = `ORDER BY array_position($3::uuid[], "id") NULLS FIRST, "created_at", "id"`;

/**
 * The rows of the isolated mode, read and written in the one transaction of a run (`waystoneTransactions`). Reads and
 * writes only rows of the current rules generation (docs/waystone-rules.md, "Generations").
 */
export class WaystoneSyncStore {
  constructor(private readonly db: Queryable) {}

  /** Takes the lock of the run for the transaction, or answers false when another run holds it. */
  tryLock(): Promise<boolean> {
    return tryRunLock(this.db);
  }

  /** Records the state of the node, in the transaction of the store or of `tx`. */
  async writeNodeState(
    status: 'ok' | 'unavailable',
    height: number | null,
    reason: string | null,
    tx: Queryable = this.db,
  ): Promise<void> {
    await storeNodeState(tx, status, height, reason);
  }

  /** The block up to which the runs have read how the blocks hang together; undefined before the first one. */
  async linkedBlock(): Promise<NodeTip | undefined> {
    const [row] = await this.db.query<NodeTip>(
      `SELECT "linked_hash" AS "hash", "linked_height" AS "height" FROM "waystone_node_state"
        WHERE "id" = 1 AND "rules_version" = $1 AND "linked_hash" IS NOT NULL`,
      [WAYSTONE_RULES_VERSION],
    );
    return row;
  }

  /** Records that block, beside the state of the node, which a run has written before. */
  async linkedUpTo({ hash, height }: NodeTip): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_node_state" SET "linked_hash" = $1, "linked_height" = $2 WHERE "id" = 1 AND "rules_version" = $3`,
      [hash, height, WAYSTONE_RULES_VERSION],
    );
  }

  /** The ids of all queued rows of a kind, also those beyond the batch of a run. */
  async queuedIds(kind: IsolatedWork): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT "id" FROM "${WORK_TABLES[kind]}" WHERE "status" = 'queued' AND "rules_version" = $1`,
      [WAYSTONE_RULES_VERSION],
    );
    return rows.map((row) => row.id);
  }

  /** The queued requests of a run; the ones of `tried`, least recently tried first, after all others. */
  queuedFaucetRequests(tried: readonly string[] = []): Promise<QueuedFaucetRequest[]> {
    return this.db.query(
      `SELECT "id", "address", "block_hash", "attempt_height", "attempt_hash" FROM "waystone_faucet_request"
        WHERE "status" = 'queued' AND "rules_version" = $2 ${IN_TURN} LIMIT $1`,
      [WAYSTONE_BATCH, WAYSTONE_RULES_VERSION, tried],
    );
  }

  /**
   * Records the tip of the node; only a later run, once this is committed, mines the payout of the request. Recorded again
   * with the block up to which a search found no payout, so the next one goes on there.
   */
  async faucetAttempt(id: string, tip: NodeTip): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_faucet_request" SET "attempt_height" = $2, "attempt_hash" = $3, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, tip.height, tip.hash],
    );
  }

  /** The payout blocks recorded for any request: a retry never takes a block of another request. */
  async faucetBlocks(): Promise<Set<string>> {
    const rows = await this.db.query<{ block_hash: string }>(
      `SELECT "block_hash" FROM "waystone_faucet_request" WHERE "block_hash" IS NOT NULL AND "rules_version" = $1`,
      [WAYSTONE_RULES_VERSION],
    );
    return new Set(rows.map((row) => row.block_hash));
  }

  /**
   * Claims a block as the payout of a request, once the job has proved that it is one; its coinbase pays this request
   * alone. It answers false, and changes nothing, when another request has the block (the unique index
   * `UQ_waystone_faucet_request_block` keeps that also between two processes).
   */
  async faucetMined(id: string, blockHash: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `UPDATE "waystone_faucet_request" SET "block_hash" = $2, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued' AND NOT EXISTS (SELECT 1 FROM "waystone_faucet_request" o
          WHERE o."block_hash" = $2 AND o."id" <> $1 AND o."rules_version" = $3) RETURNING "id"`,
      [id, blockHash, WAYSTONE_RULES_VERSION],
    );
    return rows.length > 0;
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

  /** The queued payments of a run; the ones of `tried`, least recently tried first, after all others. */
  queuedPayments(tried: readonly string[] = []): Promise<QueuedPayment[]> {
    return this.db.query(
      `SELECT "id", "txid", "signed_tx", "attempt_height", "attempt_hash" FROM "waystone_payment"
        WHERE "status" = 'queued' AND "rules_version" = $2 ${IN_TURN} LIMIT $1`,
      [WAYSTONE_BATCH, WAYSTONE_RULES_VERSION, tried],
    );
  }

  /**
   * Records the tip of the node, on whose chain no block up to there holds the payment: before its first attempt, which
   * only a later run makes, and again after a search that found nothing, so the next one starts there.
   */
  async paymentAttempt(id: string, tip: NodeTip): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_payment" SET "attempt_height" = $2, "attempt_hash" = $3, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, tip.height, tip.hash],
    );
  }

  async paymentConfirmed(id: string, blockHash: string, height: number): Promise<void> {
    await this.db.query(
      `UPDATE "waystone_payment" SET "status" = 'confirmed', "block_hash" = $2, "height" = $3, "updated_at" = now()
        WHERE "id" = $1 AND "status" = 'queued'`,
      [id, blockHash, height],
    );
  }

  /** The blocks above `height` that confirm a payment, each once, highest first. */
  confirmedBlocks(height: number): Promise<NodeTip[]> {
    return this.db.query<NodeTip>(
      `SELECT DISTINCT "block_hash" AS "hash", "height" FROM "waystone_payment"
        WHERE "status" = 'confirmed' AND "height" > $1 AND "rules_version" = $2 ORDER BY "height" DESC`,
      [height, WAYSTONE_RULES_VERSION],
    );
  }

  /** Queues the payments confirmed by these blocks again, because the blocks left the best chain. Answers their ids. */
  async paymentsQueuedAgain(blockHashes: readonly string[]): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>(
      `UPDATE "waystone_payment" SET "status" = 'queued', "block_hash" = NULL, "height" = NULL, "updated_at" = now()
        WHERE "status" = 'confirmed' AND "block_hash" = ANY($1) AND "rules_version" = $2 RETURNING "id"`,
      [blockHashes, WAYSTONE_RULES_VERSION],
    );
    return rows.map((row) => row.id);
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
      `SELECT DISTINCT "script_pubkey" FROM "waystone_live_address" WHERE "rules_version" = $1 ORDER BY "script_pubkey"`,
      [WAYSTONE_RULES_VERSION],
    );
    return rows.map((row) => row.script_pubkey);
  }

  /** Records that the scan of the live addresses was left out (`recordUtxoScan`), with the rest of the run. */
  utxosMissed(reason: string): Promise<void> {
    return recordUtxoScan(this.db, reason);
  }

  /**
   * Replaces the stored UTXOs with the ones of the last scan, which asked for `scripts`, and records that scan and the
   * addresses it read, with the rest of the run.
   */
  async replaceUtxos(utxos: readonly WaystoneUtxo[], scripts: readonly string[]): Promise<void> {
    await forgetScannedScripts(this.db);
    await recordScannedScripts(this.db, scripts);
    await recordUtxoScan(this.db, null);
    // The outputs stay the last write before their height.
    await storeUtxos(this.db, utxos);
  }
}

/**
 * Runs `work` in one database transaction with the store of the isolated mode, each statement bounded by `leftMs`
 * (`boundedStatements`): all it writes is committed together, or nothing of it when it throws.
 */
export type WaystoneTransactions = <T>(
  work: (store: WaystoneSyncStore) => Promise<T>,
  leftMs?: () => number,
) => Promise<T>;

export const waystoneTransactions =
  (db: SyncDatabase): WaystoneTransactions =>
  (work, leftMs) =>
    db.transaction((tx) => work(new WaystoneSyncStore(boundedStatements(tx, leftMs))));
