import { Client } from 'pg';
import { emptyLedger, readLedger } from '../../../../src/sync/spark/simulator/simulator-ledger';
import { LEDGER_TABLE, PostgresLedgerStore } from '../../../../src/sync/spark/simulator/simulator-store';
import { SparkSimulatorError } from '../../../../src/sync/spark/simulator/simulator-error';
import { testDatabaseUrl } from '../../support/database';

/** The simulator's own database next to the test database: `<name>_spark_simulator`, made afresh. */
function storageUrl(): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `${url.pathname}_spark_simulator`;
  return url.toString();
}

/**
 * The simulator's ledger in a Postgres database of its own (`SPARK_STORAGE`), on a real server: the table is created on
 * first use, transactions of two stores (two processes) never interleave, and a damaged row fails closed. Needs
 * SYNC_TEST_DATABASE_URL with a role that may create databases.
 */
describe('Spark simulator Postgres store (database)', () => {
  const stores: PostgresLedgerStore[] = [];
  const store = () => {
    const created = new PostgresLedgerStore(storageUrl());
    stores.push(created);
    return created;
  };

  beforeAll(async () => {
    const name = decodeURIComponent(new URL(storageUrl()).pathname.slice(1));
    const admin = new Client({ connectionString: testDatabaseUrl() });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.query(`CREATE DATABASE "${name}"`);
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    await Promise.all(stores.map((created) => created.close()));
  });

  it('creates its table, starts empty and keeps what a transaction stored', async () => {
    const first = store();
    expect(await readLedger(first, (state) => state)).toEqual(emptyLedger());
    await first.transaction((state) => {
      state.faucet.a = { day: '2026-12-18', sats: 5 };
      return { state, result: undefined };
    });
    expect(await readLedger(store(), (state) => state.faucet)).toEqual({ a: { day: '2026-12-18', sats: 5 } });
  });

  it('serialises the transactions of two stores on the row lock', async () => {
    const [one, two] = [store(), store()];
    const bump = (target: PostgresLedgerStore) =>
      target.transaction((state) => {
        state.registers.x = { day: 'd', count: (state.registers.x?.count ?? 0) + 1 };
        return { state, result: undefined };
      });
    await Promise.all(Array.from({ length: 20 }, (_, index) => bump(index % 2 === 0 ? one : two)));
    expect(await readLedger(one, (state) => state.registers.x.count)).toBe(20);
  });

  it('fails closed on a row that holds no ledger, and when the database is unreachable', async () => {
    const client = new Client({ connectionString: storageUrl() });
    await client.connect();
    try {
      await client.query(`UPDATE "${LEDGER_TABLE}" SET "state" = '{"format":"other"}'::jsonb`);
    } finally {
      await client.end();
    }
    await expect(readLedger(store(), () => undefined)).rejects.toEqual(
      new SparkSimulatorError('simulator-state-invalid'),
    );
    const unreachable = new PostgresLedgerStore('postgres://nobody@127.0.0.1:1/none');
    stores.push(unreachable);
    await expect(readLedger(unreachable, () => undefined)).rejects.toEqual(
      new SparkSimulatorError('simulator-unavailable'),
    );
  });
});
