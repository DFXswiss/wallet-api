import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The welcome grant of the shared Waystone DEV network (feature `waystoneWelcomeGrant`, README.md "Welcome grant") and
 * the confirmed incoming outputs of the live addresses (README.md, "Shared mode").
 *
 * - `waystone_grant_state`: one row; `accounts_since` is the time this migration ran. Only an account created at or
 *   after it gets a grant (a newly registered wallet).
 * - `waystone_live_address.stable`, `waystone_prepare.stable`: the stable live address of the shared mode (opt-in
 *   `stableAddress`); it never changes again, and the payments prepared from it need the transaction confirmation.
 * - `waystone_grant`: at most one grant per account (`UQ_waystone_grant_account`) and per address
 *   (`UQ_waystone_grant_script`: two accounts of the same seed have the same stable address, one wallet, and two grants
 *   to one address from one reserve output would even be the same transaction), always exactly 10000 sats
 *   (`CHK_waystone_grant_amount`). wallet-api inserts it (`pending`) with the stable live address of the account (which
 *   never changes, so neither does the grant's); the sync service signs it from the operator reserve (`queued`, with
 *   `txid` and `signed_tx`, from then on fixed), hands it to the producer's queue, and records `confirmed` (block of
 *   the node's best chain), back to `queued` after a reorg, or `failed` (terminal). A grant outlives its account
 *   (`ON DELETE SET NULL`), so its reserve inputs stay locked while its transaction can still be mined.
 * - `waystone_grant_input`: the reserve outputs a signed grant spends; the sync service never spends an output of a
 *   grant that is `queued` or `confirmed` again.
 * - `waystone_incoming`: the outputs to live addresses in the scanned blocks of the node's best chain, written by the
 *   sync service and removed with their block on a reorg.
 */
export class WaystoneWelcomeGrant1799270000000 implements MigrationInterface {
  name = 'WaystoneWelcomeGrant1799270000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));

    // The stable live address of the shared mode: once stable, the account's live address never changes again and its
    // prepared payments need the transaction confirmation (`stable` of the prepare, copied when it is prepared).
    await queryRunner.query(`ALTER TABLE "waystone_live_address" ADD COLUMN "stable" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "waystone_prepare" ADD COLUMN "stable" boolean NOT NULL DEFAULT false`);

    await queryRunner.query(`CREATE TABLE "waystone_grant_state" (
      "id" smallint NOT NULL DEFAULT 1,
      "accounts_since" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_grant_state" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_waystone_grant_state_one" CHECK ("id" = 1)
    )`);
    await queryRunner.query(`INSERT INTO "waystone_grant_state" ("id") VALUES (1)`);
    await queryRunner.query(`GRANT SELECT ON "waystone_grant_state" TO "${API_ROLE}"`);

    await queryRunner.query(`CREATE TABLE "waystone_grant" (
      "id" uuid NOT NULL,
      "wallet_account_id" uuid NULL REFERENCES "wallet_account" ("id") ON DELETE SET NULL,
      "address" text NOT NULL,
      "script_pubkey" text NOT NULL,
      "amount_sats" bigint NOT NULL DEFAULT 10000,
      "status" text NOT NULL DEFAULT 'pending',
      "txid" text NULL,
      "signed_tx" text NULL,
      "fee_sats" bigint NULL,
      "block_hash" text NULL,
      "height" integer NULL,
      "reason" text NULL,
      "attempt_height" integer NULL,
      "submitted_at" timestamptz NULL,
      "submit_count" integer NOT NULL DEFAULT 0,
      "queue_checked_at" timestamptz NULL,
      "signed_at" timestamptz NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_grant" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_waystone_grant_account" UNIQUE ("wallet_account_id"),
      CONSTRAINT "UQ_waystone_grant_script" UNIQUE ("script_pubkey"),
      CONSTRAINT "UQ_waystone_grant_txid" UNIQUE ("txid"),
      CONSTRAINT "CHK_waystone_grant_amount" CHECK ("amount_sats" = 10000),
      CONSTRAINT "CHK_waystone_grant_status" CHECK ("status" IN ('pending', 'queued', 'confirmed', 'failed')),
      CONSTRAINT "CHK_waystone_grant_signed" CHECK (
        ("status" = 'pending' AND "txid" IS NULL AND "signed_tx" IS NULL)
        OR ("status" IN ('queued', 'confirmed') AND "txid" IS NOT NULL AND "signed_tx" IS NOT NULL)
        OR "status" = 'failed'
      )
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_waystone_grant_status" ON "waystone_grant" ("status", "created_at")`);
    await queryRunner.query(`GRANT SELECT ON "waystone_grant" TO "${API_ROLE}"`);
    await queryRunner.query(
      `GRANT INSERT ("id", "wallet_account_id", "address", "script_pubkey") ON "waystone_grant" TO "${API_ROLE}"`,
    );
    await queryRunner.query(`GRANT SELECT ON "waystone_grant" TO "${SYNC_ROLE}"`);
    await queryRunner.query(
      `GRANT UPDATE ("status", "txid", "signed_tx", "fee_sats", "block_hash", "height", "reason", "attempt_height",
         "submitted_at", "submit_count", "queue_checked_at", "signed_at", "updated_at") ON "waystone_grant" TO "${SYNC_ROLE}"`,
    );

    await queryRunner.query(`CREATE TABLE "waystone_grant_input" (
      "grant_id" uuid NOT NULL REFERENCES "waystone_grant" ("id") ON DELETE CASCADE,
      "txid" text NOT NULL,
      "vout" integer NOT NULL,
      "amount_sats" bigint NOT NULL,
      CONSTRAINT "PK_waystone_grant_input" PRIMARY KEY ("grant_id", "txid", "vout")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_grant_input_outpoint" ON "waystone_grant_input" ("txid", "vout")`,
    );
    await queryRunner.query(`GRANT SELECT, INSERT ON "waystone_grant_input" TO "${SYNC_ROLE}"`);

    await queryRunner.query(`CREATE TABLE "waystone_incoming" (
      "txid" text NOT NULL,
      "vout" integer NOT NULL,
      "script_pubkey" text NOT NULL,
      "amount_sats" bigint NOT NULL,
      "block_hash" text NOT NULL,
      "height" integer NOT NULL,
      CONSTRAINT "PK_waystone_incoming" PRIMARY KEY ("txid", "vout")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_waystone_incoming_script" ON "waystone_incoming" ("script_pubkey", "height")`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_waystone_incoming_height" ON "waystone_incoming" ("height")`);
    await queryRunner.query(`GRANT SELECT ON "waystone_incoming" TO "${API_ROLE}"`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "waystone_incoming" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Only regtest play data of the shared DEV network is lost.
    for (const table of ['waystone_incoming', 'waystone_grant_input', 'waystone_grant', 'waystone_grant_state']) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
    await queryRunner.query(`ALTER TABLE "waystone_prepare" DROP COLUMN IF EXISTS "stable"`);
    await queryRunner.query(`ALTER TABLE "waystone_live_address" DROP COLUMN IF EXISTS "stable"`);
  }
}
