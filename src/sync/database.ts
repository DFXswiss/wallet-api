import { Pool, PoolClient, QueryResultRow } from 'pg';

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

  static connect(url: string): SyncDatabase {
    return new SyncDatabase(new Pool({ connectionString: url, application_name: 'wallet-sync', max: 5 }));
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
