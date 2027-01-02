import { DataSource } from 'typeorm';

/** What a store reads through: the DataSource, or the query runner of a snapshot. */
export type Queryable = { query(sql: string, parameters?: any[]): Promise<any> };

/**
 * `read` with one committed state for all of its queries: in a snapshot of its own when `db` is the DataSource, and as it
 * is when `db` is a query runner, which is a snapshot already when its caller opened one.
 */
export function inSnapshot<T>(db: Queryable, read: (db: Queryable) => Promise<T>): Promise<T> {
  return db instanceof DataSource ? readSnapshot(db, read) : read(db);
}

/**
 * Runs `read` in one read-only database transaction with the isolation level repeatable read: every query of `read`
 * sees the same committed state, so what the sync service writes in one transaction meanwhile is in all of its reads
 * or in none. A write inside `read` fails.
 */
export async function readSnapshot<T>(source: DataSource, read: (db: Queryable) => Promise<T>): Promise<T> {
  const runner = source.createQueryRunner();
  await runner.connect();
  try {
    await runner.query('START TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    let result: T;
    try {
      result = await read(runner);
    } catch (error) {
      await runner.query('ROLLBACK');
      throw error;
    }
    await runner.query('COMMIT');
    return result;
  } finally {
    await runner.release();
  }
}
