import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The next-block fee rate (feature `nextBlockFee`, README.md "GET fees"): `btc_fee_estimate.mempool_histogram`, the top
 * of the mempool fee histogram the sync service reads with the estimates (Electrum `mempool.get_fee_histogram`,
 * `[feeRate, vsize]` pairs, highest rate first), null when the server gave none. The sync service writes the table and
 * wallet-api reads it already (table grants of BitcoinSync1797000100000), so the column needs no grant of its own.
 */
export class FeeHistogram1799180000000 implements MigrationInterface {
  name = 'FeeHistogram1799180000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "btc_fee_estimate" ADD COLUMN "mempool_histogram" jsonb NULL ` +
        `CONSTRAINT "CHK_btc_fee_estimate_mempool_histogram" CHECK (jsonb_typeof("mempool_histogram") = 'array')`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "btc_fee_estimate" DROP COLUMN IF EXISTS "mempool_histogram"`);
  }
}
