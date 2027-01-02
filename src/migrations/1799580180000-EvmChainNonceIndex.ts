import { MigrationInterface, QueryRunner } from 'typeorm';
import { outsideTransaction } from '../database/outside-transaction';

/** The addresses of a network by the block the chain counted their nonce at. */
export const CHAIN_NONCE_INDEX = 'IDX_evm_address_chain_nonce_height';

/**
 * The index a reorg finds the nonces by that the chain counted above the last valid block (`rollBackPayments`), in the
 * transaction that stores the new head. Without it each of its statements reads every address of the network.
 *
 * Fits the wallet-api and wallet-sync of before, which run beside it during a rollout: no column changes, and every
 * statement gives the same rows without the index. It is built concurrently, outside the transaction of the run, as in
 * `1799573500000-DeuroFrankencoinBounds`, so no write waits for the build. Every step can be repeated: an index an
 * interrupted run left `INVALID` is dropped and built again.
 */
export class EvmChainNonceIndex1799580180000 implements MigrationInterface {
  name = 'EvmChainNonceIndex1799580180000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      const invalid = await queryRunner.query(
        `SELECT 1 FROM pg_index WHERE "indexrelid" = to_regclass($1) AND NOT ("indisvalid" AND "indisready")`,
        [`"${CHAIN_NONCE_INDEX}"`],
      );
      if (invalid.length > 0) {
        await queryRunner.query(`DROP INDEX CONCURRENTLY "${CHAIN_NONCE_INDEX}"`);
      }
      await queryRunner.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${CHAIN_NONCE_INDEX}"
         ON "evm_address" ("network_id", "chain_nonce_height")`,
      );
    });
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${CHAIN_NONCE_INDEX}"`);
    });
  }
}
