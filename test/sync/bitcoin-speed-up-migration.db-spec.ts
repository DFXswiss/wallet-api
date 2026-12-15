import { DataSource } from 'typeorm';
import { API_ROLE } from '../../src/database/database-roles';
import { BitcoinSpeedUp1799220000000, REPLACEMENT_KINDS } from '../../src/migrations/1799220000000-BitcoinSpeedUp';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f2';
const txid = (byte: string) => byte.repeat(64);

const columns = (source: DataSource) =>
  source.query(
    `SELECT "table_name" AS "table", "column_name" AS "column" FROM information_schema.columns
     WHERE "column_name" IN ('replacement_kind', 'parent_txid') ORDER BY "table_name", "column_name"`,
  );

describe('migration BitcoinSpeedUp1799220000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  afterAll(async () => {
    await source?.destroy();
  });

  const insert = (byte: string, replacesTxid: string | null, kind: string | null, parent: string | null = null) =>
    source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "replaces_txid", "replacement_kind", "parent_txid")
       VALUES ('BitcoinRegtest', $1, $2, 'ab', '[]', 1, 1, 'x', $3, $4, $5)`,
      [txid(byte), ACCOUNT, replacesTxid, kind, parent],
    );

  it('adds the kind of a replacement and the parent of a child, with checks and the outbox grant', async () => {
    expect(await columns(source)).toEqual([
      { table: 'bitcoin_prepared_payment', column: 'parent_txid' },
      { table: 'bitcoin_prepared_payment', column: 'replacement_kind' },
      { table: 'btc_outgoing_transaction', column: 'parent_txid' },
      { table: 'btc_outgoing_transaction', column: 'replacement_kind' },
    ]);
    expect(REPLACEMENT_KINDS).toEqual(['cancel', 'speedUp']);
    for (const column of ['replacement_kind', 'parent_txid']) {
      const [grant] = await source.query(
        `SELECT has_column_privilege($1, 'btc_outgoing_transaction', $2, 'INSERT') AS "granted"`,
        [API_ROLE, column],
      );
      expect(grant.granted).toBe(true);
    }
    await insert('a', null, null);
    await insert('b', txid('a'), 'speedUp');
    await insert('c', txid('a'), 'cancel');
    // A replacement written without a kind (an earlier image) is a cancellation for the code.
    await insert('d', txid('a'), null);
    await insert('e', null, null, txid('9'));
    // A kind only on a replacement, only the two kinds, and a parent only on a payment, as a txid.
    await expect(insert('f', null, 'speedUp')).rejects.toThrow('CHK_btc_outgoing_transaction_replacement_kind');
    await expect(insert('f', txid('a'), 'other')).rejects.toThrow('CHK_btc_outgoing_transaction_replacement_kind');
    await expect(insert('f', txid('a'), 'speedUp', txid('9'))).rejects.toThrow(
      'CHK_btc_outgoing_transaction_parent_txid',
    );
    await expect(insert('f', null, null, 'not-a-txid')).rejects.toThrow('CHK_btc_outgoing_transaction_parent_txid');
  });

  it('goes down, a speed-up then reading as a cancellation, and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      await new BitcoinSpeedUp1799220000000().down(runner);
      expect(await columns(source)).toEqual([]);
      expect(
        await source.query(`SELECT "replaces_txid" FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [txid('b')]),
      ).toEqual([{ replaces_txid: txid('a') }]);
      await new BitcoinSpeedUp1799220000000().up(runner);
      expect(await columns(source)).toHaveLength(4);
      await insert('f', txid('a'), 'speedUp');
    } finally {
      await runner.release();
    }
  });
});
