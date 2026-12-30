import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/** The values of this migration (frozen). */
const TRIPLE = 'secp256k1+secp521r1+shrincs';
const ENDED = 'ended with the earlier generation of the DFX test network before its block was read';

/** The tables whose rows belong to one rules generation. */
const TABLES = [
  'waystone_live_address',
  'waystone_retired_address',
  'waystone_faucet_request',
  'waystone_prepare',
  'waystone_payment',
  'waystone_grant',
  'waystone_chain_block',
  'waystone_utxo',
  'waystone_incoming',
  'waystone_node_state',
] as const;

/**
 * The rules generation of every Waystone row (docs/waystone-rules.md, "Generations"): the drafts run on a chain of their
 * own, whose blocks, outputs and balances have nothing to do with those of the first chain. No row is deleted.
 *
 * - `rules_version` of every table: 2 for every row there is, the first chain. 2 stays the default, so a row an earlier
 *   image still writes during a rollout is one of the first chain and is never signed, submitted or counted; the current
 *   code always names 3.
 * - Heights and outpoints are unique within a chain only: the primary keys of `waystone_chain_block`, `waystone_utxo` and
 *   `waystone_incoming`, and the one grant per account and per address, are now per generation.
 * - The first chain has ended, so its open rows end: a queued payment becomes `rejected`, a pending or queued grant
 *   `failed`, a queued faucet request `failed`, each with the reason `ENDED`. Confirmed rows stay as they are, as
 *   history.
 * - `waystone_node_state.rules_checked_at`: the sync service of generation 3 writes it with the time of `checked_at`. An
 *   earlier one does not know it, so its `ok` for a node of the first chain is no `ok` for wallet-api.
 * - `CHK_waystone_live_address_rules`: an address of generation 3 has the key type byte 0x43 of the triple key, so an
 *   earlier image cannot write its key over it.
 */
export class WaystoneRulesVersion1799534000000 implements MigrationInterface {
  name = 'WaystoneRulesVersion1799534000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(requireRoleSql(SYNC_ROLE));

    for (const table of TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "rules_version" smallint NOT NULL DEFAULT 2`);
    }
    await queryRunner.query(`ALTER TABLE "waystone_node_state" ADD COLUMN "rules_checked_at" timestamptz NULL`);

    await queryRunner.query(
      `UPDATE "waystone_payment" SET "status" = 'rejected', "reason" = $1, "updated_at" = now() WHERE "status" = 'queued'`,
      [ENDED],
    );
    await queryRunner.query(
      `UPDATE "waystone_grant" SET "status" = 'failed', "reason" = $1, "updated_at" = now()
        WHERE "status" IN ('pending', 'queued')`,
      [ENDED],
    );
    await queryRunner.query(
      `UPDATE "waystone_faucet_request" SET "status" = 'failed', "reason" = $1, "updated_at" = now()
        WHERE "status" = 'queued'`,
      [ENDED],
    );

    for (const [table, key] of [
      ['waystone_chain_block', '"rules_version", "height"'],
      ['waystone_utxo', '"rules_version", "txid", "vout"'],
      ['waystone_incoming', '"rules_version", "txid", "vout"'],
    ]) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP CONSTRAINT "PK_${table}"`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD CONSTRAINT "PK_${table}" PRIMARY KEY (${key})`);
    }
    await queryRunner.query(`DROP INDEX "UQ_waystone_grant_account"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_waystone_grant_account"
      ON "waystone_grant" ("wallet_account_id", "rules_version") WHERE NOT "superseded"`);
    await queryRunner.query(`ALTER TABLE "waystone_grant" DROP CONSTRAINT "UQ_waystone_grant_script"`);
    await queryRunner.query(
      `ALTER TABLE "waystone_grant" ADD CONSTRAINT "UQ_waystone_grant_script" UNIQUE ("script_pubkey", "rules_version")`,
    );

    await queryRunner.query(
      `ALTER TABLE "waystone_retired_address" DROP CONSTRAINT "CHK_waystone_retired_address_key_type"`,
    );
    await queryRunner.query(`ALTER TABLE "waystone_retired_address" ADD CONSTRAINT "CHK_waystone_retired_address_key_type"
      CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1', '${TRIPLE}'))`);
    await queryRunner.query(`ALTER TABLE "waystone_live_address" ADD CONSTRAINT "CHK_waystone_live_address_rules"
      CHECK ("rules_version" < 3 OR ("key_type" = '${TRIPLE}' AND "key_version" = 67))`);

    // What the roles may read and insert column by column; the other tables are granted as a whole.
    for (const table of ['waystone_faucet_request', 'waystone_payment', 'waystone_grant']) {
      await queryRunner.query(`GRANT INSERT ("rules_version") ON "${table}" TO "${API_ROLE}"`);
    }
    for (const table of ['waystone_live_address', 'waystone_faucet_request', 'waystone_payment']) {
      await queryRunner.query(`GRANT SELECT ("rules_version") ON "${table}" TO "${SYNC_ROLE}"`);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Structure only, and it deletes no row: it refuses, before anything changes, while a row of generation 3 exists. The
    // rows `up` ended keep their status and reason; the chain they were queued for has ended.
    for (const table of TABLES) {
      await queryRunner.query(`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "${table}" WHERE "rules_version" > 2) THEN
          RAISE EXCEPTION '${table}: a row of rules generation 3 exists; down would mix it with the first chain';
        END IF;
      END $$`);
    }
    await queryRunner.query(`ALTER TABLE "waystone_live_address" DROP CONSTRAINT "CHK_waystone_live_address_rules"`);
    await queryRunner.query(
      `ALTER TABLE "waystone_retired_address" DROP CONSTRAINT "CHK_waystone_retired_address_key_type"`,
    );
    await queryRunner.query(`ALTER TABLE "waystone_retired_address" ADD CONSTRAINT "CHK_waystone_retired_address_key_type"
      CHECK ("key_type" IN ('secp521r1', 'secp256k1+secp521r1'))`);
    await queryRunner.query(`ALTER TABLE "waystone_grant" DROP CONSTRAINT "UQ_waystone_grant_script"`);
    await queryRunner.query(
      `ALTER TABLE "waystone_grant" ADD CONSTRAINT "UQ_waystone_grant_script" UNIQUE ("script_pubkey")`,
    );
    await queryRunner.query(`DROP INDEX "UQ_waystone_grant_account"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_waystone_grant_account" ON "waystone_grant" ("wallet_account_id") WHERE NOT "superseded"`,
    );
    for (const [table, key] of [
      ['waystone_chain_block', '"height"'],
      ['waystone_utxo', '"txid", "vout"'],
      ['waystone_incoming', '"txid", "vout"'],
    ]) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP CONSTRAINT "PK_${table}"`);
      await queryRunner.query(`ALTER TABLE "${table}" ADD CONSTRAINT "PK_${table}" PRIMARY KEY (${key})`);
    }
    await queryRunner.query(`ALTER TABLE "waystone_node_state" DROP COLUMN "rules_checked_at"`);
    for (const table of TABLES) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN "rules_version"`);
    }
  }
}
