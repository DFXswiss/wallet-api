import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../../src/live-events/live-events.channel';
import {
  DfxSwap1799512000000,
  HISTORY_MATCH_CHANNEL,
  SWAP_FUNCTIONS,
  SWAP_HISTORY_TRIGGERS,
  SWAP_PAYMENT_TRIGGERS,
} from '../../src/migrations/1799512000000-DfxSwap';
import { pollUntil } from '../support/poll';
import { freshSchema, testDatabaseUrl } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f4';
const SWAP = JSON.stringify({ orderUid: 'o-1', targetAssetId: 'Spark:BTC', targetAmount: '0.001' });
const TABLES = ['dfx_swap_asset', 'dfx_swap_asset_state', 'wallet_history_swap_entry'];
const CHECKS = [
  'CHK_bitcoin_prepared_payment_swap',
  'CHK_btc_outgoing_transaction_swap',
  'CHK_dfx_transaction_order_uid',
  'CHK_spark_send_request_swap',
];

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

  it('adds the checks without reading the rows of the live tables, and they hold for every new row', async () => {
    expect(
      await source.query(
        `SELECT "conname" AS "name", "convalidated" AS "validated" FROM pg_constraint
         WHERE "conname" = ANY($1::text[]) ORDER BY 1`,
        [CHECKS],
      ),
    ).toEqual(CHECKS.map((name) => ({ name, validated: false })));
    // Every row that existed before is null in the new column, which each check allows: validating finds nothing.
    for (const name of CHECKS) {
      const table = name.replace(/^CHK_|_swap$|_order_uid$/g, '');
      await source.query(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${name}"`);
    }
  });

  it('stores the history with the swaps in the shape and with the rules of wallet_history_entry', async () => {
    const shape = (table: string) =>
      source.query(
        `SELECT "column_name", "data_type", "is_nullable", "column_default" FROM information_schema.columns
         WHERE "table_schema" = current_schema() AND "table_name" = $1 ORDER BY "ordinal_position"`,
        [table],
      );
    // And the ids of the payments of the Spark wallet each entry holds.
    expect(await shape('wallet_history_swap_entry')).toEqual([
      ...(await shape('wallet_history_entry')),
      { column_name: 'joined', data_type: 'ARRAY', is_nullable: 'NO', column_default: `'{}'::text[]` },
    ]);
    const insert = (id: string, kind: string) =>
      source.query(
        `INSERT INTO "wallet_history_swap_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
         VALUES ($1, $2, $3, 'pending', now(), '{}', '{}')`,
        [ACCOUNT, id, kind],
      );
    await insert('d-S1', 'swap');
    await expect(insert('d-S1', 'swap')).rejects.toThrow('wallet_history_swap_entry_pkey');
    await expect(insert('d-S2', 'other')).rejects.toThrow('wallet_history_entry_kind_check');
  });

  it('finds the send of a Spark payment by an index', async () => {
    const [index] = await source.query(
      `SELECT "indexdef" FROM pg_indexes WHERE "indexname" = 'IDX_spark_send_request_payment'`,
    );
    expect(index.indexdef).toContain('(wallet_account_id, payment_id) WHERE (payment_id IS NOT NULL)');
  });

  it('lets wallet-api only read what the sync service stores of the swaps, and the sync service write it', async () => {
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

  // CONTRIBUTING.md, "Hard rule: every event reaches the user in under one second, event-based": what the triggers of
  // the migration send, in the transaction of the write.
  describe('events', () => {
    const WAKE = `${HISTORY_MATCH_CHANNEL} ${ACCOUNT}`;
    const HISTORY = `${LIVE_EVENTS_CHANNEL} ${ACCOUNT}:history`;
    let listen: Client;
    let received: string[];
    let markers = 0;

    beforeAll(async () => {
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ channel, payload }) => received.push(`${channel} ${payload}`));
      await listen.query(`LISTEN "${HISTORY_MATCH_CHANNEL}"`);
      await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    });

    afterAll(() => listen?.end());

    /** Notifications arrive in the order of the commits: they are all there once a marker sent after them is. */
    async function settle(): Promise<void> {
      const marker = `${HISTORY_MATCH_CHANNEL} marker-${(markers += 1)}`;
      await listen.query('SELECT pg_notify($1, $2)', marker.split(' '));
      await pollUntil(() => received.includes(marker));
    }

    /** What the work sent. */
    async function during(work: () => Promise<unknown>): Promise<string[]> {
      received = [];
      await settle();
      received = [];
      await work();
      await settle();
      return received.slice(0, -1);
    }

    /** The statements in one transaction, as `role` when one is named. */
    async function together(statements: [string, unknown[]?][], role?: string): Promise<void> {
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      try {
        if (role) {
          await runner.query(`SET LOCAL ROLE "${role}"`);
        }
        for (const [sql, params] of statements) {
          await runner.query(sql, params);
        }
        await runner.commitTransaction();
      } finally {
        await runner.release();
      }
    }

    const state = () =>
      source.query(
        `SELECT "due", "matched_at" IS NOT NULL AS "matched", "fingerprint" FROM "wallet_history_state"
         WHERE "wallet_account_id" = $1`,
        [ACCOUNT],
      );
    /** The account as a match leaves it. */
    const matched = () =>
      source.query(
        `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due")
         VALUES ($1, now(), 'f', false)
         ON CONFLICT ("wallet_account_id") DO UPDATE SET "matched_at" = now(), "fingerprint" = 'f', "due" = false`,
        [ACCOUNT],
      );
    const STORE_TX = `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
       SELECT 'BitcoinRegtest', t."txid", '00', 1, 100, 'mempool', now() FROM unnest($1::text[]) AS t("txid")
       ON CONFLICT ("blockchain", "txid") DO UPDATE SET "status" = EXCLUDED."status", "synced_at" = now()`;
    const storeTx = (...bytes: string[]): [string, unknown[]] => [STORE_TX, [bytes.map((byte) => byte.repeat(64))]];
    const entry = (table: string, id: string): [string, unknown[]] => [
      `INSERT INTO "${table}" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
       VALUES ($1, $2, 'swap', 'pending', now(), '{}', '{}')`,
      [ACCOUNT, id],
    ];
    const payment = (id: string, status = 'pending') =>
      source.query(
        `INSERT INTO "spark_payment" ("wallet_account_id", "id", "direction", "method", "status", "amount_sats", "paid_at")
         VALUES ($1, $2, 'send', 'spark', $3, 1000, now())`,
        [ACCOUNT, id, status],
      );
    const send = (destination: string, paymentId: string | null, swap: string | null) =>
      source.query(
        `INSERT INTO "spark_send_request" ("wallet_account_id", "destination", "status", "payment_id", "swap")
         VALUES ($1, $2, 'publishing', $3, $4::jsonb)`,
        [ACCOUNT, destination, paymentId, swap],
      );

    it('has its triggers, and nobody may call their functions directly', async () => {
      const triggers = await source.query(
        `SELECT c."relname" || '.' || t."tgname" AS "trigger" FROM pg_trigger t
         JOIN pg_class c ON c."oid" = t."tgrelid"
         WHERE NOT t."tgisinternal" AND (t."tgname" LIKE 'swap\\_%' OR c."relname" = 'wallet_history_swap_entry')`,
      );
      expect(triggers.map(({ trigger }: { trigger: string }) => trigger).sort()).toEqual(
        [
          ...SWAP_PAYMENT_TRIGGERS.map(({ table, name }) => `${table}.${name}`),
          'dfx_swap_asset.swap_asset_insert',
          'dfx_swap_asset.swap_asset_update',
          'dfx_swap_asset_state.swap_asset_state_insert',
          'dfx_swap_asset_state.swap_asset_state_update',
          ...SWAP_HISTORY_TRIGGERS.map(({ name }) => `wallet_history_swap_entry.${name}`),
        ].sort(),
      );
      // Under names of their own: the triggers of `wallet_history_entry` and their migration go down without these.
      expect(SWAP_HISTORY_TRIGGERS.map(({ name, events }) => [name, events])).toEqual([
        ['swap_history_insert', 'INSERT'],
        ['swap_history_update', 'UPDATE'],
        ['swap_history_delete', 'DELETE'],
      ]);
      for (const fn of SWAP_FUNCTIONS) {
        const [{ granted }] = await source.query(
          `SELECT has_function_privilege('public', $1, 'EXECUTE') AS "granted"`,
          [`${fn}()`],
        );
        expect(granted).toBe(false);
      }
      const [index] = await source.query(
        `SELECT "indexdef" FROM pg_indexes WHERE "indexname" = 'IDX_btc_outgoing_transaction_swap'`,
      );
      expect(index.indexdef).toContain('(blockchain, txid) WHERE (swap IS NOT NULL)');
    });

    it('tells the account of a change of its history with the swaps, also when its other history has no row', async () => {
      await source.query(`DELETE FROM "wallet_history_swap_entry"`);
      expect(await during(() => together([entry('wallet_history_swap_entry', 'd-E1')]))).toEqual([HISTORY]);
      expect(await during(() => source.query(`UPDATE "wallet_history_swap_entry" SET "state" = 'completed'`))).toEqual([
        HISTORY,
      ]);
      expect(await during(() => source.query(`DELETE FROM "wallet_history_swap_entry"`))).toEqual([HISTORY]);
      // A statement without a row, as the sync service as well.
      expect(await during(() => together([[`DELETE FROM "wallet_history_swap_entry"`]], SYNC_ROLE))).toEqual([]);
    });

    it('tells the account once when a match replaces both histories', async () => {
      const both = [entry('wallet_history_swap_entry', 'd-E2'), entry('wallet_history_entry', 'd-E2')];
      expect(await during(() => together(both, SYNC_ROLE))).toEqual([HISTORY]);
      const none = [`DELETE FROM "wallet_history_swap_entry"`, `DELETE FROM "wallet_history_entry"`];
      expect(await during(() => together(none.map((sql): [string] => [sql])))).toEqual([HISTORY]);
    });

    it('wakes the matching and marks the account due when the chain transaction of a swap is stored', async () => {
      // `a` is a payment without a swap, `b` one with a swap (above).
      expect(await during(() => together([storeTx('a'), storeTx('e')]))).toEqual([]);
      expect(await state()).toEqual([]);
      expect(await during(() => together([storeTx('b')], SYNC_ROLE))).toEqual([WAKE]);
      expect(await state()).toEqual([{ due: true, matched: false, fingerprint: '' }]);
      // Written again, by a later sync of an address, a confirmation or a reorg: an update.
      await matched();
      expect(await during(() => together([storeTx('a', 'b')]))).toEqual([WAKE]);
      expect(await state()).toEqual([{ due: true, matched: true, fingerprint: 'f' }]);
      await matched();
      const dropped = `UPDATE "btc_transaction" SET "status" = 'dropped', "synced_at" = now() WHERE "txid" = $1`;
      expect(await during(() => source.query(dropped, ['b'.repeat(64)]))).toEqual([WAKE]);
      expect(await during(() => source.query(dropped, ['f'.repeat(64)]))).toEqual([]);
    });

    it('wakes the matching once for the payments of one account in one transaction', async () => {
      await pay('9', SWAP);
      await matched();
      expect(await during(() => together([storeTx('b', '9'), storeTx('9')]))).toEqual([WAKE]);
      expect(await state()).toEqual([{ due: true, matched: true, fingerprint: 'f' }]);
    });

    it('wakes the matching when a Spark send of a swap names its payment, and when that payment changes', async () => {
      await matched();
      // Neither a payment nobody named nor a send without a payment.
      expect(await during(() => payment('p-1'))).toEqual([]);
      expect(await during(() => send('sp1one', null, SWAP))).toEqual([]);
      expect((await state())[0].due).toBe(false);
      const name = `UPDATE "spark_send_request" SET "payment_id" = $2, "status" = 'published', "updated_at" = now()
         WHERE "destination" = $1`;
      expect(await during(() => together([[name, ['sp1one', 'p-1']]], SYNC_ROLE))).toEqual([WAKE]);
      expect((await state())[0].due).toBe(true);
      // The same again changes nothing of the swap.
      await matched();
      expect(await during(() => source.query(name, ['sp1one', 'p-1']))).toEqual([]);
      const pay1 = (set: string) => `UPDATE "spark_payment" SET ${set}, "updated_at" = now() WHERE "id" = 'p-1'`;
      for (const set of [`"status" = 'completed'`, `"fee_sats" = 3`, `"details" = '{"paymentHash":"ab"}'`]) {
        await matched();
        expect(await during(() => together([[pay1(set)]], SYNC_ROLE))).toEqual([WAKE]);
        expect((await state())[0].due).toBe(true);
        // Stored again as it is, by the next sync of the wallet.
        await matched();
        expect(await during(() => source.query(pay1(set)))).toEqual([]);
        expect((await state())[0].due).toBe(false);
      }
      // A send that names its payment from its first row, and the payment that follows it.
      expect(await during(() => send('sp1two', 'p-2', SWAP))).toEqual([WAKE]);
      expect(await during(() => payment('p-2', 'completed'))).toEqual([WAKE]);
    });

    it('does not wake the matching for a Spark payment that pays no swap', async () => {
      await matched();
      expect(await during(() => send('sp1three', 'p-3', null))).toEqual([]);
      expect(await during(() => payment('p-3'))).toEqual([]);
      const done = `UPDATE "spark_payment" SET "status" = 'completed' WHERE "id" = 'p-3'`;
      expect(await during(() => source.query(done))).toEqual([]);
      const other = `UPDATE "spark_send_request" SET "payment_id" = 'p-4' WHERE "destination" = 'sp1three'`;
      expect(await during(() => source.query(other))).toEqual([]);
      expect((await state())[0].due).toBe(false);
    });

    it('sends nothing for a write that is rolled back', async () => {
      await matched();
      const runner = source.createQueryRunner();
      const sent = await during(async () => {
        await runner.startTransaction();
        await runner.query(...storeTx('b'));
        await runner.query(...entry('wallet_history_swap_entry', 'd-E3'));
        await runner.rollbackTransaction();
        await runner.release();
      });
      expect(sent).toEqual([]);
      expect((await state())[0].due).toBe(false);
    });

    it('fails the write of a match whose snapshot is older than a payment of a swap, so the mark stays', async () => {
      await matched();
      const match = source.createQueryRunner();
      await match.startTransaction('REPEATABLE READ');
      try {
        await match.query(`SELECT 1 FROM "wallet_history_state"`);
        await together([storeTx('b')], SYNC_ROLE);
        await expect(
          match.query(
            `INSERT INTO "wallet_history_state" ("wallet_account_id", "matched_at", "fingerprint", "due")
             VALUES ($1, now(), 'old', false)
             ON CONFLICT ("wallet_account_id") DO UPDATE SET "matched_at" = now(), "fingerprint" = 'old', "due" = false`,
            [ACCOUNT],
          ),
        ).rejects.toThrow('could not serialize access');
      } finally {
        await match.rollbackTransaction();
        await match.release();
      }
      expect(await state()).toEqual([{ due: true, matched: true, fingerprint: 'f' }]);
    });
  });

  it('goes down and up again, and keeps the payments', async () => {
    const added = async () => {
      const [row] = await source.query(
        `SELECT (SELECT count(*)::int FROM pg_trigger WHERE "tgname" LIKE 'swap\\_%') AS "triggers",
                (SELECT count(*)::int FROM pg_proc WHERE "proname" = ANY($1::text[])) AS "functions",
                to_regclass('"IDX_btc_outgoing_transaction_swap"') IS NOT NULL AS "index",
                to_regproc('live_account_rows_changed') IS NOT NULL AS "live"`,
        [SWAP_FUNCTIONS],
      );
      return row;
    };
    expect(await added()).toEqual({ triggers: 13, functions: 5, index: true, live: true });
    const runner = source.createQueryRunner();
    try {
      await new DfxSwap1799512000000().down(runner);
      // Exactly what it added: the functions of the live events of the account stay.
      expect(await added()).toEqual({ triggers: 0, functions: 0, index: false, live: true });
      expect(await columns(source)).toEqual([]);
      const [gone] = await source.query(
        `SELECT to_regclass('dfx_swap_asset') AS "asset", to_regclass('dfx_swap_asset_state') AS "state",
                to_regclass('wallet_history_swap_entry') AS "history",
                to_regclass('"IDX_spark_send_request_payment"') AS "index",
                (SELECT count(*)::int FROM pg_constraint WHERE "conname" = ANY($1::text[])) AS "checks",
                (SELECT count(*)::int FROM "btc_outgoing_transaction") AS "payments"`,
        [CHECKS],
      );
      expect(gone).toEqual({ asset: null, state: null, history: null, index: null, checks: 0, payments: 3 });
      await new DfxSwap1799512000000().up(runner);
      expect(await added()).toEqual({ triggers: 13, functions: 5, index: true, live: true });
      expect(await columns(source)).toHaveLength(4);
      await pay('d', SWAP);
    } finally {
      await runner.release();
    }
  });
});
