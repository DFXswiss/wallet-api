import { WAYSTONE_RULES_VERSION } from '../../waystone/drafts';
import type { Queryable, SyncDatabase } from '../database';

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

/**
 * Brings the stored UTXOs of this rules generation to those of the last scan, in the transaction of `tx`. Only what
 * changed is deleted and inserted, so a scan without news writes nothing and sends no live event.
 */
export async function storeUtxos(tx: Queryable, utxos: readonly WaystoneUtxo[]): Promise<void> {
  const scan = `jsonb_to_recordset($2::jsonb) AS s("txid" text, "vout" integer, "scriptPubKey" text,
    "amountSats" bigint, "height" integer, "coinbase" boolean)`;
  const params = [WAYSTONE_RULES_VERSION, JSON.stringify(utxos)];
  await tx.query(
    `DELETE FROM "waystone_utxo" u WHERE u."rules_version" = $1 AND NOT EXISTS (
       SELECT 1 FROM ${scan} WHERE s."txid" = u."txid" AND s."vout" = u."vout" AND s."scriptPubKey" = u."script_pubkey"
         AND s."amountSats" = u."amount_sats" AND s."height" = u."height" AND s."coinbase" = u."coinbase")`,
    params,
  );
  await tx.query(
    `INSERT INTO "waystone_utxo" ("txid", "vout", "script_pubkey", "amount_sats", "height", "coinbase", "rules_version")
     SELECT s."txid", s."vout", s."scriptPubKey", s."amountSats", s."height", s."coinbase", $1::smallint FROM ${scan}
     ON CONFLICT ("rules_version", "txid", "vout") DO NOTHING`,
    params,
  );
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

/** Requests and payments one run works off at most. */
export const WAYSTONE_BATCH = 10;

/** Reads and writes only rows of the current rules generation (docs/waystone-rules.md, "Generations"). */
export class WaystoneSyncStore {
  constructor(private readonly db: SyncDatabase) {}

  async writeNodeState(status: 'ok' | 'unavailable', height: number | null, reason: string | null): Promise<void> {
    await storeNodeState(this.db, status, height, reason);
  }

  queuedFaucetRequests(): Promise<QueuedFaucetRequest[]> {
    return this.db.query(
      `SELECT "id", "address", "block_hash", "attempt_height" FROM "waystone_faucet_request"
        WHERE "status" = 'queued' AND "rules_version" = $2 ORDER BY "created_at", "id" LIMIT $1`,
      [WAYSTONE_BATCH, WAYSTONE_RULES_VERSION],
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
      `SELECT "block_hash" FROM "waystone_faucet_request" WHERE "block_hash" IS NOT NULL AND "rules_version" = $1`,
      [WAYSTONE_RULES_VERSION],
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
      `SELECT "id", "txid", "signed_tx", "attempt_height" FROM "waystone_payment"
        WHERE "status" = 'queued' AND "rules_version" = $2 ORDER BY "created_at", "id" LIMIT $1`,
      [WAYSTONE_BATCH, WAYSTONE_RULES_VERSION],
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
      `SELECT DISTINCT "script_pubkey" FROM "waystone_live_address" WHERE "rules_version" = $1 ORDER BY "script_pubkey"`,
      [WAYSTONE_RULES_VERSION],
    );
    return rows.map((row) => row.script_pubkey);
  }

  /** Replaces the stored UTXOs with the ones of the last scan, in one transaction. */
  async replaceUtxos(utxos: readonly WaystoneUtxo[]): Promise<void> {
    await this.db.transaction((tx: Queryable) => storeUtxos(tx, utxos));
  }
}
