import { Pool, QueryResultRow } from 'pg';
import type { SyncLogger } from '../logger';
import { SessionStorage, WAITING_QUERY_TIMEOUT_MS } from './claim-leaves';

/**
 * The connections the checks read the operator sessions over: two of their own, so that stalled reads take none from
 * the sign context of a send or a claim. The signal of a read covers the wait for a connection and the query: once it
 * is aborted, the read holds no connection any more.
 */
export class CheckStorage implements SessionStorage {
  private readonly pool: Pool;

  constructor(url: string, log: SyncLogger) {
    this.pool = new Pool({
      connectionString: url,
      application_name: 'wallet-sync',
      max: 2,
      connectionTimeoutMillis: WAITING_QUERY_TIMEOUT_MS,
    });
    // As in `SyncDatabase.connect`: without a listener an idle connection that breaks would end the process.
    this.pool.on('error', (error) => log.error('database connection lost', { error }));
  }

  async query<R extends QueryResultRow>(
    sql: string,
    params: readonly unknown[] = [],
    signal?: AbortSignal,
  ): Promise<R[]> {
    const client = await this.pool.connect();
    let held = true;
    const release = (close: boolean) => {
      if (held) {
        held = false;
        client.release(close);
      }
    };
    // Closes the connection, which ends a query that runs on it.
    const end = () => release(true);
    client.on('error', end);
    signal?.addEventListener('abort', end, { once: true });
    try {
      signal?.throwIfAborted();
      return (await client.query<R>(sql, [...params])).rows;
    } catch (error) {
      end();
      throw error;
    } finally {
      signal?.removeEventListener('abort', end);
      client.removeListener('error', end);
      release(false);
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
