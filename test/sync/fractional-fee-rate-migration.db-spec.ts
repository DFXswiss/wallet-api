import { DataSource } from 'typeorm';
import { FractionalFeeRate1799170000000 } from '../../src/migrations/1799170000000-FractionalFeeRate';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f2';
const txid = (byte: string) => byte.repeat(64);

const columnType = async (source: DataSource): Promise<string> => {
  const [row] = await source.query(
    `SELECT "data_type" AS "type" FROM information_schema.columns
     WHERE "table_name" = 'bitcoin_prepared_payment' AND "column_name" = 'fee_rate'`,
  );
  return row.type;
};

describe('migration FractionalFeeRate1799170000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  afterAll(async () => {
    await source?.destroy();
  });

  const insert = (byte: string, feeRate: number) =>
    source.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at") VALUES ($1, 'BitcoinRegtest', $2, 'x', '[]', '[]', 1, 15, $3, now())`,
      [ACCOUNT, txid(byte), feeRate],
    );

  const rateOf = async (byte: string): Promise<number> => {
    const [row] = await source.query(`SELECT "fee_rate" FROM "bitcoin_prepared_payment" WHERE "txid" = $1`, [
      txid(byte),
    ]);
    return row.fee_rate;
  };

  it('stores a rate of 0.1 sat/vB as it is and still refuses 0', async () => {
    expect(await columnType(source)).toBe('double precision');
    await insert('a', 0.1);
    expect(await rateOf('a')).toBe(0.1);
    await expect(insert('b', 0)).rejects.toThrow('CHK_bitcoin_prepared_payment_amounts');
  });

  it('goes down, a fraction then rounded up, and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      await new FractionalFeeRate1799170000000().down(runner);
      expect(await columnType(source)).toBe('integer');
      expect(await rateOf('a')).toBe(1);
      await new FractionalFeeRate1799170000000().up(runner);
      expect(await columnType(source)).toBe('double precision');
      await insert('c', 1.3);
      expect(await rateOf('c')).toBe(1.3);
    } finally {
      await runner.release();
    }
  });
});
