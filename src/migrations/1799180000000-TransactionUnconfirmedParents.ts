import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Whether a mempool transaction has unconfirmed parents, as Electrum's history names it (height -1: yes, 0: no). The
 * sync service stores only the transactions of watched addresses, so a payment that spends an unconfirmed output needs
 * this to know whether the chain behind it goes on beyond the stored transactions (README.md, `includeUnconfirmed`).
 * `true`: unconfirmed parents; `false`: none (or in a block); NULL: stored before this column or not read again since.
 * The column keeps the table's grants (the sync service writes it, wallet-api reads it).
 */
export class TransactionUnconfirmedParents1799180000000 implements MigrationInterface {
  name = 'TransactionUnconfirmedParents1799180000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "btc_transaction" ADD COLUMN "unconfirmed_parents" boolean NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "btc_transaction" DROP COLUMN IF EXISTS "unconfirmed_parents"`);
  }
}
