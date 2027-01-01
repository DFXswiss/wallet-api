import { DataSource } from 'typeorm';
import { PREPARE_EXPIRES_AT } from '../../src/bitcoin/bitcoin-limits';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LIVE_ROW_TRIGGERS } from '../../src/migrations/1799210000000-LiveAccountEvents';
import { PreparedPaymentNoTimeLimit1799562480000 } from '../../src/migrations/1799562480000-PreparedPaymentNoTimeLimit';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { SyncDatabase } from '../../src/sync/database';
import { freshSchema, testDatabaseUrl } from './support/database';
import { MemoryLogger } from './support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';

describe('migration PreparedPaymentNoTimeLimit1799562480000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  afterAll(async () => {
    await source?.destroy();
  });

  /** A prepared payment named by its txid, with its end `minutes` from now. */
  const insert = (byte: string, minutes: number, submitted: boolean) =>
    source.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at", "submitted_at")
       VALUES ($1, 'BitcoinRegtest', $2, 'p', '[]', '[]', 1, 1, 1, now() + make_interval(mins => $3),
         CASE WHEN $4::boolean THEN now() END)`,
      [ACCOUNT, byte.repeat(64), minutes, submitted],
    );

  const databaseNow = async (): Promise<Date> => (await source.query('SELECT clock_timestamp() AS "now"'))[0].now;

  const ends = async () =>
    new Map<string, Date>(
      (await source.query(`SELECT "txid", "expires_at" FROM "bitcoin_prepared_payment"`)).map(
        (row: { txid: string; expires_at: Date }) => [row.txid[0], row.expires_at],
      ),
    );

  it('adds the columns with their checks, for the roles that read and write them, and the indexes', async () => {
    const [grants] = await source.query(
      `SELECT has_column_privilege($1, 'btc_fee_estimate', 'relay_fee_rate', 'SELECT') AS "read",
              has_column_privilege($2, 'btc_fee_estimate', 'relay_fee_rate', 'UPDATE') AS "write",
              has_column_privilege($1, 'btc_fee_estimate', 'relay_fee_synced_at', 'SELECT') AS "readTime",
              has_column_privilege($2, 'btc_fee_estimate', 'relay_fee_synced_at', 'UPDATE') AS "writeTime",
              has_column_privilege($1, 'bitcoin_prepared_payment', 'end_reason', 'UPDATE') AS "end"`,
      [API_ROLE, SYNC_ROLE],
    );
    expect(grants).toEqual({ read: true, write: true, readTime: true, writeTime: true, end: true });
    expect(
      await source.query(
        `SELECT "indexdef" FROM pg_indexes WHERE "indexname" IN ('IDX_bitcoin_prepared_payment_unsubmitted_account',
           'IDX_bitcoin_prepared_payment_txid') ORDER BY "indexname"`,
      ),
    ).toEqual([
      {
        indexdef:
          'CREATE INDEX "IDX_bitcoin_prepared_payment_txid" ON public.bitcoin_prepared_payment ' +
          'USING btree (blockchain, txid, submitted_at, wallet_account_id, id)',
      },
      {
        indexdef:
          'CREATE INDEX "IDX_bitcoin_prepared_payment_unsubmitted_account" ON public.bitcoin_prepared_payment ' +
          'USING btree (wallet_account_id, expires_at) WHERE (submitted_at IS NULL)',
      },
    ]);
    await insert('a', 5, false);
    await expect(source.query(`UPDATE "bitcoin_prepared_payment" SET "end_reason" = 'elapsed'`)).rejects.toThrow(
      'CHK_bitcoin_prepared_payment_end_reason',
    );
    for (const reason of ['released', 'superseded', 'inputsSpent', 'feeTooLow', null]) {
      await source.query(`UPDATE "bitcoin_prepared_payment" SET "end_reason" = $1`, [reason]);
    }
    const fee = (rate: number | null, synced: string) =>
      source.query(
        `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "relay_fee_rate", "relay_fee_synced_at", "synced_at")
         VALUES ('BitcoinRegtest', '{}', $1, ${synced}, now())`,
        [rate],
      );
    await expect(fee(0, 'now()')).rejects.toThrow('CHK_btc_fee_estimate_relay_fee_rate');
    // The rate and its own sync time are there together or not at all.
    await expect(fee(1, 'NULL')).rejects.toThrow('CHK_btc_fee_estimate_relay_fee_synced');
    await expect(fee(null, 'now()')).rejects.toThrow('CHK_btc_fee_estimate_relay_fee_synced');
    await source.query('DELETE FROM "bitcoin_prepared_payment"');
  });

  it('takes the end time of the live unsubmitted payments only, and gives them one again on the way down', async () => {
    const migration = new PreparedPaymentNoTimeLimit1799562480000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      await insert('a', 5, false);
      await insert('b', -5, false);
      await insert('c', 5, true);
      // One the provider of OpenCryptoPay broadcasts ends with its quote, before and after.
      await insert('d', 3, false);
      await source.query(`UPDATE "bitcoin_prepared_payment" SET "handover_until" = "expires_at" WHERE "txid" = $1`, [
        'd'.repeat(64),
      ]);
      const before = await ends();
      await migration.up(runner);
      const after = await ends();
      expect(after.get('a')?.toISOString()).toBe(PREPARE_EXPIRES_AT);
      expect(after.get('b')).toEqual(before.get('b'));
      expect(after.get('c')).toEqual(before.get('c'));
      expect(after.get('d')).toEqual(before.get('d'));
      // 10 minutes from the time of the statement, which the database clock before and after it bounds however long it
      // takes.
      const from = await databaseNow();
      await migration.down(runner);
      const to = await databaseNow();
      const down = await ends();
      const start = (down.get('a') as Date).getTime() - 10 * 60_000;
      expect(start >= from.getTime() && start <= to.getTime()).toBe(true);
      expect(down.get('b')).toEqual(before.get('b'));
      expect(down.get('d')).toEqual(before.get('d'));
      await migration.up(runner);
      expect((await ends()).get('a')?.toISOString()).toBe(PREPARE_EXPIRES_AT);
    } finally {
      await runner.release();
    }
  });

  // An API container of the image before serves requests until it is replaced: what it ends while the pending migrations
  // already run must stay ended, else a signed submit is accepted after its client was told that nothing was sent.
  it('keeps every payment ended that ended after the transaction of the migration began, up and down', async () => {
    const migration = new PreparedPaymentNoTimeLimit1799562480000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      await source.query('DELETE FROM "bitcoin_prepared_payment"');
      await insert('a', 5, false);
      await insert('b', 5, false);
      await runner.startTransaction();
      const [{ start }] = await runner.query('SELECT now() AS "start"');
      // The release of the image before, on another connection, committed before the migration locks the table.
      await source.query(`UPDATE "bitcoin_prepared_payment" SET "expires_at" = clock_timestamp() WHERE "txid" = $1`, [
        'b'.repeat(64),
      ]);
      const released = (await ends()).get('b') as Date;
      expect(released.getTime()).toBeGreaterThanOrEqual((start as Date).getTime());
      await migration.up(runner);
      await runner.commitTransaction();
      const after = await ends();
      expect(after.get('a')?.toISOString()).toBe(PREPARE_EXPIRES_AT);
      expect(after.get('b')).toEqual(released);

      // A release that waits for the lock of the migration ends the payment right after it.
      await migration.down(runner);
      await runner.startTransaction();
      await migration.up(runner);
      const waiting = source.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() WHERE "txid" = $1 AND "expires_at" > now()`,
        ['a'.repeat(64)],
      );
      await runner.commitTransaction();
      await waiting;
      const ended = (await ends()).get('a') as Date;
      expect(ended <= (await databaseNow())).toBe(true);

      await migration.down(runner);
      expect((await ends()).get('a')).toEqual(ended);
      expect((await ends()).get('b')).toEqual(released);
      await migration.up(runner);
      expect((await ends()).get('a')).toEqual(ended);
      expect((await ends()).get('b')).toEqual(released);
    } finally {
      if (runner.isTransactionActive) {
        await runner.rollbackTransaction();
      }
      await runner.release();
    }
  });

  it('changes the condition of the trigger of outgoing payments, and gives the one of before back', async () => {
    const migration = new PreparedPaymentNoTimeLimit1799562480000();
    const runner = source.createQueryRunner();
    const definition = async (name: string): Promise<string> =>
      (
        await runner.query(`SELECT pg_get_triggerdef("oid") AS "sql" FROM pg_trigger WHERE "tgname" = $1`, [name])
      )[0].sql.replace(name, 'trigger');
    const before = LIVE_ROW_TRIGGERS.find((trigger) => trigger.name === 'live_outgoing_update');
    try {
      const up = await definition('live_outgoing_update');
      expect(up).toContain('last_error');
      await migration.down(runner);
      await runner.query(
        `CREATE TRIGGER "reference" AFTER UPDATE ON "btc_outgoing_transaction"
         FOR EACH ROW WHEN (${before?.when}) EXECUTE FUNCTION "live_account_row_changed"('chain')`,
      );
      expect(await definition('live_outgoing_update')).toBe(await definition('reference'));
      await runner.query(`DROP TRIGGER "reference" ON "btc_outgoing_transaction"`);
      await migration.up(runner);
      expect(await definition('live_outgoing_update')).toBe(up);
    } finally {
      await runner.release();
    }
  });

  // The sync service is a container of its own: a new one can start before the migration, or still run after `down()`.
  it('leaves the sync service able to store the estimates before the migration and after its down()', async () => {
    const migration = new PreparedPaymentNoTimeLimit1799562480000();
    const runner = source.createQueryRunner();
    const database = SyncDatabase.connect(testDatabaseUrl(), new MemoryLogger());
    const store = new BitcoinStore(database, 'BitcoinRegtest');
    const stored = async () => (await source.query('SELECT * FROM "btc_fee_estimate"'))[0];
    try {
      await migration.down(runner);
      await store.saveFees({ '1': 2 }, null, 1);
      await store.saveFees({ '1': 3 }, null, 1);
      expect(await stored()).toMatchObject({ estimates: { '1': 3 } });
      expect(await stored()).not.toHaveProperty('relay_fee_rate');
      // Nor does the address job fail without the table of the marks.
      await expect(store.takeAddressWakes()).resolves.toEqual([]);
      await migration.up(runner);
      await store.saveFees({ '1': 4 }, null, 1);
      expect(await stored()).toMatchObject({ estimates: { '1': 4 }, relay_fee_rate: 1 });
    } finally {
      await database.close();
      await runner.release();
    }
  });
});
