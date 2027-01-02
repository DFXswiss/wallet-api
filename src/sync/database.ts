import { Pool, PoolClient, PoolConfig, QueryResultRow } from 'pg';
import type { SyncLogger } from './logger';

/** Anything that runs SQL: the pool or one transaction. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

type PoolLike = {
  query(sql: string, params?: unknown[]): Promise<{ rows: QueryResultRow[] }>;
  connect(): Promise<Pick<PoolClient, 'query' | 'release'>>;
  end(): Promise<void>;
};

/**
 * The database of wallet-api as the sync service sees it, through its own role. It is the only thing the sync service
 * and the endpoints share (docs/architecture-rule.md).
 */
export class SyncDatabase implements Queryable {
  constructor(private readonly pool: PoolLike) {}

  /**
   * A pool of the sync service's database role. An idle connection that breaks (database restart, failover, network)
   * makes the pool emit `error`; without a listener Node would end the process. It is logged instead (never with the
   * URL); the pool opens a new connection for the next query, and the `database` job reports the outage meanwhile.
   *
   * `options` is for a part that needs connections of its own, under a name of its own in `pg_stat_activity`;
   * `idleTimeoutMs` is how long the pool keeps a connection nobody uses (without it the 10 s of `pg`).
   */
  static connect(
    url: string,
    log: SyncLogger,
    createPool: (config: PoolConfig) => Pool = (config) => new Pool(config),
    {
      applicationName = 'wallet-sync',
      max = 5,
      idleTimeoutMs,
    }: { applicationName?: string; max?: number; idleTimeoutMs?: number } = {},
  ): SyncDatabase {
    const pool = createPool({
      connectionString: url,
      application_name: applicationName,
      max,
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMillis: idleTimeoutMs }),
    });
    pool.on('error', (error) => log.error('database connection lost', { error }));
    return new SyncDatabase(pool);
  }

  async query<R extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []): Promise<R[]> {
    const result = await this.pool.query(sql, [...params]);
    return result.rows as R[];
  }

  /** Runs `work` in one database transaction; rolls back when it throws. */
  async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: Queryable = {
        query: async <R extends QueryResultRow>(sql: string, params: readonly unknown[] = []) =>
          (await client.query(sql, [...params])).rows as R[],
      };
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
