import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The shared mode of the live Waystone regtest path (README.md, "Live regtest path"; `WAYSTONE_REGTEST_MODE=shared`).
 * Only the sync service writes here; wallet-api reads nothing of it.
 *
 * - `waystone_chain_block`: the blocks of the node's best chain the sync service has scanned, by height. A payment is
 *   confirmed only when its txid is in one of them; when a stored hash is no longer the node's block of its height, the
 *   blocks above the fork are removed and the payments confirmed in them are queued again.
 * - `waystone_payment.submitted_at`, `submit_count`: when the signed transaction was last handed to the producer's
 *   submission queue and how often (always the same hex).
 */
export class WaystoneSharedMode1799250000000 implements MigrationInterface {
  name = 'WaystoneSharedMode1799250000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`CREATE TABLE "waystone_chain_block" (
      "height" integer NOT NULL,
      "hash" text NOT NULL,
      "scanned_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_waystone_chain_block" PRIMARY KEY ("height"),
      CONSTRAINT "CHK_waystone_chain_block_height" CHECK ("height" >= 0)
    )`);
    await queryRunner.query(`GRANT SELECT, INSERT, DELETE ON "waystone_chain_block" TO "${SYNC_ROLE}"`);

    await queryRunner.query(`ALTER TABLE "waystone_payment"
      ADD COLUMN "submitted_at" timestamptz NULL,
      ADD COLUMN "submit_count" integer NOT NULL DEFAULT 0`);
    await queryRunner.query(
      `GRANT SELECT ("block_hash", "height", "submitted_at", "submit_count") ON "waystone_payment" TO "${SYNC_ROLE}"`,
    );
    await queryRunner.query(`GRANT UPDATE ("submitted_at", "submit_count") ON "waystone_payment" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Only regtest play data of the experiment is lost.
    await queryRunner.query(`ALTER TABLE "waystone_payment" DROP COLUMN "submit_count", DROP COLUMN "submitted_at"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "waystone_chain_block"`);
  }
}
