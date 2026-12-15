import { DataSource } from 'typeorm';
import { API_ROLE } from '../../src/database/database-roles';
import {
  BitcoinCancel1799161000000,
  OUTGOING_STATUSES_WITH_REPLACED,
} from '../../src/migrations/1799161000000-BitcoinCancel';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const txid = (byte: string) => byte.repeat(64);

const columns = (source: DataSource) =>
  source.query(
    `SELECT "table_name" AS "table" FROM information_schema.columns WHERE "column_name" = 'replaces_txid'
     ORDER BY "table_name"`,
  );

describe('migration BitcoinCancel1799161000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  afterAll(async () => {
    await source?.destroy();
  });

  const insert = (byte: string, status: string) =>
    source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status") VALUES ('BitcoinRegtest', $1, $2, 'ab', '[]', 1, 1, 'x', $3)`,
      [txid(byte), ACCOUNT, status],
    );

  it('adds the link of a replacement, its outbox grant, and the status replaced', async () => {
    expect(await columns(source)).toEqual([
      { table: 'bitcoin_prepared_payment' },
      { table: 'btc_outgoing_transaction' },
    ]);
    const [grant] = await source.query(
      `SELECT has_column_privilege($1, 'btc_outgoing_transaction', 'replaces_txid', 'INSERT') AS "granted"`,
      [API_ROLE],
    );
    expect(grant.granted).toBe(true);
    expect(OUTGOING_STATUSES_WITH_REPLACED).toEqual([
      'queued',
      'broadcast',
      'rejected',
      'failed',
      'confirmed',
      'replaced',
    ]);
    await insert('a', 'replaced');
  });

  it('goes down, a replaced payment then rejected, and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      await new BitcoinCancel1799161000000().down(runner);
      expect(await columns(source)).toEqual([]);
      expect(
        await source.query(`SELECT "status", "last_error" FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [
          txid('a'),
        ]),
      ).toEqual([{ status: 'rejected', last_error: 'replaced' }]);
      await expect(insert('b', 'replaced')).rejects.toThrow('btc_outgoing_transaction_status_check');
      await new BitcoinCancel1799161000000().up(runner);
      await insert('b', 'replaced');
    } finally {
      await runner.release();
    }
  });
});
