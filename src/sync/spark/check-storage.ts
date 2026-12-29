import { Socket } from 'net';
import { Client, QueryResultRow } from 'pg';
import type { SyncLogger } from '../logger';
import type { SessionStorage } from './claim-leaves';
import { Limiter } from './limiter';

type Connection = { client: Client; socket: Socket };

/**
 * The connections the checks read the operator sessions over: two of their own, so that stalled reads take none from
 * the sign context of a send or a claim. They are no `Pool`, which cannot end a wait for a connection or a login that
 * stalls: here the signal of a read closes its connection at once, whether it still connects or runs the query, and a
 * read whose signal is aborted before its turn takes none.
 */
export class CheckStorage implements SessionStorage {
  private readonly limiter = new Limiter(2);
  private readonly idle: Connection[] = [];

  constructor(
    private readonly url: string,
    private readonly log: SyncLogger,
  ) {}

  query<R extends QueryResultRow>(sql: string, params: readonly unknown[] = [], signal?: AbortSignal): Promise<R[]> {
    return this.limiter.run(async () => {
      signal?.throwIfAborted();
      const kept = this.idle.pop();
      const connection = kept ?? this.create();
      const end = () => void connection.socket.destroy();
      signal?.addEventListener('abort', end, { once: true });
      try {
        if (!kept) {
          await connection.client.connect();
        }
        const { rows } = await connection.client.query(sql, [...params]);
        signal?.throwIfAborted();
        this.idle.push(connection);
        return rows as R[];
      } catch (error) {
        end();
        throw error;
      } finally {
        signal?.removeEventListener('abort', end);
      }
    });
  }

  /** Closes the connections; the checks, and with them their reads, have ended before. */
  async close(): Promise<void> {
    await Promise.all(this.idle.splice(0).map(({ client }) => client.end()));
  }

  private create(): Connection {
    const socket = new Socket();
    const client = new Client({
      connectionString: this.url,
      application_name: 'wallet-sync',
      stream: () => socket,
    });
    const connection = { client, socket };
    // Without a listener a connection that breaks would end the process. A read that runs on it fails by itself.
    client.on('error', (error: Error) => {
      const index = this.idle.indexOf(connection);
      if (index >= 0) {
        this.idle.splice(index, 1);
        this.log.error('database connection lost', { error });
      }
    });
    return connection;
  }
}
