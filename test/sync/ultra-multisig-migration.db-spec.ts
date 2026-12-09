import { DataSource } from 'typeorm';
import { API_ROLE } from '../../src/database/database-roles';
import { UltraMultisig1799000000000 } from '../../src/migrations/1799000000000-UltraMultisig';
import { ultraAccountKey, ultraDescriptor } from '../ultra.fixtures';
import { freshSchema } from './support/database';

const columns = (source: DataSource) =>
  source.query(
    `SELECT "table_name" AS "table" FROM information_schema.columns WHERE "column_name" = 'multisig_descriptor_id'
     ORDER BY "table_name"`,
  );

describe('migration UltraMultisig1799000000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(async () => {
    await source?.destroy();
  });

  const insertUltra = () =>
    source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key") VALUES ('BitcoinRegtest', $1, $2)`,
      [ultraDescriptor(), ultraAccountKey(ultraDescriptor())],
    );

  it('lets an Ultra key set in, only on a multisig descriptor, and grants wallet_api the outbox column', async () => {
    await insertUltra();
    await expect(
      source.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key") VALUES ('Bitcoin', 'wpkh(x)', $1)`,
        [ultraAccountKey(ultraDescriptor())],
      ),
    ).rejects.toThrow('CHK_btc_wallet_descriptor_account_key');
    expect(await columns(source)).toEqual([
      { table: 'bitcoin_prepared_payment' },
      { table: 'btc_outgoing_transaction' },
    ]);
    const [grant] = await source.query(
      `SELECT has_column_privilege($1, 'btc_outgoing_transaction', 'multisig_descriptor_id', 'INSERT') AS "granted"`,
      [API_ROLE],
    );
    expect(grant.granted).toBe(true);
  });

  it('goes down without the Ultra descriptors and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      await new UltraMultisig1799000000000().down(runner);
      expect(await source.query(`SELECT * FROM "btc_wallet_descriptor"`)).toEqual([]);
      expect(await columns(source)).toEqual([]);
      await expect(insertUltra()).rejects.toThrow('CHK_btc_wallet_descriptor_account_key');
      await new UltraMultisig1799000000000().up(runner);
      await insertUltra();
    } finally {
      await runner.release();
    }
  });
});
