import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The indexes of the swap through DFX on tables that hold rows before the feature (README.md, "Swap"; the columns they
 * name are those of the migration `1799512000000-DfxSwap`), in the order they are built:
 *
 * - `IDX_dfx_transaction_swap`, `IDX_btc_outgoing_transaction_swap` and `IDX_spark_send_request_swap`: the swaps only,
 *   each `WHERE` its rows are a swap's. The triggers of the swap wake read them to learn whether an account, or any
 *   account, has a swap, so the trigger of a table every address sync writes costs next to nothing while nobody has
 *   swapped. They come first: until they are valid those triggers read the tables.
 * - `IDX_spark_send_request_payment`: the send of a payment of the Spark wallet, which the match of the history looks up
 *   for every payment.
 */
export const SWAP_INDEXES = [
  { name: 'IDX_dfx_transaction_swap', table: 'dfx_transaction', on: '("wallet_account_id")', where: `"kind" = 'swap'` },
  {
    name: 'IDX_btc_outgoing_transaction_swap',
    table: 'btc_outgoing_transaction',
    on: '("blockchain", "txid")',
    where: '"swap" IS NOT NULL',
  },
  {
    name: 'IDX_spark_send_request_swap',
    table: 'spark_send_request',
    on: '("wallet_account_id")',
    where: '"swap" IS NOT NULL',
  },
  {
    name: 'IDX_spark_send_request_payment',
    table: 'spark_send_request',
    on: '("wallet_account_id", "payment_id")',
    where: '"payment_id" IS NOT NULL',
  },
] as const;

/**
 * Runs `work` outside a transaction. `CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY` are refused inside a
 * transaction block, and the migration runner of this repository runs all pending migrations in one (TypeORM's mode
 * `all`, in which it refuses a migration that sets `transaction = false`). So the open transaction of the runner is
 * committed first: every migration before this one is complete and recorded by then, as after a run that ended there.
 * After the work a transaction is open again, in which the runner records this migration and runs the later ones.
 * Without an open transaction (a runner in another mode, a test) nothing is committed and none is opened.
 *
 * It takes no lock of its own. One runner of a database works at a time (`WalletMigrationSource`,
 * `src/database/migration-source.ts`), from before it reads which migrations are pending until their records are
 * committed; a second lock here, taken by a statement that waits, is what a concurrent build deadlocks with.
 */
export async function outsideTransaction(queryRunner: QueryRunner, work: () => Promise<void>): Promise<void> {
  const inTransaction = queryRunner.isTransactionActive;
  if (inTransaction) {
    await queryRunner.commitTransaction();
  }
  try {
    await work();
  } finally {
    if (inTransaction) {
      await queryRunner.startTransaction();
    }
  }
}

/**
 * Builds the indexes of the swap through DFX ({@link SWAP_INDEXES}) without a lock that stops a write.
 *
 * Why a migration of its own. The tables are live: the outbox of the Bitcoin payments, the sends of the Spark wallet
 * and DFX's transactions. A plain `CREATE INDEX` holds a lock against every write of its table until the transaction
 * of the migration run commits, so the sync service and the endpoints would wait for the whole run. `CREATE INDEX
 * CONCURRENTLY` lets them write, but it cannot run in a transaction, while the columns, functions and triggers of
 * `1799512000000-DfxSwap` have to be there together or not at all. So that migration stays one transaction, and this one
 * follows it and leaves the transaction of the runner ({@link outsideTransaction}). In one file the commit in the
 * middle would leave a half-applied migration that the runner has not recorded.
 *
 * Repeatable. A build that is interrupted (the container stops, a lost connection) leaves an index that exists and is
 * `INVALID`: Postgres keeps it up to date and never reads it, and `IF NOT EXISTS` would accept it. This migration is
 * then not recorded, so the next start runs it again: an index that is not valid is dropped and built again, a valid
 * one is kept, a missing one is built.
 *
 * Nothing needs these indexes to be right, only to be fast: every statement that reads them (the triggers of
 * `1799512000000-DfxSwap`, the match of the history) gives the same rows by reading the table. That is the state
 * between the two migrations and during a build, also for the previous version of the sync service, which writes these
 * tables during a rollout.
 *
 * `down` drops the four indexes, also concurrently, and is repeatable as well. The `down` of `1799512000000-DfxSwap`
 * drops them too, for a schema in which this migration built some of them and is not recorded.
 */
export class DfxSwapIndexes1799512100000 implements MigrationInterface {
  name = 'DfxSwapIndexes1799512100000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      for (const index of SWAP_INDEXES) {
        const invalid = await queryRunner.query(
          `SELECT 1 FROM pg_index WHERE "indexrelid" = to_regclass($1) AND NOT ("indisvalid" AND "indisready")`,
          [`"${index.name}"`],
        );
        if (invalid.length > 0) {
          await queryRunner.query(`DROP INDEX CONCURRENTLY "${index.name}"`);
        }
        await queryRunner.query(
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index.name}" ON "${index.table}" ${index.on} WHERE ${index.where}`,
        );
      }
    });
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      for (const index of [...SWAP_INDEXES].reverse()) {
        await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${index.name}"`);
      }
    });
  }
}
