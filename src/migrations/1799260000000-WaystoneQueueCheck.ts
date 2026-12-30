import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYNC_ROLE, requireRoleSql } from '../database/database-roles';

/**
 * The shared mode of the live Waystone regtest path (README.md, "Live regtest path", "Shared mode"):
 * `waystone_payment.queue_checked_at`, when the sync service last had an answer of the producer's submission queue for
 * the payment (a submission or a lookup). The queued payments take the run's submission slots least recently checked
 * first, so payments the queue keeps answering the same way (for example `mined` in a block that left the best chain)
 * take turns with newer ones and never hold them back. Only the sync service writes it.
 */
export class WaystoneQueueCheck1799260000000 implements MigrationInterface {
  name = 'WaystoneQueueCheck1799260000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(SYNC_ROLE));
    await queryRunner.query(`ALTER TABLE "waystone_payment" ADD COLUMN "queue_checked_at" timestamptz NULL`);
    await queryRunner.query(`GRANT SELECT ("queue_checked_at") ON "waystone_payment" TO "${SYNC_ROLE}"`);
    await queryRunner.query(`GRANT UPDATE ("queue_checked_at") ON "waystone_payment" TO "${SYNC_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Only regtest play data of the experiment is lost.
    await queryRunner.query(`ALTER TABLE "waystone_payment" DROP COLUMN "queue_checked_at"`);
  }
}
