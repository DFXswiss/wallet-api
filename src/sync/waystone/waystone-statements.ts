import type { QueryResultRow } from 'pg';
import type { Queryable } from '../database';
import { RUN_TIME_USED_UP, RunOverError } from './waystone-node-client';

/**
 * The longest one statement of a run of either job takes in the database, the wait for a lock included, and all statements
 * of the transaction after a run together (`afterRun`). With the time of a run, that transaction and the pause between two
 * runs it stays below the age at which wallet-api takes the state of the node for old (60 s, `NODE_STATE_MAX_AGE_SECONDS`).
 */
export const STATEMENT_LIMIT_MS = 4_000;

/**
 * The bound of the transaction after a run, which writes the state of the node and a missed scan: what is left of one
 * `STATEMENT_LIMIT_MS` from now on, so its statements take no longer together than one alone may.
 */
export function afterRun(clock: () => number): () => number {
  const end = clock() + STATEMENT_LIMIT_MS;
  return () => end - clock();
}

/** The code of a statement that `statement_timeout` ended (`query_canceled`). */
const QUERY_CANCELED = '57014';

/**
 * The transaction `tx` with a bound on its statements: each takes at most `STATEMENT_LIMIT_MS` and never more than what
 * is left of the run (`leftMs`), and with nothing left none is sent. The bound is `statement_timeout` for this
 * transaction only (`set_config(..., true)`), so the connection goes back to the pool without it; it also holds for the
 * `COMMIT`. A statement that runs into it fails, and with it the run, which rolls back: as `RunOverError` where the
 * time of the run ended it.
 */
export function boundedStatements(tx: Queryable, leftMs: () => number = () => Infinity): Queryable {
  let current: number | undefined;
  return {
    query: async <R extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []) => {
      // Whole milliseconds, and never 0: that would mean no limit at all.
      const bound = Math.min(STATEMENT_LIMIT_MS, Math.floor(leftMs()));
      if (bound <= 0) {
        throw new RunOverError(RUN_TIME_USED_UP);
      }
      if (bound !== current) {
        await tx.query(`SELECT set_config('statement_timeout', $1, true)`, [`${bound}ms`]);
        current = bound;
      }
      try {
        return await tx.query<R>(sql, params);
      } catch (error) {
        if (bound < STATEMENT_LIMIT_MS && (error as { code?: unknown }).code === QUERY_CANCELED) {
          throw new RunOverError(RUN_TIME_USED_UP);
        }
        throw error;
      }
    },
  };
}
