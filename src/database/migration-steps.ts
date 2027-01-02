import type { QueryRunner } from 'typeorm';

/** How long one attempt of {@link lockTables} waits for one table: below the second after which Postgres ends a deadlock. */
export const TABLE_LOCK_TIMEOUT_MS = 200;

/** The pause between two attempts of {@link lockTables}, in which the sessions that waited behind it run. */
export const TABLE_LOCK_PAUSE_MS = 100;

/** Attempts of {@link lockTables} before the migration fails; the next start of the service runs it again. */
export const TABLE_LOCK_ATTEMPTS = 600;

/** `lock_not_available` (the timeout) and `deadlock_detected`. */
const LOCK_REFUSED: readonly unknown[] = ['55P03', '40P01'];

/** A table and the lock a migration needs of it. */
export type TableLock = { table: string; mode: 'ACCESS EXCLUSIVE' | 'SHARE ROW EXCLUSIVE' };

/**
 * Takes every table lock a migration needs at its start, or none. A migration that changes one table after the other
 * waits for a later table while it holds the earlier ones, and a session that writes the same tables in another order
 * then waits in a circle with it. Here an attempt that does not get a table within {@link TABLE_LOCK_TIMEOUT_MS} gives all
 * of them back, lets the other sessions run and starts again, so no session ever waits longer for an attempt than that
 * per table, and Postgres has no deadlock to end. The tables are locked in the order of `locks`.
 *
 * Inside the open transaction of the migration runner; without one (a test that calls a migration directly) every
 * statement is a transaction of its own and there is nothing to hold.
 */
export async function lockTables(
  queryRunner: QueryRunner,
  locks: readonly TableLock[],
  attempts = TABLE_LOCK_ATTEMPTS,
): Promise<void> {
  if (!queryRunner.isTransactionActive) {
    return;
  }
  const [{ before }]: { before: string }[] = await queryRunner.query(
    `SELECT current_setting('lock_timeout') AS "before"`,
  );
  for (let attempt = 1; ; attempt++) {
    await queryRunner.query('SAVEPOINT "table_locks"');
    try {
      await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [`${TABLE_LOCK_TIMEOUT_MS}ms`]);
      for (const { table, mode } of locks) {
        await queryRunner.query(`LOCK TABLE "${table}" IN ${mode} MODE`);
      }
      await queryRunner.query(`SELECT set_config('lock_timeout', $1, true)`, [before]);
      await queryRunner.query('RELEASE SAVEPOINT "table_locks"');
      return;
    } catch (error) {
      await queryRunner.query('ROLLBACK TO SAVEPOINT "table_locks"');
      if (!LOCK_REFUSED.includes((error as { code?: unknown }).code) || attempt >= attempts) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, TABLE_LOCK_PAUSE_MS));
  }
}

/** An index as {@link buildIndex} builds it; `on` is what follows `ON`. */
export type IndexDefinition = { name: string; on: string };

/** Whether the index exists and is not valid: what an interrupted concurrent build or drop leaves. */
export async function isInvalidIndex(queryRunner: QueryRunner, name: string): Promise<boolean> {
  const rows: unknown[] = await queryRunner.query(
    `SELECT 1 FROM pg_index WHERE "indexrelid" = to_regclass($1) AND NOT ("indisvalid" AND "indisready")`,
    [`"${name}"`],
  );
  return rows.length > 0;
}

/**
 * Builds the index without a lock that stops a write, outside a transaction. Repeatable: a valid index stays, and one an
 * interrupted build left `INVALID`, which `IF NOT EXISTS` would accept, is dropped and built again.
 */
export async function buildIndex(queryRunner: QueryRunner, { name, on }: IndexDefinition): Promise<void> {
  if (await isInvalidIndex(queryRunner, name)) {
    await queryRunner.query(`DROP INDEX CONCURRENTLY "${name}"`);
  }
  await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON ${on}`);
}
