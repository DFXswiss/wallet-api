import { DataSource } from 'typeorm';
import { API_ROLE } from '../../src/database/database-roles';
import { BitcoinSale1799230000000 } from '../../src/migrations/1799230000000-BitcoinSale';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f3';
const txid = (byte: string) => byte.repeat(64);

const columns = (source: DataSource) =>
  source.query(
    `SELECT "table_name" AS "table" FROM information_schema.columns WHERE "column_name" = 'sale' ORDER BY "table_name"`,
  );

describe('migration BitcoinSale1799230000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  afterAll(async () => {
    await source?.destroy();
  });

  const insert = (byte: string, sale: string | null) =>
    source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "sale")
       VALUES ('BitcoinRegtest', $1, $2, 'ab', '[]', 1, 1, 'x', $3::jsonb)`,
      [txid(byte), ACCOUNT, sale],
    );

  it('adds the sale of a payment to both tables, an object or null, with the outbox grant', async () => {
    expect(await columns(source)).toEqual([
      { table: 'bitcoin_prepared_payment' },
      { table: 'btc_outgoing_transaction' },
    ]);
    const [grant] = await source.query(
      `SELECT has_column_privilege($1, 'btc_outgoing_transaction', 'sale', 'INSERT') AS "granted"`,
      [API_ROLE],
    );
    expect(grant.granted).toBe(true);
    await insert('a', null);
    await insert('b', JSON.stringify({ currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' }));
    await expect(insert('c', '"EUR"')).rejects.toThrow('CHK_btc_outgoing_transaction_sale');
    await expect(insert('c', '[]')).rejects.toThrow('CHK_btc_outgoing_transaction_sale');
  });

  it('goes down and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      await new BitcoinSale1799230000000().down(runner);
      expect(await columns(source)).toEqual([]);
      await new BitcoinSale1799230000000().up(runner);
      expect(await columns(source)).toHaveLength(2);
      await insert('d', JSON.stringify({ currency: 'CHF', amount: '1', payoutAccount: null }));
    } finally {
      await runner.release();
    }
  });
});
