import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A row of `btc_outgoing_transaction` belongs to one prepared payment (`UQ_btc_outgoing_transaction_prepare`), no longer
 * to its txid alone: a rejected or failed row of one payment, or a row of another wallet account, no longer keeps a
 * later payment with the same txid out of the outbox. The txid stays indexed for the broadcaster, which follows the
 * chain sync by txid; it brings every row of a txid to the same status, so a unique index over some statuses would
 * fail its updates.
 */
export class OutgoingPerPrepare1798305800000 implements MigrationInterface {
  name = 'OutgoingPerPrepare1798305800000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "btc_outgoing_transaction" DROP CONSTRAINT "UQ_btc_outgoing_transaction_txid"`,
    );
    await queryRunner.query(
      'CREATE INDEX "IDX_btc_outgoing_transaction_txid" ON "btc_outgoing_transaction" ("blockchain", "txid")',
    );
  }

  /** Fails while two rows share a txid: which one to keep is not for a migration to decide. */
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_btc_outgoing_transaction_txid"`);
    await queryRunner.query(
      `ALTER TABLE "btc_outgoing_transaction" ADD CONSTRAINT "UQ_btc_outgoing_transaction_txid" UNIQUE ("blockchain", "txid")`,
    );
  }
}
