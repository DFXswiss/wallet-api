import { Pool, PoolConfig } from 'pg';
import { SyncDatabase } from '../../src/sync/database';
import { MemoryLogger } from './support/fakes';

function fakePool(fail?: string) {
  const statements: string[] = [];
  const client = {
    query: jest.fn(async (sql: string) => {
      statements.push(sql);
      if (sql === fail) {
        throw new Error(`${sql} failed`);
      }
      return { rows: [{ sql }] };
    }),
    release: jest.fn(),
  };
  const pool = {
    query: jest.fn(async (sql: string, params?: unknown[]) => ({ rows: [{ sql, params }] })),
    connect: jest.fn(async () => client),
    end: jest.fn(async () => undefined),
  };
  return { pool, client, statements };
}

describe('SyncDatabase', () => {
  it('answers the rows of a query', async () => {
    const { pool } = fakePool();
    const db = new SyncDatabase(pool);
    await expect(db.query('SELECT $1', [1])).resolves.toEqual([{ sql: 'SELECT $1', params: [1] }]);
    await expect(db.query('SELECT 1')).resolves.toEqual([{ sql: 'SELECT 1', params: [] }]);
  });

  it('commits a transaction that succeeds', async () => {
    const { pool, client, statements } = fakePool();
    const db = new SyncDatabase(pool);
    const result = await db.transaction(async (tx) => {
      await tx.query('UPDATE a SET b = $1', [2]);
      return tx.query('SELECT 1');
    });
    expect(result).toEqual([{ sql: 'SELECT 1' }]);
    expect(statements).toEqual(['BEGIN', 'UPDATE a SET b = $1', 'SELECT 1', 'COMMIT']);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back a transaction that throws, also when the rollback fails', async () => {
    const { pool, client, statements } = fakePool('ROLLBACK');
    const db = new SyncDatabase(pool);
    await expect(
      db.transaction(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(statements).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('closes the pool', async () => {
    const { pool } = fakePool();
    await new SyncDatabase(pool).close();
    expect(pool.end).toHaveBeenCalled();
  });

  it('connects a pg pool without opening a connection', async () => {
    const db = SyncDatabase.connect('postgres://nobody@127.0.0.1:1/none', new MemoryLogger());
    await db.close();
  });

  it('takes five connections by default, and as many as a part with a pool of its own names', async () => {
    const configs: PoolConfig[] = [];
    const create = (config: PoolConfig) => {
      configs.push(config);
      return new Pool(config);
    };
    const url = 'postgres://nobody@127.0.0.1:1/none';
    await SyncDatabase.connect(url, new MemoryLogger(), create).close();
    await SyncDatabase.connect(url, new MemoryLogger(), create, { applicationName: 'part', max: 1 }).close();
    await SyncDatabase.connect(url, new MemoryLogger(), create, { max: 1, idleTimeoutMs: 60_000 }).close();
    expect(configs).toEqual([
      { connectionString: url, application_name: 'wallet-sync', max: 5 },
      { connectionString: url, application_name: 'part', max: 1 },
      { connectionString: url, application_name: 'wallet-sync', max: 1, idleTimeoutMillis: 60_000 },
    ]);
  });

  it('logs an error of an idle connection, without the URL, and keeps the process running', async () => {
    const log = new MemoryLogger();
    let pool: Pool | undefined;
    const db = SyncDatabase.connect('postgres://sync:secret@127.0.0.1:1/wallet', log, (config) => {
      pool = new Pool(config);
      return pool;
    });
    const uncaught = jest.fn();
    process.on('uncaughtException', uncaught);
    try {
      // What pg does when an idle client loses its connection; without a listener this would throw.
      expect(() => pool?.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));
      expect(uncaught).not.toHaveBeenCalled();
      expect(log.entries).toEqual([
        {
          level: 'error',
          message: 'database connection lost',
          fields: {
            error: expect.objectContaining({ message: 'terminating connection due to administrator command' }),
          },
        },
      ]);
      expect(JSON.stringify(log.entries)).not.toContain('secret');
      // The pool stays usable: a later query is tried again (here it fails, since nobody listens).
      await expect(db.query('SELECT 1')).rejects.toThrow();
    } finally {
      process.off('uncaughtException', uncaught);
      await db.close();
    }
  });
});
