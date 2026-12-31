import { DataSource, Migration } from 'typeorm';

/** The advisory lock of a migration run: one session of a database runs or undoes migrations at a time. */
export const MIGRATION_ADVISORY_LOCK = 481201050;

/** The pause between two attempts to take {@link MIGRATION_ADVISORY_LOCK}. */
export const MIGRATION_LOCK_RETRY_MS = 250;

type MigrationOptions = { transaction?: 'all' | 'none' | 'each'; fake?: boolean };

/**
 * The data source that runs the migrations: of the start of wallet-api and of the migration CLI (`src/data-source.ts`)
 * and of the tests (`freshSchema`). It runs and undoes migrations as TypeORM does, one runner of a database at a time.
 *
 * Why. Two containers of wallet-api can start at the same time, and each runs the migrations first. Without this both
 * read the same list of pending migrations and both apply it: the second fails on what the first created, or records a
 * repeatable migration a second time. And a migration that builds an index concurrently
 * (`1799512100000-DfxSwapIndexes`) has to wait for every session that holds a snapshot older than its build.
 *
 * How. A session of its own takes {@link MIGRATION_ADVISORY_LOCK} before TypeORM reads which migrations are pending,
 * and gives it back after TypeORM committed their records. It asks with `pg_try_advisory_lock`, which answers at once,
 * and pauses between two attempts outside the database: a runner that waits has no open statement, no transaction and
 * no snapshot, so the concurrent build of the runner that works never waits for it. A statement that waits for the
 * lock (`pg_advisory_lock`) would hold its snapshot while it waits; the build would wait for that snapshot and the
 * statement for the lock of the builder, which Postgres ends as a deadlock. The runner that gets the lock after
 * another one finished finds nothing pending and does nothing.
 *
 * The lock is one of the session, not of a transaction: the run commits in between when a migration leaves its
 * transaction. It ends with its session, so a runner that dies holds nothing back.
 */
export class WalletMigrationSource extends DataSource {
  /** The pause between two attempts to take the lock; a test replaces it to see a runner wait. */
  betweenLockAttempts: () => Promise<void> = () =>
    new Promise((resolve) => setTimeout(resolve, MIGRATION_LOCK_RETRY_MS));

  override runMigrations(options?: MigrationOptions): Promise<Migration[]> {
    return this.oneRunnerAtATime(() => super.runMigrations(options));
  }

  override undoLastMigration(options?: MigrationOptions): Promise<void> {
    return this.oneRunnerAtATime(() => super.undoLastMigration(options));
  }

  private async oneRunnerAtATime<T>(run: () => Promise<T>): Promise<T> {
    const session = this.createQueryRunner();
    try {
      for (;;) {
        const [{ locked }]: { locked: boolean }[] = await session.query(
          `SELECT pg_try_advisory_lock($1::bigint) AS "locked"`,
          [MIGRATION_ADVISORY_LOCK],
        );
        if (locked) {
          break;
        }
        await this.betweenLockAttempts();
      }
      try {
        return await run();
      } finally {
        await session.query(`SELECT pg_advisory_unlock($1::bigint)`, [MIGRATION_ADVISORY_LOCK]);
      }
    } finally {
      await session.release();
    }
  }
}
