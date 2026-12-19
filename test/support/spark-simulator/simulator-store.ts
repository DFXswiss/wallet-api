import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { SIMULATOR_ERRORS, SparkSimulatorError } from './simulator-error';
import { LedgerState, LedgerStore, Mutex, emptyLedger, parseLedger } from './simulator-ledger';

/** The file of the ledger in the directory of `SPARK_STORAGE`. */
export const LEDGER_FILE = 'spark-simulator-ledger.json';

/** The table of the ledger in the database of `SPARK_STORAGE`, which the simulator alone uses. */
export const LEDGER_TABLE = 'spark_simulator_ledger';

const unavailable = () => new SparkSimulatorError(SIMULATOR_ERRORS.unavailable);

/** An error of the work itself (insufficient funds, an unknown package), which passes unchanged. */
class WorkError {
  constructor(readonly error: unknown) {}
}

function runWork<T>(work: (state: LedgerState) => { state: LedgerState; result: T }, state: LedgerState) {
  try {
    return work(state);
  } catch (error) {
    throw new WorkError(error);
  }
}

/**
 * The error a failed transaction reports: the work's own error unchanged, the simulator's own (an invalid state), and
 * `simulator-unavailable` for anything else (a failed read, write or query).
 */
function transactionError(error: unknown): unknown {
  if (error instanceof WorkError) {
    return error.error;
  }
  return error instanceof SparkSimulatorError ? error : unavailable();
}

function parseDocument(text: string): LedgerState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SparkSimulatorError(SIMULATOR_ERRORS.stateInvalid);
  }
  return parseLedger(value);
}

/**
 * The ledger as one JSON file in a directory. A transaction reads the file (none yet: an empty ledger), and replaces it
 * by writing a new file and renaming it over the old one, so a crash leaves the old or the new ledger, never half of
 * one. One process only (the sync service of the environment); within it, transactions run one at a time.
 */
export class DirectoryLedgerStore implements LedgerStore {
  private readonly mutex = new Mutex();
  private readonly file: string;

  constructor(private readonly directory: string) {
    this.file = join(directory, LEDGER_FILE);
  }

  transaction<T>(work: (state: LedgerState) => { state: LedgerState; result: T }): Promise<T> {
    return this.mutex.run(async () => {
      try {
        const done = runWork(work, await this.read());
        await mkdir(this.directory, { recursive: true });
        await writeFile(`${this.file}.tmp`, JSON.stringify(done.state));
        await rename(`${this.file}.tmp`, this.file);
        return done.result;
      } catch (error) {
        throw transactionError(error);
      }
    });
  }

  private async read(): Promise<LedgerState> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptyLedger();
      }
      throw unavailable();
    }
    return parseDocument(text);
  }

  async close(): Promise<void> {
    // Nothing is held open between transactions.
  }
}

export type PostgresPoolFactory = (url: string) => Pick<Pool, 'connect' | 'end' | 'on'>;

const defaultPool: PostgresPoolFactory = (url) => new Pool({ connectionString: url, max: 2 });

/**
 * The ledger as one row of LEDGER_TABLE in the database of `SPARK_STORAGE` (a database of its own: the sync service
 * refuses the databases of wallet-api and of the sync service, `spark-config.ts`). The table is created on first use. A
 * transaction locks the row (`FOR UPDATE`), so even two processes never interleave.
 */
export class PostgresLedgerStore implements LedgerStore {
  private readonly pool: Pick<Pool, 'connect' | 'end' | 'on'>;
  private ready?: Promise<void>;

  constructor(url: string, poolFactory: PostgresPoolFactory = defaultPool) {
    this.pool = poolFactory(url);
    // An idle connection that breaks is dropped by the pool; the next transaction reports it.
    this.pool.on('error', () => undefined);
  }

  async transaction<T>(work: (state: LedgerState) => { state: LedgerState; result: T }): Promise<T> {
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch {
      throw unavailable();
    }
    try {
      await this.prepare(client);
      await client.query('BEGIN');
      const { rows } = await client.query<{ state: string }>(
        `SELECT "state"::text AS "state" FROM "${LEDGER_TABLE}" WHERE "id" = 1 FOR UPDATE`,
      );
      const done = runWork(work, parseDocument(rows[0].state));
      await client.query(`UPDATE "${LEDGER_TABLE}" SET "state" = $1::jsonb, "updated_at" = now() WHERE "id" = 1`, [
        JSON.stringify(done.state),
      ]);
      await client.query('COMMIT');
      return done.result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw transactionError(error);
    } finally {
      client.release();
    }
  }

  /** Creates the table and its one row once per process; a failed attempt is tried again by the next transaction. */
  private prepare(client: PoolClient): Promise<void> {
    if (!this.ready) {
      const ready = (async () => {
        await client.query(
          `CREATE TABLE IF NOT EXISTS "${LEDGER_TABLE}" (
             "id" smallint PRIMARY KEY CHECK ("id" = 1),
             "state" jsonb NOT NULL,
             "updated_at" timestamptz NOT NULL DEFAULT now()
           )`,
        );
        await client.query(
          `INSERT INTO "${LEDGER_TABLE}" ("id", "state") VALUES (1, $1::jsonb) ON CONFLICT DO NOTHING`,
          [JSON.stringify(emptyLedger())],
        );
      })();
      ready.catch(() => {
        this.ready = undefined;
      });
      this.ready = ready;
    }
    return this.ready;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** The store for `SPARK_STORAGE`: a table in its Postgres database, or a file in its directory. */
export function ledgerStore(
  storage: { kind: 'postgres'; url: string } | { kind: 'directory'; path: string },
  poolFactory?: PostgresPoolFactory,
): LedgerStore {
  return storage.kind === 'postgres'
    ? new PostgresLedgerStore(storage.url, poolFactory)
    : new DirectoryLedgerStore(storage.path);
}
