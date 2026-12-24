import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SparkSimulatorError } from '../../../support/spark-simulator/simulator-error';
import { lightningFeeSats } from '../../../support/spark-simulator/simulator-invoices';
import {
  LedgerState,
  Mutex,
  balanceOf,
  emptyLedger,
  parseLedger,
  readLedger,
} from '../../../support/spark-simulator/simulator-ledger';
import {
  DirectoryLedgerStore,
  LEDGER_FILE,
  LEDGER_TABLE,
  PostgresLedgerStore,
  ledgerStore,
} from '../../../support/spark-simulator/simulator-store';

const unavailable = new SparkSimulatorError('simulator-unavailable');
const invalid = new SparkSimulatorError('simulator-state-damaged');

const keep = (state: LedgerState) => ({ state, result: state.payments.length });

describe('Spark simulator ledger', () => {
  it('accepts only its own format with every part', () => {
    expect(parseLedger(emptyLedger())).toEqual(emptyLedger());
    for (const value of [
      null,
      [],
      { ...emptyLedger(), format: 'other' },
      { ...emptyLedger(), payments: {} },
      { ...emptyLedger(), payments: [{ id: 'x', identity: 'i', amount: 1.5, fees: 0 }] },
      { ...emptyLedger(), payments: [null] },
      { ...emptyLedger(), invoices: [] },
      { ...emptyLedger(), leaves: [] },
      { ...emptyLedger(), leaves: null },
      { ...emptyLedger(), registers: undefined },
    ]) {
      expect(() => parseLedger(value)).toThrow(invalid);
    }
  });

  it('reads a ledger stored before the simulator kept leaves with no leaf', () => {
    const before: Record<string, unknown> = { ...emptyLedger() };
    delete before.leaves;
    expect(parseLedger(before)).toEqual(emptyLedger());
  });

  it('counts completed receives and every published send of the wallet', () => {
    const state = emptyLedger();
    const payment = { timestamp: 0, method: 'spark' as const, fees: 0 };
    state.payments.push(
      { ...payment, id: '1', identity: 'a', paymentType: 'receive', status: 'completed', amount: 100 },
      { ...payment, id: '2', identity: 'a', paymentType: 'receive', status: 'pending', amount: 50 },
      { ...payment, id: '3', identity: 'a', paymentType: 'send', status: 'completed', amount: 30, fees: 2 },
      { ...payment, id: '4', identity: 'b', paymentType: 'receive', status: 'completed', amount: 1000 },
    );
    expect(balanceOf(state, 'a')).toBe(68);
    expect(balanceOf(state, 'c')).toBe(0);
  });

  it('runs transactions one at a time, also after one failed', async () => {
    const mutex = new Mutex();
    const order: string[] = [];
    const failed = mutex.run(async () => {
      order.push('first');
      throw new Error('boom');
    });
    const second = mutex.run(async () => {
      order.push('second');
      return 2;
    });
    await expect(failed).rejects.toThrow('boom');
    await expect(second).resolves.toBe(2);
    expect(order).toEqual(['first', 'second']);
  });

  it('charges 0.1 % for Lightning, at least 1 sat', () => {
    expect(lightningFeeSats(1)).toBe(1);
    expect(lightningFeeSats(1_000_001)).toBe(1_001);
  });
});

describe('Spark simulator directory store', () => {
  const dirs: string[] = [];
  const dir = async () => {
    const path = await mkdtemp(join(tmpdir(), 'spark-simulator-store-'));
    dirs.push(path);
    return path;
  };
  afterAll(async () => {
    await Promise.all(dirs.map((path) => rm(path, { recursive: true, force: true })));
  });

  it('starts with an empty ledger, creates its directory and keeps what a transaction stored', async () => {
    const store = new DirectoryLedgerStore(join(await dir(), 'nested'));
    await store.transaction((state) => {
      state.faucet.a = { day: '2026-12-18', sats: 1 };
      return { state, result: undefined };
    });
    expect(await readLedger(store, (state) => state.faucet)).toEqual({ a: { day: '2026-12-18', sats: 1 } });
    await store.close();
  });

  it('passes the error of the work unchanged and stores nothing of it', async () => {
    const store = new DirectoryLedgerStore(await dir());
    await expect(
      store.transaction((state) => {
        state.faucet.a = { day: 'x', sats: 1 };
        throw new Error('insufficient funds');
      }),
    ).rejects.toThrow('insufficient funds');
    expect(await readLedger(store, (state) => state.faucet)).toEqual({});
  });

  it('is unavailable when its file cannot be read or written', async () => {
    const path = await dir();
    await mkdir(join(path, LEDGER_FILE));
    await expect(new DirectoryLedgerStore(path).transaction(keep)).rejects.toEqual(unavailable);
    const readOnly = await dir();
    await mkdir(join(readOnly, `${LEDGER_FILE}.tmp`));
    await expect(new DirectoryLedgerStore(readOnly).transaction(keep)).rejects.toEqual(unavailable);
  });
});

type Query = { sql: string; params?: unknown[] };

/** A `pg` pool of one client that records the statements and answers them with `answer`. */
function fakePool(answer: (query: Query) => unknown, connect: () => Promise<void> = async () => undefined) {
  const queries: Query[] = [];
  const handlers: Record<string, (error: Error) => void> = {};
  const client = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      return { rows: answer({ sql, params }) ?? [] };
    }),
    release: jest.fn(),
  };
  const pool = {
    connect: jest.fn(async () => {
      await connect();
      return client;
    }),
    end: jest.fn(async () => undefined),
    on: jest.fn((event: string, handler: (error: Error) => void) => {
      handlers[event] = handler;
      return pool;
    }),
  };
  return { pool, client, queries, handlers };
}

describe('Spark simulator Postgres store', () => {
  const stored = (state: LedgerState = emptyLedger()) => [{ state: JSON.stringify(state) }];

  it('creates its table once, then locks, reads and writes the one row in a transaction', async () => {
    const { pool, queries, client, handlers } = fakePool(({ sql }) =>
      sql.startsWith('SELECT') ? stored() : undefined,
    );
    const store = new PostgresLedgerStore('postgres://spark@db/spark', () => pool as never);
    handlers.error(new Error('idle connection lost'));
    await expect(store.transaction(keep)).resolves.toBe(0);
    await expect(store.transaction(keep)).resolves.toBe(0);
    expect(queries.map((query) => query.sql.split(' ').slice(0, 3).join(' '))).toEqual([
      `CREATE TABLE IF`,
      `INSERT INTO "${LEDGER_TABLE}"`,
      'BEGIN',
      'SELECT "state"::text AS',
      `UPDATE "${LEDGER_TABLE}" SET`,
      'COMMIT',
      'BEGIN',
      'SELECT "state"::text AS',
      `UPDATE "${LEDGER_TABLE}" SET`,
      'COMMIT',
    ]);
    expect(queries[3].sql).toContain('FOR UPDATE');
    expect(client.release).toHaveBeenCalledTimes(2);
    await store.close();
    expect(pool.end).toHaveBeenCalled();
  });

  it('rolls back and passes the error of the work unchanged', async () => {
    const { pool, queries } = fakePool(({ sql }) => (sql.startsWith('SELECT') ? stored() : undefined));
    const store = new PostgresLedgerStore('postgres://x', () => pool as never);
    await expect(
      store.transaction(() => {
        throw new Error('insufficient funds');
      }),
    ).rejects.toThrow('insufficient funds');
    expect(queries.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('is unavailable when it cannot connect or a statement fails, and tries to create its table again', async () => {
    const down = fakePool(
      () => undefined,
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
    );
    await expect(new PostgresLedgerStore('postgres://x', () => down.pool as never).transaction(keep)).rejects.toEqual(
      unavailable,
    );
    let fail = true;
    const flaky = fakePool(({ sql }) => {
      if (sql === 'ROLLBACK') {
        throw new Error('no transaction');
      }
      if (sql.includes('CREATE TABLE') && fail) {
        fail = false;
        throw new Error('permission denied');
      }
      return sql.startsWith('SELECT') ? stored() : undefined;
    });
    const store = new PostgresLedgerStore('postgres://x', () => flaky.pool as never);
    await expect(store.transaction(keep)).rejects.toEqual(unavailable);
    await expect(store.transaction(keep)).resolves.toBe(0);
  });

  it('is invalid when its row holds no ledger', async () => {
    const { pool } = fakePool(({ sql }) => (sql.startsWith('SELECT') ? [{ state: '{"format":"x"}' }] : undefined));
    await expect(new PostgresLedgerStore('postgres://x', () => pool as never).transaction(keep)).rejects.toEqual(
      invalid,
    );
  });

  it('takes a table in the Postgres database of SPARK_STORAGE and a file in its directory', async () => {
    const postgres = ledgerStore({ kind: 'postgres', url: 'postgres://spark@127.0.0.1:1/spark' });
    expect(postgres).toBeInstanceOf(PostgresLedgerStore);
    await postgres.close();
    expect(ledgerStore({ kind: 'directory', path: '/var/lib/spark' })).toBeInstanceOf(DirectoryLedgerStore);
  });
});
