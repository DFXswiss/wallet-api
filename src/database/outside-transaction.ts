import type { QueryRunner } from 'typeorm';

/**
 * Runs `work` of a migration outside a transaction, for `CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY`. The
 * runner has one transaction for all pending migrations, so it is committed first and a new one is opened behind the
 * work, in which the runner records the migration. Without an open transaction nothing is committed and none is opened.
 * Why this is safe says `1799512100000-DfxSwapIndexes`, which has the same function for itself.
 *
 * It stands here and not in the file of a migration: TypeORM takes every function such a file exports for a migration
 * and calls it with `new` (`src/app.module.ts` loads the folder), which an async function refuses.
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
