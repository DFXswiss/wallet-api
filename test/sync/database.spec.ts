import { SyncDatabase } from '../../src/sync/database';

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
    const db = SyncDatabase.connect('postgres://nobody@127.0.0.1:1/none');
    await db.close();
  });
});
