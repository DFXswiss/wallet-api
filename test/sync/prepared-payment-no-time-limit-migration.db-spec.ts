import { DataSource } from 'typeorm';
import { PREPARE_EXPIRES_AT } from '../../src/bitcoin/bitcoin-limits';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { PreparedPaymentNoTimeLimit1799540000000 } from '../../src/migrations/1799540000000-PreparedPaymentNoTimeLimit';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';

describe('migration PreparedPaymentNoTimeLimit1799540000000', () => {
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

  const ends = async () =>
    new Map<string, Date>(
      (await source.query(`SELECT "txid", "expires_at" FROM "bitcoin_prepared_payment"`)).map(
        (row: { txid: string; expires_at: Date }) => [row.txid[0], row.expires_at],
      ),
    );

  it('adds both columns with their checks, for the roles that read and write them', async () => {
    const [grants] = await source.query(
      `SELECT has_column_privilege($1, 'btc_fee_estimate', 'relay_fee_rate', 'SELECT') AS "read",
              has_column_privilege($2, 'btc_fee_estimate', 'relay_fee_rate', 'UPDATE') AS "write",
              has_column_privilege($1, 'bitcoin_prepared_payment', 'end_reason', 'UPDATE') AS "end"`,
      [API_ROLE, SYNC_ROLE],
    );
    expect(grants).toEqual({ read: true, write: true, end: true });
    await insert('a', 5, false);
    await expect(source.query(`UPDATE "bitcoin_prepared_payment" SET "end_reason" = 'elapsed'`)).rejects.toThrow(
      'CHK_bitcoin_prepared_payment_end_reason',
    );
    for (const reason of ['released', 'superseded', null]) {
      await source.query(`UPDATE "bitcoin_prepared_payment" SET "end_reason" = $1`, [reason]);
    }
    await expect(
      source.query(
        `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "relay_fee_rate", "synced_at")
         VALUES ('BitcoinRegtest', '{}', 0, now())`,
      ),
    ).rejects.toThrow('CHK_btc_fee_estimate_relay_fee_rate');
    await source.query('DELETE FROM "bitcoin_prepared_payment"');
  });

  it('takes the end time of the live unsubmitted payments only, and gives them one again on the way down', async () => {
    const migration = new PreparedPaymentNoTimeLimit1799540000000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      await insert('a', 5, false);
      await insert('b', -5, false);
      await insert('c', 5, true);
      const before = await ends();
      await migration.up(runner);
      const after = await ends();
      expect(after.get('a')?.toISOString()).toBe(PREPARE_EXPIRES_AT);
      expect(after.get('b')).toEqual(before.get('b'));
      expect(after.get('c')).toEqual(before.get('c'));
      await migration.down(runner);
      const down = await ends();
      const minutes = ((down.get('a') as Date).getTime() - Date.now()) / 60_000;
      expect(minutes).toBeGreaterThan(8);
      expect(minutes).toBeLessThan(12);
      expect(down.get('b')).toEqual(before.get('b'));
      await migration.up(runner);
      expect((await ends()).get('a')?.toISOString()).toBe(PREPARE_EXPIRES_AT);
    } finally {
      await runner.release();
    }
  });
});
