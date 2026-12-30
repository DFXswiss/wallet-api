import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { DfxSwap1799512000000 } from '../../src/migrations/1799512000000-DfxSwap';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f4';
const SWAP = JSON.stringify({ orderUid: 'o-1', targetAssetId: 'Spark:BTC', targetAmount: '0.001' });
const TABLES = ['dfx_swap_asset', 'dfx_swap_asset_state'];

const columns = (source: DataSource) =>
  source.query(
    `SELECT "table_name" || '.' || "column_name" AS "column" FROM information_schema.columns
     WHERE "column_name" = 'swap' OR ("table_name", "column_name") = ('dfx_transaction', 'order_uid')
     ORDER BY 1`,
  );

describe('migration DfxSwap1799512000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  afterAll(async () => {
    await source?.destroy();
  });

  const pay = (byte: string, swap: string | null) =>
    source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "swap")
       VALUES ('BitcoinRegtest', $1, $2, 'ab', '[]', 1, 1, 'x', $3::jsonb)`,
      [byte.repeat(64), ACCOUNT, swap],
    );

  it('adds the swap of a payment as an object or null, with the grants of the endpoints', async () => {
    expect((await columns(source)).map(({ column }: { column: string }) => column)).toEqual([
      'bitcoin_prepared_payment.swap',
      'btc_outgoing_transaction.swap',
      'dfx_transaction.order_uid',
      'spark_send_request.swap',
    ]);
    for (const table of ['bitcoin_prepared_payment', 'btc_outgoing_transaction', 'spark_send_request']) {
      const [grant] = await source.query(`SELECT has_column_privilege($1, $2, 'swap', 'INSERT') AS "granted"`, [
        API_ROLE,
        table,
      ]);
      expect(grant.granted).toBe(true);
    }
    const [sync] = await source.query(
      `SELECT has_column_privilege($1, 'dfx_transaction', 'order_uid', 'INSERT') AS "insert",
              has_column_privilege($1, 'dfx_transaction', 'order_uid', 'UPDATE') AS "update",
              has_column_privilege($1, 'btc_outgoing_transaction', 'swap', 'SELECT') AS "outbox",
              has_column_privilege($1, 'spark_send_request', 'swap', 'SELECT') AS "spark"`,
      [SYNC_ROLE],
    );
    expect(sync).toEqual({ insert: true, update: true, outbox: true, spark: true });
    await pay('a', null);
    await pay('b', SWAP);
    await expect(pay('c', '"o-1"')).rejects.toThrow('CHK_btc_outgoing_transaction_swap');
    await expect(pay('c', '[]')).rejects.toThrow('CHK_btc_outgoing_transaction_swap');
  });

  it('lets wallet-api only read the asset list and the sync service write it', async () => {
    for (const table of TABLES) {
      const [grant] = await source.query(
        `SELECT has_table_privilege($1, $3, 'SELECT') AS "read",
                has_table_privilege($1, $3, 'INSERT, UPDATE, DELETE, TRUNCATE') AS "write",
                has_table_privilege($2, $3, 'SELECT') AND has_table_privilege($2, $3, 'INSERT')
                  AND has_table_privilege($2, $3, 'UPDATE') AND has_table_privilege($2, $3, 'DELETE') AS "sync"`,
        [API_ROLE, SYNC_ROLE, table],
      );
      expect(grant).toEqual({ read: true, write: false, sync: true });
    }
    await source.query(`INSERT INTO "dfx_swap_asset_state" ("read_at") VALUES (now())`);
    await expect(source.query(`INSERT INTO "dfx_swap_asset_state" ("read_at") VALUES (now())`)).rejects.toThrow(
      'dfx_swap_asset_state_pkey',
    );
    await expect(
      source.query(`INSERT INTO "dfx_swap_asset_state" ("id", "read_at") VALUES (false, now())`),
    ).rejects.toThrow('dfx_swap_asset_state_id_check');
  });

  it('goes down and up again, and keeps the payments', async () => {
    const runner = source.createQueryRunner();
    try {
      await new DfxSwap1799512000000().down(runner);
      expect(await columns(source)).toEqual([]);
      const [gone] = await source.query(
        `SELECT to_regclass('dfx_swap_asset') AS "asset", to_regclass('dfx_swap_asset_state') AS "state",
                (SELECT count(*)::int FROM "btc_outgoing_transaction") AS "payments"`,
      );
      expect(gone).toEqual({ asset: null, state: null, payments: 2 });
      await new DfxSwap1799512000000().up(runner);
      expect(await columns(source)).toHaveLength(4);
      await pay('d', SWAP);
    } finally {
      await runner.release();
    }
  });
});
