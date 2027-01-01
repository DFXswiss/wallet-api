import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { MIGRATION_ADVISORY_LOCK, WalletMigrationSource } from '../../src/database/migration-source';
import { WALLET_MIGRATIONS } from '../../src/database/migrations';
import { LIVE_EVENTS_CHANNEL } from '../../src/live-events/live-events.channel';
import {
  DfxSwap1799512000000,
  HISTORY_MATCH_CHANNEL,
  SWAP_FUNCTIONS,
  SWAP_HISTORY_TRIGGERS,
  SWAP_MARKS_KEPT,
  SWAP_PAYMENT_TRIGGERS,
} from '../../src/migrations/1799512000000-DfxSwap';
import { DfxSwapIndexes1799512100000, SWAP_INDEXES } from '../../src/migrations/1799512100000-DfxSwapIndexes';
import { SyncDatabase } from '../../src/sync/database';
import { DfxStore } from '../../src/sync/dfx/dfx-store';
import { HistoryStore } from '../../src/sync/dfx/history-store';
import { pollUntil } from '../support/poll';
import { dfxRow } from './dfx/fixtures';
import { freshSchema, testDatabaseUrl } from './support/database';
import { MemoryLogger } from './support/fakes';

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
    // Empty from the start: a test may write, and so be notified, before its first `during`.
    let received: string[] = [];
    /** The wakes of the matching as they were sent: `'<account>:<transaction>'`, the mark of the write. */
    const wakes: string[] = [];
    let markers = 0;

    beforeAll(async () => {
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ channel, payload }) => {
        // `received` holds a wake by its account, so the tests say who is woken; `wakes` holds what names the mark.
        const [subject, transaction] = channel === HISTORY_MATCH_CHANNEL ? `${payload}`.split(':') : [payload];
        if (transaction !== undefined) {
          wakes.push(`${payload}`);
        }
        received.push(`${channel} ${subject}`);
      });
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
      // The indexes of the swaps only, which the triggers of the hot tables read before anything else.
      const indexes = await source.query(
        `SELECT "indexname" AS "name", "indexdef" AS "definition" FROM pg_indexes WHERE "indexname" = ANY($1::text[])`,
        [SWAP_INDEXES.map(({ name }) => name)],
      );
      const definition = (name: string) =>
        indexes.find((index: { name: string }) => index.name === name)?.definition as string;
      expect(definition('IDX_btc_outgoing_transaction_swap')).toContain('(blockchain, txid) WHERE (swap IS NOT NULL)');
      expect(definition('IDX_spark_send_request_swap')).toContain('(wallet_account_id) WHERE (swap IS NOT NULL)');
      expect(definition('IDX_dfx_transaction_swap')).toContain(`(wallet_account_id) WHERE (kind = 'swap'::text)`);
      expect(indexes).toHaveLength(SWAP_INDEXES.length);
      const mark = await source.query(
        `SELECT "column_name", "data_type", "is_nullable", "column_default" FROM information_schema.columns
         WHERE "table_name" = 'wallet_history_state' AND "column_name" LIKE 'swap\\_written\\_%'
         ORDER BY "column_name"`,
      );
      const [{ element }] = await source.query(
        `SELECT format_type("atttypid", NULL) AS "element" FROM pg_attribute
         WHERE "attrelid" = 'wallet_history_state'::regclass AND "attname" = 'swap_written_xids'`,
      );
      expect(element).toBe('bigint[]');
      expect(mark).toEqual([
        {
          column_name: 'swap_written_at',
          data_type: 'timestamp with time zone',
          is_nullable: 'YES',
          column_default: null,
        },
        // A writer that does not name it, the sync service before this migration for one, stores 0.
        { column_name: 'swap_written_more', data_type: 'integer', is_nullable: 'NO', column_default: '0' },
        { column_name: 'swap_written_xids', data_type: 'ARRAY', is_nullable: 'YES', column_default: null },
      ]);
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

    // The safety net of the matching tells a notification that arrived from one that was lost by the mark itself
    // (`swapSafetyNet` of src/sync/dfx/dfx-module.ts): the notification and the state name the same transaction.
    it('names the mark of the write in the notification: the account and the transaction of the write', async () => {
      await matched();
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      let xid = '';
      try {
        await runner.query(...storeTx('b'));
        [{ xid }] = await runner.query(`SELECT txid_current()::text AS "xid"`);
        await runner.commitTransaction();
      } finally {
        await runner.release();
      }
      await settle();
      expect(wakes[wakes.length - 1]).toBe(`${ACCOUNT}:${xid}`);
      expect(wakes[wakes.length - 1].length).toBeLessThanOrEqual(57);
      expect(
        await source.query(
          `SELECT "swap_written_xids"::text[] AS "xids", "swap_written_more" AS "more",
             "swap_written_at" > "matched_at" AS "after"
           FROM "wallet_history_state" WHERE "wallet_account_id" = $1`,
          [ACCOUNT],
        ),
      ).toEqual([{ xids: [xid], more: 0, after: true }]);
    });

    // A second write of an account before its match must not replace the mark of the first: the notification of the
    // first can be the one that is lost, and only a mark that is kept can be judged (`swapSafetyNet`).
    it('keeps the mark of every write until a match takes them, the newest 100 and the number beyond', async () => {
      const kept = async (): Promise<{ xids: string[]; more: number }> => {
        const [row] = await source.query(
          `SELECT "swap_written_xids"::text[] AS "xids", "swap_written_more" AS "more" FROM "wallet_history_state"
           WHERE "wallet_account_id" = $1`,
          [ACCOUNT],
        );
        return row;
      };
      /** One writing transaction of the account, of one or more statements; the transaction its notification names. */
      const write = async (statements = 1): Promise<string> => {
        const sent = await during(() => together(Array.from({ length: statements }, () => storeTx('b'))));
        expect(sent).toEqual([WAKE]);
        return wakes[wakes.length - 1].split(':')[1];
      };
      // A match of a sync service that takes no marks (the one before this migration, or `dfxSwap` off) leaves the
      // list of the writes before it: it is none any more, and the next write begins a new one.
      const stale = await write();
      await matched();
      expect((await kept()).xids).toContain(stale);
      const first = await write();
      expect(await kept()).toEqual({ xids: [first], more: 0 });
      // Each later write adds its mark, in the order of the writes; the statements of one transaction are one mark.
      const second = await write(2);
      const third = await write();
      expect(new Set([first, second, third]).size).toBe(3);
      expect(await kept()).toEqual({ xids: [first, second, third], more: 0 });
      // A row that is gone adds its mark the same way (the state that exists is written, none is stored).
      await together([dfx('K1', 'swap', 'Created')]);
      const before = (await kept()).xids;
      expect(await during(() => source.query(`DELETE FROM "dfx_transaction" WHERE "uid" = 'K1'`))).toEqual([WAKE]);
      expect((await kept()).xids).toEqual([...before, wakes[wakes.length - 1].split(':')[1]]);
      // The bound: a list that is full drops its oldest mark for the next and counts the write.
      expect(SWAP_MARKS_KEPT).toBe(100);
      const others = Array.from({ length: SWAP_MARKS_KEPT - 1 }, (_, i) => `${i + 1}`);
      await source.query(
        `UPDATE "wallet_history_state" SET "swap_written_xids" = $2::bigint[], "swap_written_more" = 0
         WHERE "wallet_account_id" = $1`,
        [ACCOUNT, others],
      );
      const full = await write();
      expect(await kept()).toEqual({ xids: [...others, full], more: 0 });
      const beyond = await write();
      expect(await kept()).toEqual({ xids: [...others.slice(1), full, beyond], more: 1 });
      const last = await write(2);
      expect(await kept()).toEqual({ xids: [...others.slice(2), full, beyond, last], more: 2 });
      // The next list starts without a count.
      await matched();
      const next = await write();
      expect(await kept()).toEqual({ xids: [next], more: 0 });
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

    /** Whether the account is due with a write of a swap after its last match: what the safety net counts. */
    const marked = async () => {
      const [row] = await source.query(
        `SELECT "due" AND "swap_written_at" > "matched_at" AS "marked" FROM "wallet_history_state"
         WHERE "wallet_account_id" = $1`,
        [ACCOUNT],
      );
      return row.marked;
    };
    const OTHER = '00000000-0000-4000-8000-0000000000f5';
    const OWN = 'bcrt1qown';
    const DERIVED = 'bcrt1qderived';
    const FOREIGN = 'bcrt1qforeign';
    /** The rows of an address as its sync writes them: `[txid byte, received, sent, block height]`. */
    const flows = (address: string, rows: [string, number, number, number | null][]): [string, unknown[]] => [
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       SELECT 'BitcoinRegtest', $1, repeat(t."byte", 64), t."received", t."sent", t."height"
       FROM unnest($2::text[], $3::bigint[], $4::bigint[], $5::int[]) AS t("byte", "received", "sent", "height")
       ON CONFLICT ("blockchain", "address", "txid") DO UPDATE SET "received" = EXCLUDED."received",
         "sent" = EXCLUDED."sent", "block_height" = EXCLUDED."block_height"`,
      [
        address,
        rows.map((row) => row[0]),
        rows.map((row) => row[1]),
        rows.map((row) => row[2]),
        rows.map((row) => row[3]),
      ],
    ];
    const receive = (id: string, account: string, method = 'spark', status = 'pending') =>
      source.query(
        `INSERT INTO "spark_payment" ("wallet_account_id", "id", "direction", "method", "status", "amount_sats", "paid_at")
         VALUES ($1, $2, 'receive', $3, $4, 1000, now())`,
        [account, id, method, status],
      );
    const DFX_ROW = `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "output_amount",
         "created_at", "synced_at")
       VALUES ($1, $2, $3, $4, $5, '2026-12-15T10:00:00Z', now())
       ON CONFLICT ("wallet_account_id", "uid") DO UPDATE SET "kind" = EXCLUDED."kind", "state" = EXCLUDED."state",
         "output_amount" = EXCLUDED."output_amount", "synced_at" = now()`;
    const dfx = (uid: string, kind: string, state: string, amount: string | null = null): [string, unknown[]] => [
      DFX_ROW,
      [ACCOUNT, uid, kind, state, amount],
    ];

    it('wakes the matching when something comes in on a chain for an account that can have a swap', async () => {
      await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [OTHER]);
      const [descriptor] = await source.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
         VALUES ('BitcoinRegtest', $1, 'wpkh(x)', repeat('ab', 65)) RETURNING "id"`,
        [ACCOUNT],
      );
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         VALUES ('BitcoinRegtest', $1, NULL, NULL, NULL), ('BitcoinRegtest', $2, $4, 0, 0),
           ('BitcoinRegtest', $3, NULL, NULL, NULL)`,
        [OWN, DERIVED, FOREIGN, descriptor.id],
      );
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
         VALUES ('BitcoinRegtest', $1, $2), ('BitcoinRegtest', $3, $4)`,
        [OWN, ACCOUNT, FOREIGN, OTHER],
      );
      await matched();
      // The account of the address has no swap: `e` is a transaction no payment of a swap names (above).
      expect(await during(() => together([flows(FOREIGN, [['e', 500, 0, null]])], SYNC_ROLE))).toEqual([]);
      // An address the account asked for, and one of its descriptor.
      for (const address of [OWN, DERIVED]) {
        await matched();
        expect(await during(() => together([flows(address, [['e', 500, 0, null]])], SYNC_ROLE))).toEqual([WAKE]);
        expect(await state()).toEqual([{ due: true, matched: true, fingerprint: 'f' }]);
        expect(await marked()).toBe(true);
        // The next sync of the address writes the same rows again: nothing came in.
        await matched();
        expect(await during(() => together([flows(address, [['e', 500, 0, null]])], SYNC_ROLE))).toEqual([]);
        expect(await marked()).toBe(false);
        // A block, and another amount after a reorg.
        expect(await during(() => together([flows(address, [['e', 500, 0, 7]])], SYNC_ROLE))).toEqual([WAKE]);
        expect(await during(() => together([flows(address, [['e', 400, 0, 7]])], SYNC_ROLE))).toEqual([WAKE]);
      }
      // A transaction that only spends from the address brings nothing in, also when it changes.
      await matched();
      expect(await during(() => together([flows(OWN, [['a', 0, 900, null]])], SYNC_ROLE))).toEqual([]);
      expect(await during(() => together([flows(OWN, [['a', 0, 900, 8]])], SYNC_ROLE))).toEqual([]);
      expect(await marked()).toBe(false);
      // One wake for the two addresses of the account written in one transaction.
      const both = [flows(OWN, [['e', 300, 0, 7]]), flows(DERIVED, [['e', 300, 0, 7]])];
      expect(await during(() => together(both, SYNC_ROLE))).toEqual([WAKE]);
    });

    it('wakes the matching when a receipt on a chain is gone, and stores no state for it', async () => {
      const drop = (address: string, byte: string): [string, unknown[]] => [
        `DELETE FROM "btc_address_transaction"
         WHERE "blockchain" = 'BitcoinRegtest' AND "address" = $1 AND "txid" = repeat($2, 64)`,
        [address, byte],
      ];
      await matched();
      // Nothing is deleted, a transaction that only spent, and the receipt of an account without a swap.
      for (const none of [drop(OWN, 'c'), drop(OWN, 'a'), drop(FOREIGN, 'e')]) {
        expect(await during(() => together([none], SYNC_ROLE))).toEqual([]);
      }
      expect(await marked()).toBe(false);
      // A payout or a refund that left the mempool: its entry follows at once.
      expect(await during(() => together([drop(OWN, 'e')], SYNC_ROLE))).toEqual([WAKE]);
      expect(await state()).toEqual([{ due: true, matched: true, fingerprint: 'f' }]);
      expect(await marked()).toBe(true);
      // An account that was never matched is due without a state, and the delete stores none: the rows of an account
      // that is deleted go the same way, when no row may name it any more.
      await source.query(`DELETE FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
      expect(await during(() => together([drop(DERIVED, 'e')], SYNC_ROLE))).toEqual([WAKE]);
      expect(await state()).toEqual([]);
    });

    it('lets an account with a swap go with its addresses and their receipts, whoever deletes it', async () => {
      const leaving = ['00000000-0000-4000-8000-0000000000f6', '00000000-0000-4000-8000-0000000000f7'];
      for (const [index, account] of leaving.entries()) {
        const asked = `bcrt1qasked${index}`;
        const derived = `bcrt1qleaving${index}`;
        await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [account]);
        const [descriptor] = await source.query(
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
           VALUES ('BitcoinRegtest', $1, $2, repeat($3, 65)) RETURNING "id"`,
          [account, `wpkh(${index})`, `c${index}`],
        );
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
             "derivation_index")
           VALUES ('BitcoinRegtest', $1, $3, NULL, NULL, NULL), ('BitcoinRegtest', $2, NULL, $4, 0, 0)`,
          [asked, derived, account, descriptor.id],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
           VALUES ('BitcoinRegtest', $1, $2)`,
          [asked, account],
        );
        await source.query(
          `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "created_at", "synced_at")
           VALUES ($1, 'S-leaving', 'swap', 'Created', now(), now())`,
          [account],
        );
        await together([flows(asked, [['e', 500, 0, null]]), flows(derived, [['e', 500, 0, 7]])], SYNC_ROLE);
        const [before] = await source.query(
          `SELECT "due", (SELECT count(*)::int FROM "btc_address_transaction"
                          WHERE "address" = ANY($2::text[])) AS "receipts"
           FROM "wallet_history_state" WHERE "wallet_account_id" = $1`,
          [account, [asked, derived]],
        );
        expect(before).toEqual({ due: true, receipts: 2 });
        // The owner of the tables, and the role of the endpoints, which may not write the state of the history.
        await together(
          [[`DELETE FROM "wallet_account" WHERE "id" = $1`, [account]]],
          index === 0 ? undefined : API_ROLE,
        );
        const [left] = await source.query(
          `SELECT (SELECT count(*)::int FROM "btc_address_transaction" WHERE "address" = ANY($2::text[])) AS "receipts",
                  (SELECT count(*)::int FROM "btc_watched_address" WHERE "address" = ANY($2::text[])) AS "addresses",
                  (SELECT count(*)::int FROM "wallet_history_state" WHERE "wallet_account_id" = $1) AS "states"`,
          [account, [asked, derived]],
        );
        expect(left).toEqual({ receipts: 0, addresses: 0, states: 0 });
      }
    });

    // The sync of an address writes all of its rows in one statement and holds the lock of the chain meanwhile
    // (`saveAddressSync` of src/sync/bitcoin/bitcoin-store.ts), and a function keeps the plan of its first call on a
    // connection. A join of the old and the new rows of a statement that was planned for the one row of a short address
    // is a nested loop, which compares rows times rows for a long one. So no trigger function joins them, and that is
    // what this asserts, on the functions as the database holds them: a transition table is only ever read by a `FROM`
    // of its own, and the one function that reads both takes their difference as sets (`EXCEPT`), with no alias a
    // condition could name. No time is compared (CONTRIBUTING.md, "No test ... fails because ... took longer").
    it('joins the old and the new rows of a statement in no trigger function', async () => {
      const definitions: { name: string; definition: string }[] = await source.query(
        `SELECT p."proname" AS "name", pg_get_functiondef(p."oid") AS "definition" FROM pg_proc p
         WHERE p."proname" = ANY($1::text[])`,
        [SWAP_FUNCTIONS],
      );
      expect(definitions.map(({ name }) => name).sort()).toEqual([...SWAP_FUNCTIONS].sort());
      const words = (text: string, pattern: RegExp) => [
        ...new Set([...text.matchAll(pattern)].map((match) => match[1].toUpperCase())),
      ];
      // The word in front of every transition table, by function.
      const before = definitions.map(({ definition }) => words(definition, /(\S+)\s+"(?:old_rows|live_rows)"/g));
      expect(before.filter((found) => found.length > 0).every((found) => found.join() === 'FROM')).toBe(true);
      expect(before.filter((found) => found.length > 0)).toHaveLength(5);
      // What follows a transition table in the functions that read both.
      const both = definitions.filter(({ definition }) => words(definition, /"(old_rows|live_rows)"/g).length === 2);
      expect(
        both.map(({ name, definition }) => [name, words(definition, /"(?:old_rows|live_rows)"\s*(\)|\S+)/g).sort()]),
      ).toEqual([['swap_receipt_changed', [')', 'EXCEPT']]]);
    });

    // The same at a volume: the function gives the right accounts for the rows of a long address that is written after
    // a short one on one connection, whatever plan that connection keeps. The times are printed as information for a
    // pull request and judge nothing: no assertion reads one, and the volume is one the square of it also ends within
    // the timeout of the test, which only ends a test that hangs.
    it('gives the accounts of a long address that is written after a short one on one connection', async () => {
      const ROWS = 5_000;
      const SHORT = 'bcrt1qshort';
      const LONG = 'bcrt1qlong';
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index")
         VALUES ('BitcoinRegtest', $1, NULL, NULL, NULL), ('BitcoinRegtest', $2, NULL, NULL, NULL)`,
        [SHORT, LONG],
      );
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id")
         VALUES ('BitcoinRegtest', $1, $2)`,
        [LONG, ACCOUNT],
      );
      /** The rows of an address as its sync writes them, all at the block `height`. */
      const sync = (address: string, rows: number, height: number | null): [string, unknown[]] => [
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         SELECT 'BitcoinRegtest', $1, lpad(to_hex(i), 64, '0'), 1000, 0, $3::int FROM generate_series(1, $2::int) AS i
         ON CONFLICT ("blockchain", "address", "txid") DO UPDATE SET "received" = EXCLUDED."received",
           "sent" = EXCLUDED."sent", "block_height" = EXCLUDED."block_height"`,
        [address, rows, height],
      ];
      const figures: Record<string, number> = {};
      const writer = new Client({ connectionString: testDatabaseUrl() });
      await writer.connect();
      /** What the statement sent, after a match; its time goes to the figures. */
      const write = async (name: string, sql: string, params: unknown[]) => {
        await matched();
        return during(async () => {
          const start = performance.now();
          await writer.query(sql, params);
          figures[name] = Math.round(performance.now() - start);
        });
      };
      try {
        await writer.query(`SET ROLE "${SYNC_ROLE}"`);
        // The first calls of the functions on this connection, each with one row.
        await writer.query(...sync(SHORT, 1, null));
        await writer.query(...sync(SHORT, 1, 1));
        expect(await write('stored', ...sync(LONG, ROWS, null))).toEqual([WAKE]);
        // Every row confirms, and the same rows again.
        expect(await write('confirmed', ...sync(LONG, ROWS, 9))).toEqual([WAKE]);
        expect(await marked()).toBe(true);
        expect(await write('unchanged', ...sync(LONG, ROWS, 9))).toEqual([]);
        expect(await marked()).toBe(false);
        // One row among them gets another amount.
        const one = `UPDATE "btc_address_transaction" SET "received" = "received" + 1
           WHERE "blockchain" = 'BitcoinRegtest' AND "address" = $1 AND "txid" = lpad(to_hex($2::int), 64, '0')`;
        expect(await write('oneChanged', one, [LONG, ROWS / 2])).toEqual([WAKE]);
        // A reorg takes the block of every row (`rollback` of the store), and the address loses its rows.
        const fork = `UPDATE "btc_address_transaction" SET "block_height" = NULL, "block_time" = NULL
           WHERE "blockchain" = 'BitcoinRegtest' AND "address" = $1 AND "block_height" > 8`;
        expect(await write('fork', fork, [LONG])).toEqual([WAKE]);
        const gone = `DELETE FROM "btc_address_transaction" WHERE "blockchain" = 'BitcoinRegtest' AND "address" = $1`;
        expect(await write('deleted', gone, [LONG])).toEqual([WAKE]);
        expect(await marked()).toBe(true);
      } finally {
        await writer.end();
        // Every run prints its figures, a failed one too. No assertion compares a time.
        console.log(JSON.stringify({ rows: ROWS, milliseconds: figures }));
      }
    }, 600_000);

    it('wakes the matching when something comes in on the Spark wallet of an account that can have a swap', async () => {
      await matched();
      expect(await during(() => receive('r-0', OTHER))).toEqual([]);
      for (const method of ['spark', 'lightning']) {
        await matched();
        expect(await during(() => receive(`r-${method}`, ACCOUNT, method))).toEqual([WAKE]);
        expect(await marked()).toBe(true);
        await matched();
        const done = `UPDATE "spark_payment" SET "status" = 'completed', "updated_at" = now() WHERE "id" = $1`;
        expect(await during(() => together([[done, [`r-${method}`]]], SYNC_ROLE))).toEqual([WAKE]);
        expect(await marked()).toBe(true);
        // Stored again as it is.
        await matched();
        expect(await during(() => source.query(done, [`r-${method}`]))).toEqual([]);
      }
      expect(
        await during(() => source.query(`UPDATE "spark_payment" SET "status" = 'completed' WHERE "id" = 'r-0'`)),
      ).toEqual([]);
    });

    it('wakes the matching when a transaction of DFX of an account with a swap is stored, changes or is gone', async () => {
      const gone = `DELETE FROM "dfx_transaction" WHERE "uid" = $1`;
      await matched();
      // A purchase of an account without a swap is the link job's to tell, at the end of its batch.
      const foreign = (state: string): [string, unknown[]] => [DFX_ROW, [OTHER, 'B0', 'buy', state, null]];
      for (const none of [foreign('Created'), foreign('Completed'), [gone, ['B0']] as [string, unknown[]]]) {
        expect(await during(() => together([none], SYNC_ROLE))).toEqual([]);
      }
      expect(
        await source.query(`SELECT 1 FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [OTHER]),
      ).toEqual([]);
      // A purchase of an account that has a swap can share a receipt on a chain with the swap, and then changes what
      // the swap is credited: it wakes like the swap itself, when it is stored after the swap and when it changes.
      expect(await during(() => together([dfx('B1', 'buy', 'Created')], SYNC_ROLE))).toEqual([WAKE]);
      expect(await marked()).toBe(true);
      await matched();
      expect(await during(() => together([dfx('B1', 'buy', 'Completed')], SYNC_ROLE))).toEqual([WAKE]);
      expect(await marked()).toBe(true);
      // The next sync of the link stores the row again with its time only.
      await matched();
      expect(await during(() => together([dfx('B1', 'buy', 'Completed')], SYNC_ROLE))).toEqual([]);
      expect(await marked()).toBe(false);
      expect(await during(() => together([dfx('S1', 'swap', 'Created')], SYNC_ROLE))).toEqual([WAKE]);
      expect(await marked()).toBe(true);
      for (const change of [dfx('S1', 'swap', 'Processing'), dfx('S1', 'swap', 'Processing', '0.5')]) {
        await matched();
        expect(await during(() => together([change], SYNC_ROLE))).toEqual([WAKE]);
        expect(await marked()).toBe(true);
        // The next sync of the link stores the row again with its time only.
        await matched();
        expect(await during(() => together([change], SYNC_ROLE))).toEqual([]);
        expect(await marked()).toBe(false);
      }
      // Every other column DFX names, and a row that becomes or stops being a swap.
      for (const set of [
        `"input_tx_id" = 'aa'`,
        `"output_tx_id" = 'bb'`,
        `"chargeback_tx_id" = 'cc'`,
        `"fees" = '{"dfx":"1"}'`,
        `"order_uid" = 'o-1'`,
        `"kind" = 'sell'`,
        `"kind" = 'swap'`,
      ]) {
        const write = `UPDATE "dfx_transaction" SET ${set} WHERE "uid" = 'S1'`;
        expect(await during(() => together([[write]], SYNC_ROLE))).toEqual([WAKE]);
        expect(await during(() => together([[write]], SYNC_ROLE))).toEqual([]);
      }
      // In the middle of a batch: the wake is of the transaction that stores the row, with the mark of the link job.
      const stored = [dfx('S2', 'swap', 'Created'), dfx('B2', 'buy', 'Created')];
      expect(await during(() => together(stored, SYNC_ROLE))).toEqual([WAKE]);
      // A row that is gone, the purchase and the swap: marked too, so a notification that is lost is not lost silently.
      for (const uid of ['B2', 'S2']) {
        await matched();
        expect(await during(() => together([[gone, [uid]]], SYNC_ROLE))).toEqual([WAKE]);
        expect(await state()).toEqual([{ due: true, matched: true, fingerprint: 'f' }]);
        expect(await marked()).toBe(true);
      }
      // An account that was never matched is due without a state, and the delete stores none.
      await together([dfx('S3', 'swap', 'Created')], SYNC_ROLE);
      await source.query(`DELETE FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
      expect(await during(() => together([[gone, ['S3']]], SYNC_ROLE))).toEqual([WAKE]);
      expect(await state()).toEqual([]);
      // The account goes with its rows: nothing of it can be marked any more, and nothing fails.
      await source.query(
        `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "created_at", "synced_at")
         VALUES ($1, 'S9', 'swap', 'Created', now(), now())`,
        [OTHER],
      );
      await receive('r-9', OTHER);
      expect(await during(() => source.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [OTHER]))).toEqual([
        `${HISTORY_MATCH_CHANNEL} ${OTHER}`,
      ]);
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

  // Migration `1799512100000-DfxSwapIndexes`: the indexes of the feature on tables that hold rows before it are built
  // concurrently, outside the transaction of the migration run, so no build stops a write of a live table.
  describe('the indexes, built outside the transaction of the run', () => {
    const NAMES = SWAP_INDEXES.map(({ name }) => name);
    /** The indexes that exist, by name: their object id, whether Postgres reads them, and their definition. */
    const built = async (): Promise<Record<string, { oid: string; valid: boolean; definition: string }>> => {
      const rows: { name: string; oid: string; valid: boolean; definition: string }[] = await source.query(
        `SELECT c."relname" AS "name", c."oid"::text AS "oid", i."indisvalid" AND i."indisready" AS "valid",
           pg_get_indexdef(c."oid") AS "definition"
         FROM pg_index i JOIN pg_class c ON c."oid" = i."indexrelid" WHERE c."relname" = ANY($1::text[])`,
        [NAMES],
      );
      return Object.fromEntries(rows.map(({ name, ...index }) => [name, index]));
    };
    const valid = async () =>
      Object.entries(await built())
        .filter(([, index]) => index.valid)
        .map(([name]) => name)
        .sort();

    it('has the four indexes, all valid, after the run of the migrations', async () => {
      // In the order they are built: the three the triggers read first.
      expect(NAMES).toEqual([
        'IDX_dfx_transaction_swap',
        'IDX_btc_outgoing_transaction_swap',
        'IDX_spark_send_request_swap',
        'IDX_spark_send_request_payment',
      ]);
      // `freshSchema` ran every migration with the runner, all pending ones in one transaction until this one.
      expect(await valid()).toEqual([...NAMES].sort());
      expect(await source.query(`SELECT "name" FROM "migrations" WHERE "name" LIKE 'DfxSwap%' ORDER BY "id"`)).toEqual([
        { name: 'DfxSwap1799512000000' },
        { name: 'DfxSwapIndexes1799512100000' },
      ]);
      // The migrations after it ran in the transaction it opened again, and are recorded as well.
      const [{ later }] = await source.query(
        `SELECT count(*)::int AS "later" FROM "migrations"
         WHERE "id" > (SELECT "id" FROM "migrations" WHERE "name" = 'DfxSwapIndexes1799512100000')`,
      );
      expect(later).toBeGreaterThan(0);
    });

    it('commits the transaction of the run before it builds or drops, and leaves one open for the runner', async () => {
      const runner = source.createQueryRunner();
      const migration = new DfxSwapIndexes1799512100000();
      /** Whether another connection sees the row the open transaction of the runner wrote. */
      const committed = async (id: string) =>
        (await source.query(`SELECT 1 FROM "wallet_account" WHERE "id" = $1`, [id])).length > 0;
      const before = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2'];
      try {
        // As the runner: a transaction is open, and what the migrations before this one did is in it.
        await runner.startTransaction();
        await runner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [before[0]]);
        expect(await committed(before[0])).toBe(false);
        await migration.down(runner);
        // Seen by another connection while the transaction of the runner is still open: both were committed.
        expect(await committed(before[0])).toBe(true);
        expect(await built()).toEqual({});
        expect(runner.isTransactionActive).toBe(true);
        await runner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [before[1]]);
        await migration.up(runner);
        expect(await committed(before[1])).toBe(true);
        expect(await valid()).toEqual([...NAMES].sort());
        // The transaction the runner records the migration in: what it holds is its own to commit or to roll back.
        expect(runner.isTransactionActive).toBe(true);
        await runner.query(`DELETE FROM "wallet_account" WHERE "id" = ANY($1::uuid[])`, [before]);
        await runner.rollbackTransaction();
        expect(await committed(before[0])).toBe(true);
        // The migration takes no lock of its own (the run is serialised by its data source), so none is left.
        const [{ locks }] = await source.query(
          `SELECT count(*)::int AS "locks" FROM pg_locks WHERE "locktype" = 'advisory' AND "database" =
             (SELECT "oid" FROM pg_database WHERE "datname" = current_database())`,
        );
        expect(locks).toBe(0);
      } finally {
        await runner.release();
        await source.query(`DELETE FROM "wallet_account" WHERE "id" = ANY($1::uuid[])`, [before]);
      }
    });

    // A build that was interrupted leaves an index that exists and is INVALID: Postgres writes it and never reads it,
    // and `CREATE INDEX … IF NOT EXISTS` would keep it. The leftover here is a real one: a concurrent build that
    // failed, under the name of an index of the migration and with another definition.
    it('drops an index a build left invalid and builds it again, keeps a valid one, and builds a missing one', async () => {
      const runner = source.createQueryRunner();
      const migration = new DfxSwapIndexes1799512100000();
      try {
        const first = await built();
        // Run again over valid indexes: nothing is dropped, nothing is built.
        await migration.up(runner);
        expect(await built()).toEqual(first);
        // One index is missing, and one is the leftover of a failed build.
        await source.query(`DROP INDEX "IDX_spark_send_request_payment"`);
        await source.query(`DROP INDEX "IDX_dfx_transaction_swap"`);
        // The triggers do not need the indexes to be right, only to be fast: without the two, a swap of DFX and two
        // purchases of its account are stored, and the account is marked due as with them.
        await source.query(`DELETE FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
        await source.query(
          `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "created_at", "synced_at")
           VALUES ($1, 'I3', 'swap', 'Created', now(), now())`,
          [ACCOUNT],
        );
        await source.query(`UPDATE "wallet_history_state" SET "due" = false WHERE "wallet_account_id" = $1`, [ACCOUNT]);
        await source.query(
          `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "created_at", "synced_at")
           VALUES ($1, 'I1', 'buy', 'Completed', now(), now()), ($1, 'I2', 'buy', 'Completed', now(), now())`,
          [ACCOUNT],
        );
        expect(
          await source.query(`SELECT "due" FROM "wallet_history_state" WHERE "wallet_account_id" = $1`, [ACCOUNT]),
        ).toEqual([{ due: true }]);
        await expect(
          source.query(`CREATE UNIQUE INDEX CONCURRENTLY "IDX_dfx_transaction_swap" ON "dfx_transaction" ("kind")`),
        ).rejects.toThrow('could not create unique index');
        const broken = await built();
        expect(broken.IDX_dfx_transaction_swap).toMatchObject({ valid: false });
        expect(broken.IDX_dfx_transaction_swap.definition).toContain('UNIQUE');
        expect(broken.IDX_spark_send_request_payment).toBeUndefined();
        expect(await valid()).toEqual(['IDX_btc_outgoing_transaction_swap', 'IDX_spark_send_request_swap']);
        // The next run of the migration.
        await migration.up(runner);
        const rebuilt = await built();
        expect(await valid()).toEqual([...NAMES].sort());
        expect(rebuilt.IDX_dfx_transaction_swap.definition).toBe(first.IDX_dfx_transaction_swap.definition);
        expect(rebuilt.IDX_dfx_transaction_swap.oid).not.toBe(broken.IDX_dfx_transaction_swap.oid);
        expect(rebuilt.IDX_spark_send_request_payment.definition).toBe(first.IDX_spark_send_request_payment.definition);
        // The two that were valid are the same objects as before: kept, not built again.
        for (const kept of ['IDX_btc_outgoing_transaction_swap', 'IDX_spark_send_request_swap']) {
          expect(rebuilt[kept]).toEqual(first[kept]);
        }
        // Down removes the four and nothing else, and is repeatable like up.
        const others = async () =>
          (await source.query(`SELECT count(*)::int AS "n" FROM pg_indexes WHERE "schemaname" = current_schema()`))[0]
            .n;
        const withThem = await others();
        await migration.down(runner);
        await migration.down(runner);
        expect(await built()).toEqual({});
        expect(await others()).toBe(withThem - NAMES.length);
        await migration.up(runner);
        expect(await valid()).toEqual([...NAMES].sort());
        expect(await others()).toBe(withThem);
      } finally {
        await runner.release();
        await source.query(`DELETE FROM "dfx_transaction" WHERE "uid" IN ('I1', 'I2', 'I3')`);
      }
    });

    // Two containers of wallet-api that start together both run the migrations. The run is serialised by its data
    // source (`WalletMigrationSource`), which never waits in the database. The three tests below: what a wait in the
    // database does to a concurrent build, that a waiting runner holds nothing, and two runners at once.
    const advisoryLocks = async (granted: boolean): Promise<number> => {
      const [{ locks }] = await source.query(
        `SELECT count(*)::int AS "locks" FROM pg_locks WHERE "locktype" = 'advisory' AND "granted" = $1 AND "database" =
           (SELECT "oid" FROM pg_database WHERE "datname" = current_database())`,
        [granted],
      );
      return locks;
    };
    const PROBE = `CREATE INDEX CONCURRENTLY "IDX_lock_probe" ON "dfx_transaction" ("synced_at")`;

    it('shows why no runner may wait for a lock in a statement: a concurrent build deadlocks with that wait', async () => {
      // As the migration did before: the builder holds a session lock, and a second session waits for it in a
      // statement. That statement keeps its snapshot while it waits, the build waits for every older snapshot, and the
      // waiting session for the lock of the builder: Postgres ends one of the two.
      const key = MIGRATION_ADVISORY_LOCK + 1;
      const builder = new Client({ connectionString: testDatabaseUrl() });
      const waiter = new Client({ connectionString: testDatabaseUrl() });
      const outcome = (work: Promise<unknown>) =>
        work.then(
          () => 'done',
          (error: Error) => error.message,
        );
      try {
        await builder.connect();
        await waiter.connect();
        await builder.query(`SELECT pg_advisory_lock($1::bigint)`, [key]);
        const waited = outcome(waiter.query(`SELECT pg_advisory_lock($1::bigint)`, [key]));
        await pollUntil(async () => (await advisoryLocks(false)) === 1);
        const build = await outcome(builder.query(PROBE));
        await builder.query(`SELECT pg_advisory_unlock($1::bigint)`, [key]);
        const outcomes = [build, await waited];
        expect(outcomes.filter((message) => message.includes('deadlock detected'))).toHaveLength(1);
        expect(outcomes.filter((message) => message === 'done')).toHaveLength(1);
      } finally {
        await builder.end();
        await waiter.end();
        await source.query(`DROP INDEX IF EXISTS "IDX_lock_probe"`);
      }
    });

    it('lets a runner wait for another without a statement, a transaction or a snapshot, and find nothing to do', async () => {
      const second = new WalletMigrationSource({
        type: 'postgres',
        url: testDatabaseUrl(),
        migrations: WALLET_MIGRATIONS,
        applicationName: 'second-migration-runner',
      });
      const first = source.createQueryRunner();
      // The pause between two attempts of the second runner: the test sees it wait, and lets it go on.
      let attempts = 0;
      let goOn: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (goOn = resolve));
      second.betweenLockAttempts = async () => {
        attempts += 1;
        await gate;
      };
      let run: Promise<unknown> | undefined;
      try {
        await second.initialize();
        const before = await built();
        // The first runner is at work: it holds the lock of the migration run.
        await first.query(`SELECT pg_advisory_lock($1::bigint)`, [MIGRATION_ADVISORY_LOCK]);
        const ran = second.runMigrations();
        run = ran.catch(() => undefined);
        await pollUntil(() => attempts > 0);
        // What the waiting runner holds in the database: sessions that do nothing, and no request for a lock.
        const sessions: { state: string; xid: string | null; xmin: string | null }[] = await source.query(
          `SELECT "state", "backend_xid"::text AS "xid", "backend_xmin"::text AS "xmin" FROM pg_stat_activity
           WHERE "application_name" = 'second-migration-runner'`,
        );
        expect(sessions.length).toBeGreaterThan(0);
        const busy = sessions.filter(({ state, xid, xmin }) => state !== 'idle' || xid !== null || xmin !== null);
        expect(busy).toEqual([]);
        expect(await advisoryLocks(false)).toBe(0);
        // So a concurrent build of the first runner ends while the second one waits.
        await first.query(PROBE);
        await first.query(`DROP INDEX CONCURRENTLY "IDX_lock_probe"`);
        expect(attempts).toBe(1);
        // The first runner is done. The second gets the lock, finds no pending migration and builds nothing.
        await first.query(`SELECT pg_advisory_unlock($1::bigint)`, [MIGRATION_ADVISORY_LOCK]);
        goOn();
        expect(await ran).toEqual([]);
        expect(await built()).toEqual(before);
        expect(await advisoryLocks(true)).toBe(0);
      } finally {
        await first.query(`SELECT pg_advisory_unlock_all()`);
        goOn();
        await run;
        await first.release();
        await second.destroy();
        await source.query(`DROP INDEX IF EXISTS "IDX_lock_probe"`);
      }
    });

    it('runs two runners at once: both end, the indexes are valid, and the migration is recorded once', async () => {
      const runners = ['a', 'b'].map(
        () => new WalletMigrationSource({ type: 'postgres', url: testDatabaseUrl(), migrations: WALLET_MIGRATIONS }),
      );
      const runner = source.createQueryRunner();
      const recorded = async () =>
        (
          await source.query(
            `SELECT count(*)::int AS "n" FROM "migrations" WHERE "name" = 'DfxSwapIndexes1799512100000'`,
          )
        )[0].n;
      try {
        await Promise.all(runners.map((each) => each.initialize()));
        // The state both containers find: the migration of the indexes is pending, and so the indexes are missing.
        await new DfxSwapIndexes1799512100000().down(runner);
        await source.query(`DELETE FROM "migrations" WHERE "name" = 'DfxSwapIndexes1799512100000'`);
        const ran = await Promise.all(runners.map((each) => each.runMigrations()));
        // One of them ran the migration; the other found nothing pending.
        expect(ran.map((migrations) => migrations.map(({ name }) => name)).sort()).toEqual([
          [],
          ['DfxSwapIndexes1799512100000'],
        ]);
        expect(await valid()).toEqual([...NAMES].sort());
        expect(await recorded()).toBe(1);
        expect(await source.query(`SELECT "name" FROM "migrations" GROUP BY "name" HAVING count(*) > 1`)).toEqual([]);
        expect(await advisoryLocks(true)).toBe(0);
        // Undone and run again through the runner, serialised as well: the newest record is this migration's.
        await runners[1].undoLastMigration();
        expect(await built()).toEqual({});
        expect(await recorded()).toBe(0);
        expect((await runners[0].runMigrations()).map(({ name }) => name)).toEqual(['DfxSwapIndexes1799512100000']);
        expect(await valid()).toEqual([...NAMES].sort());
        expect(await recorded()).toBe(1);
      } finally {
        await runner.release();
        await Promise.all(runners.map((each) => each.destroy()));
      }
    });

    it('is the data source of the start of wallet-api and of the migration CLI', async () => {
      const before = process.env.DATABASE_URL;
      process.env.DATABASE_URL = testDatabaseUrl();
      try {
        const { default: started } = await import('../../src/data-source');
        expect(started).toBeInstanceOf(WalletMigrationSource);
        expect(source).toBeInstanceOf(WalletMigrationSource);
      } finally {
        if (before === undefined) {
          delete process.env.DATABASE_URL;
        } else {
          process.env.DATABASE_URL = before;
        }
      }
    });
  });

  // The rollout: the sync service runs no migrations (wallet-api does), so a new sync service can start before this
  // migration has run. While `dfxSwap` is off it then has to work as the sync service before the feature, with the
  // role of the sync service: no statement of the match or of the link job may name what this migration adds.
  it('leaves a sync service with dfxSwap off working on the schema before it, and the same after it', async () => {
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    const sync = SyncDatabase.connect(url.toString(), new MemoryLogger());
    const runner = source.createQueryRunner();
    // The two migrations of the feature, taken back and applied in the order of the runner.
    const steps = [new DfxSwap1799512000000(), new DfxSwapIndexes1799512100000()];
    const migration = {
      up: async (queryRunner: typeof runner) => {
        for (const step of steps) {
          await step.up(queryRunner);
        }
      },
      down: async (queryRunner: typeof runner) => {
        for (const step of [...steps].reverse()) {
          await step.down(queryRunner);
        }
      },
    };
    const history = (swap: boolean) => new HistoryStore(sync, { fiatBalances: false, spark: true, swap });
    const purchase = (uid: string) => dfxRow({ uid, kind: 'buy', state: 'Completed', orderUid: 'o-7' });
    /** A match that stores an entry under this fingerprint; what it read of DFX, and the state it left. */
    const match = async (store: HistoryStore, fingerprint: string) => {
      const read: unknown[] = [];
      const changed = await store.rematch(ACCOUNT, (_chain, rows) => {
        read.push(...rows.map((row) => [row.uid, row.orderUid]));
        return { entries: [], fingerprint };
      });
      const [state] = await source.query(
        `SELECT "fingerprint", "due" FROM "wallet_history_state" WHERE "wallet_account_id" = $1`,
        [ACCOUNT],
      );
      return { changed, read, state };
    };
    await source.query(
      `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id", "linked_at", "next_sync_at")
       VALUES ($1, 'active', decode(repeat('01', 80), 'hex'), '0123456789abcdef', now() - interval '1 hour', now())`,
      [ACCOUNT],
    );
    let up = true;
    try {
      const [link] = await new DfxStore(sync).dueLinks(1);
      await migration.down(runner);
      up = false;
      // Off: the link job stores a history without the order, and the match lists, matches and stores the account.
      expect(await new DfxStore(sync).saveHistory(link, [purchase('R1')], new Date())).toBe(true);
      expect(await history(false).dueAccounts(100)).toContain(ACCOUNT);
      expect(await match(history(false), 'before-1')).toEqual({
        changed: true,
        read: [['R1', null]],
        state: { fingerprint: 'before-1', due: false },
      });
      // On: the feature needs its migration, in the listing, in the match and in the link job.
      await expect(history(true).dueAccounts(100)).rejects.toThrow('wallet_history_swap_entry');
      await expect(match(history(true), 'before-2')).rejects.toThrow('swap');
      await expect(new DfxStore(sync, { swap: true }).saveHistory(link, [purchase('R1')], new Date())).rejects.toThrow(
        'order_uid',
      );
      await migration.up(runner);
      up = true;
      // The same service after the migration: the order is stored whatever the switch says, and the match with the
      // feature off removes the entries one with the feature on left.
      const order = () => source.query(`SELECT "order_uid" FROM "dfx_transaction" WHERE "uid" = 'R1'`);
      expect(await order()).toEqual([{ order_uid: null }]);
      expect(await new DfxStore(sync).saveHistory(link, [purchase('R1')], new Date())).toBe(true);
      expect(await order()).toEqual([{ order_uid: 'o-7' }]);
      expect(await new DfxStore(sync, { swap: true }).saveHistory(link, [purchase('R1')], new Date())).toBe(true);
      await source.query(
        `INSERT INTO "wallet_history_swap_entry" ("wallet_account_id", "id", "kind", "state", "time", "entry", "detail")
         VALUES ($1, 'd-R1', 'swap', 'pending', now(), '{}', '{}')`,
        [ACCOUNT],
      );
      expect((await match(history(false), 'after-1')).read).toEqual([['R1', 'o-7']]);
      expect(
        await source.query(`SELECT 1 FROM "wallet_history_swap_entry" WHERE "wallet_account_id" = $1`, [ACCOUNT]),
      ).toEqual([]);
    } finally {
      if (!up) {
        await migration.up(runner);
      }
      await runner.release();
      await sync.close();
    }
  });

  // The migration of the indexes builds outside the transaction that records it. When a build fails, or a migration
  // after it does, its indexes exist (one of them perhaps INVALID) and it is not recorded: the runner then takes back
  // `1799512000000-DfxSwap` alone, and that has to leave none of the four behind. Two of them name only columns that
  // stay, so they would not go with a column of the feature.
  it('takes the indexes with it when it goes down alone, the valid ones and the leftover of a failed build', async () => {
    const names = SWAP_INDEXES.map(({ name }) => name);
    const indexes = (): Promise<{ name: string; valid: boolean }[]> =>
      source.query(
        `SELECT c."relname" AS "name", i."indisvalid" AS "valid"
         FROM pg_index i JOIN pg_class c ON c."oid" = i."indexrelid" WHERE c."relname" = ANY($1::text[]) ORDER BY 1`,
        [names],
      );
    const count = async () =>
      (await source.query(`SELECT count(*)::int AS "n" FROM pg_indexes WHERE "schemaname" = current_schema()`))[0].n;
    const runner = source.createQueryRunner();
    let up = true;
    try {
      // The leftover of a build that failed, under the name of an index whose columns stay.
      await source.query(`DROP INDEX "IDX_dfx_transaction_swap"`);
      await source.query(
        `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "created_at", "synced_at")
         VALUES ($1, 'L1', 'buy', 'Completed', now(), now()), ($1, 'L2', 'buy', 'Completed', now(), now())`,
        [ACCOUNT],
      );
      await expect(
        source.query(`CREATE UNIQUE INDEX CONCURRENTLY "IDX_dfx_transaction_swap" ON "dfx_transaction" ("kind")`),
      ).rejects.toThrow('could not create unique index');
      expect(await indexes()).toEqual([
        { name: 'IDX_btc_outgoing_transaction_swap', valid: true },
        { name: 'IDX_dfx_transaction_swap', valid: false },
        { name: 'IDX_spark_send_request_payment', valid: true },
        { name: 'IDX_spark_send_request_swap', valid: true },
      ]);
      const withThem = await count();
      const first = new DfxSwap1799512000000();
      await first.down(runner);
      up = false;
      expect(await indexes()).toEqual([]);
      // Up again: no index, as after the first migration alone; down again is exact when none was ever built.
      await first.up(runner);
      expect(await indexes()).toEqual([]);
      const without = await count();
      await first.down(runner);
      expect(await indexes()).toEqual([]);
      await first.up(runner);
      expect(await count()).toBe(without);
      await new DfxSwapIndexes1799512100000().up(runner);
      up = true;
      expect((await indexes()).map(({ valid }) => valid)).toEqual([true, true, true, true]);
      expect(await count()).toBe(withThem);
    } finally {
      if (!up) {
        await new DfxSwap1799512000000().up(runner).catch(() => undefined);
        await new DfxSwapIndexes1799512100000().up(runner);
      }
      await runner.release();
      await source.query(`DELETE FROM "dfx_transaction" WHERE "uid" IN ('L1', 'L2')`);
    }
  });

  it('goes down and up again, and keeps the payments', async () => {
    const added = async () => {
      const [row] = await source.query(
        `SELECT (SELECT count(*)::int FROM pg_trigger WHERE "tgname" LIKE 'swap\\_%') AS "triggers",
                (SELECT count(*)::int FROM pg_proc WHERE "proname" = ANY($1::text[])) AS "functions",
                (SELECT count(*)::int FROM pg_indexes WHERE "indexname" = ANY($2::text[])) AS "indexes",
                (SELECT count(*)::int FROM information_schema.columns
                 WHERE "table_name" = 'wallet_history_state'
                   AND "column_name" LIKE 'swap\\_written\\_%') AS "mark",
                to_regproc('live_account_rows_changed') IS NOT NULL AS "live"`,
        [SWAP_FUNCTIONS, SWAP_INDEXES.map(({ name }) => name)],
      );
      return row;
    };
    const all = { triggers: 21, functions: 11, indexes: 4, mark: 3, live: true };
    expect(await added()).toEqual(all);
    const runner = source.createQueryRunner();
    try {
      // The runner takes the later migration back first: the indexes, and nothing else.
      await new DfxSwapIndexes1799512100000().down(runner);
      expect(await added()).toEqual({ ...all, indexes: 0 });
      await new DfxSwap1799512000000().down(runner);
      // Exactly what it added: the functions of the live events of the account stay.
      expect(await added()).toEqual({ triggers: 0, functions: 0, indexes: 0, mark: 0, live: true });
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
      // The first migration builds no index on a table that holds rows: the triggers work without one.
      expect(await added()).toEqual({ ...all, indexes: 0 });
      await pay('e', SWAP);
      await new DfxSwapIndexes1799512100000().up(runner);
      expect(await added()).toEqual(all);
      expect(await columns(source)).toHaveLength(4);
      await pay('d', SWAP);
    } finally {
      await runner.release();
    }
  });
});
