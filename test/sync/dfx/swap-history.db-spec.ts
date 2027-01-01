import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { decodeSparkAddress } from '../../../src/addresses/spark-address';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import { DfxHistoryStore } from '../../../src/dfx-history/dfx-history.store';
import { HistoryIds } from '../../../src/dfx-history/history-ids';
import { HISTORY_MATCH_CHANNEL } from '../../../src/migrations/1799512000000-DfxSwap';
import { historyEntries } from '../../../src/dfx-history/history-source';
import { SyncDatabase } from '../../../src/sync/database';
import {
  SWAP_WAKE_MISSED,
  SWAP_WAKE_UNJUDGED,
  SWAP_WAKE_WAIT_MS,
  matchJob,
  swapSafetyNet,
} from '../../../src/sync/dfx/dfx-module';
import { DfxStore } from '../../../src/sync/dfx/dfx-store';
import { sparkEntryId } from '../../../src/sync/dfx/history-matcher';
import { HistoryStore } from '../../../src/sync/dfx/history-store';
import { VALID_SPARK_ADDRESS } from '../../spark-address.fixtures';
import { pollUntil } from '../../support/poll';
import { featuresWith } from '../../wallet-features.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { TXID, dfxRow } from './fixtures';

// README.md "Swap", on the database as the role of the sync service: what the history reads of a swap while the feature
// `dfxSwap` is on (the swap of an outbox row and of a Spark send, the payment hash, the identity of the Spark wallet, the
// order of a DFX transaction), and that it reads none of it while the feature is off. CONTRIBUTING.md "Password accounts
// are equal to PRF accounts": both run for an account of each kind.
const ACCOUNTS = [
  ['prf', '00000000-0000-4000-8000-0000000000f1'],
  ['password', '00000000-0000-4000-8000-0000000000f2'],
] as const;
const ORDER = 'Q0000000000000201';
const TO_BTC = { orderUid: ORDER, targetAssetId: 'Bitcoin:BTC', targetAmount: '0.00019' };
const TO_SPARK = { orderUid: 'Q0000000000000202', targetAssetId: 'Spark:BTC', targetAmount: '0.00026' };
const HASH = 'ab'.repeat(32);
const TRANSFER = '019b1f00-0000-7000-8000-00000000000a';
const ADDRESS = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe.each(ACCOUNTS)('swaps in the merged history on the database (%s account)', (seedProtection, account) => {
  let source: DataSource;
  let sync: SyncDatabase;
  const on = () => new HistoryStore(sync, { fiatBalances: false, spark: true, swap: true });
  const off = () => new HistoryStore(sync, { fiatBalances: false, spark: true });
  type Row = { id: string; entry: { kind: string; state: string; legs: unknown[] }; detail: object };
  /** The stored entries as a reader with the switch in this position reads them. */
  const read = (dfxSwap: boolean): Promise<Row[]> =>
    source.query(
      `SELECT "id", "entry", "detail" FROM ${historyEntries(dfxSwap)} "history"
       WHERE "wallet_account_id" = $1 ORDER BY "id"`,
      [account],
    );
  const entries = async (store: HistoryStore) => {
    await source.query(`DELETE FROM "wallet_history_state"`);
    await matchJob(store, new MemoryLogger(), jest.fn()).run();
    return read(true);
  };
  const kinds = async (store: HistoryStore) =>
    (await entries(store)).map(({ id, entry }) => [id, entry.kind, entry.state]);
  /** The entries as they are stored now, without a match. */
  const kindsStored = async () => (await read(true)).map(({ id, entry }) => [id, entry.kind, entry.state]);
  /**
   * The writes of a swap no match has taken, oldest first, each as its notification names it:
   * `'<account>:<transaction>'`.
   */
  const marks = async (): Promise<string[]> =>
    (
      await source.query(
        `SELECT s."wallet_account_id" || ':' || x."xid" AS "mark"
         FROM "wallet_history_state" s, unnest(s."swap_written_xids") WITH ORDINALITY AS x("xid", "n")
         WHERE s."due" AND (s."matched_at" IS NULL OR s."swap_written_at" > s."matched_at")
         ORDER BY x."n"`,
      )
    ).map((row: { mark: string }) => row.mark);
  const unmatched = async () => (await marks()).length;
  /** The store with the feature on that hands the writes its matches take to `taken`. */
  const taking = (taken: (marks: string[], more: number) => void) =>
    new HistoryStore(sync, { fiatBalances: false, spark: true, swap: true, swapMarksTaken: taken });
  /** The three columns of the marks as they are stored. */
  const stored = async (): Promise<{ at: Date | null; xids: string[] | null; more: number }> =>
    (
      await source.query(
        `SELECT "swap_written_at" AS "at", "swap_written_xids"::text[] AS "xids", "swap_written_more" AS "more"
         FROM "wallet_history_state"`,
      )
    )[0];
  const PAYMENT_WRITTEN = `UPDATE "spark_payment" SET "fee_sats" = "fee_sats" + 1, "updated_at" = now() WHERE "id" = 'ln-1'`;
  /** A safety net whose clock and timer are the test's: `wait` lets the time of a notification pass. */
  const netOfTest = () => {
    let at = 0;
    let expire: () => void = () => undefined;
    const log = new MemoryLogger();
    const net = swapSafetyNet(log, {
      now: () => at,
      timers: {
        setTimeout: (callback) => {
          expire = callback;
          return callback;
        },
        clearTimeout: () => undefined,
      },
    });
    const wait = () => {
      at += SWAP_WAKE_WAIT_MS;
      expire();
    };
    const logged = () => log.entries.map((entry) => [entry.message, entry.fields]);
    return { net, wait, logged };
  };

  beforeAll(async () => {
    source = await freshSchema();
    sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    await source.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, $2)`, [
      account,
      seedProtection,
    ]);
    await source.query(
      `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id", "linked_at", "next_sync_at")
       VALUES ($1, 'active', decode(repeat('01', 80), 'hex'), '0123456789abcdef', now() - interval '1 hour', now())`,
      [account],
    );
    // A Lightning payment of 20,000 sats for a swap to Bitcoin.
    await source.query(
      `INSERT INTO "spark_payment" ("wallet_account_id", "id", "direction", "method", "status", "amount_sats",
         "fee_sats", "paid_at", "details", "updated_at")
       VALUES ($1, 'ln-1', 'send', 'lightning', 'completed', 20000, 7, '2026-12-15T10:00:00Z', $2, now() - interval '1 hour')`,
      [account, JSON.stringify({ paymentHash: HASH.toUpperCase() })],
    );
    await source.query(
      `INSERT INTO "spark_send_request" ("wallet_account_id", "destination", "status", "payment_id", "swap", "updated_at")
       VALUES ($1, 'lnbc200u1pexample', 'published', 'ln-1', $2, now() - interval '1 hour')`,
      [account, JSON.stringify(TO_BTC)],
    );
    // A Bitcoin payment of 26,000 sats for a swap to Spark.
    await source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "block_height",
         "block_hash", "block_time", "synced_at")
       VALUES ('BitcoinRegtest', $1, '00', 43, 141, 'confirmed', 1, $2, '2026-12-15T09:00:00Z', now() - interval '1 hour')`,
      [TXID(0x51), TXID(1)],
    );
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "first_requested_at", "last_requested_at", "synced_at")
       VALUES ('BitcoinRegtest', $1, now() - interval '2 hours', now(), now())`,
      [ADDRESS],
    );
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id", "first_requested_at",
         "last_requested_at") VALUES ('BitcoinRegtest', $1, $2, now() - interval '2 hours', now())`,
      [ADDRESS, account],
    );
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent")
       VALUES ('BitcoinRegtest', $1, $2, 73957, 100000)`,
      [ADDRESS, TXID(0x51)],
    );
    await source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "swap")
       VALUES ('BitcoinRegtest', $1, $2, '00', '[]', 26000, 43, 'bcrt1qdfxdeposit', $3)`,
      [TXID(0x51), account, JSON.stringify(TO_SPARK)],
    );
    // The payout of that swap: a transfer to the Spark wallet of the account.
    await source.query(
      `INSERT INTO "spark_payment" ("wallet_account_id", "id", "direction", "method", "status", "amount_sats",
         "paid_at", "updated_at")
       VALUES ($1, $2, 'receive', 'spark', 'completed', 25800, '2026-12-15T10:30:00Z', now() - interval '1 hour')`,
      [account, TRANSFER],
    );
    await source.query(
      `INSERT INTO "spark_session" ("wallet_account_id", "identity_public_key", "ended_at") VALUES ($1, $2, now())`,
      [account, IDENTITY],
    );
  });

  afterAll(async () => {
    await sync?.close();
    await source?.destroy();
  });

  it('on: a payment of a swap is a swap before DFX names it; off: it is a send as without the feature', async () => {
    expect(await kinds(on())).toEqual([
      [`c-BitcoinRegtest-${TXID(0x51)}`, 'swap', 'processing'],
      ...[
        [sparkEntryId('ln-1'), 'swap', 'processing'],
        [sparkEntryId(TRANSFER), 'receive', 'completed'],
      ].sort(([a], [b]) => (a < b ? -1 : 1)),
    ]);
    expect((await kinds(off())).map(([, kind]) => kind).sort()).toEqual(['receive', 'send', 'send']);
  });

  it('switched off in wallet-api: the entries stored with the feature on are plain payments at once', async () => {
    await entries(on());
    const page = async (dfxSwap: boolean) =>
      (await new DfxHistoryStore(source, featuresWith({ dfxSwap })).page(account, null, 10)).entries.map((entry) => [
        entry.kind,
        entry.state,
        entry.legs.length,
      ]);
    expect(await page(true)).toEqual([
      ['receive', 'completed', 1],
      ['swap', 'processing', 2],
      ['swap', 'processing', 2],
    ]);
    expect(await page(false)).toEqual([
      ['receive', 'completed', 1],
      ['send', 'completed', 1],
      ['send', 'completed', 1],
    ]);
    // A match with the feature off leaves nothing of the swaps.
    await entries(off());
    expect(await source.query(`SELECT count(*)::int AS "n" FROM "wallet_history_swap_entry"`)).toEqual([{ n: 0 }]);
    expect(await page(true)).toEqual(await page(false));
  });

  it('keeps the order of a DFX transaction, and joins each swap of DFX to its payments while the feature is on', async () => {
    const [link] = await new DfxStore(sync).dueLinks(1);
    const swap = { kind: 'swap', inputAsset: 'BTC', outputAsset: 'BTC', inputAddress: null } as const;
    const rows = [
      // By the payment hash, without an order.
      dfxRow({
        ...swap,
        uid: 'S1',
        state: 'Processing',
        inputNetwork: 'Lightning',
        inputAmount: '0.0002',
        inputTxId: HASH,
        outputNetwork: 'Bitcoin',
      }),
      // A swap of another wallet of the DFX account: a payment of this one names its order, which proves nothing.
      dfxRow({
        ...swap,
        uid: 'F1',
        state: 'Completed',
        inputNetwork: 'Lightning',
        inputAmount: '0.0002',
        inputTxId: 'cd'.repeat(32),
        outputNetwork: 'Bitcoin',
        orderUid: TO_BTC.orderUid,
      }),
      // By the chain transaction, and paid out to the Spark address of the account.
      dfxRow({
        ...swap,
        uid: 'S2',
        state: 'Completed',
        inputTxId: TXID(0x51),
        inputNetwork: 'BitcoinRegtest',
        inputAmount: '0.00026',
        outputNetwork: 'Spark',
        outputAmount: '0.000258',
        outputAddress: VALID_SPARK_ADDRESS,
        orderUid: TO_SPARK.orderUid,
        createdAt: new Date('2026-12-15T09:10:00Z'),
      }),
    ];
    expect(await new DfxStore(sync).saveHistory(link, rows, new Date())).toBe(true);
    expect(await source.query(`SELECT "uid", "order_uid" FROM "dfx_transaction" ORDER BY "uid"`)).toEqual([
      { uid: 'F1', order_uid: TO_BTC.orderUid },
      { uid: 'S1', order_uid: null },
      { uid: 'S2', order_uid: TO_SPARK.orderUid },
    ]);
    const joined = await entries(on());
    expect(joined.map(({ id, entry }) => [id, entry.kind, entry.state, entry.legs])).toEqual([
      [
        'd-S1',
        'swap',
        'processing',
        [
          { assetId: 'Spark:BTC', amount: '0.0002', direction: 'out' },
          { assetId: 'Bitcoin:BTC', amount: '0.00019', direction: 'in', estimated: true },
        ],
      ],
      [
        'd-S2',
        'swap',
        'completed',
        [
          { assetId: 'BitcoinRegtest:BTC', amount: '0.00026', direction: 'out' },
          { assetId: 'Spark:BTC', amount: '0.000258', direction: 'in' },
        ],
      ],
    ]);
    expect(joined[1].detail).toMatchObject({ spark: { paymentId: TRANSFER } });
    // The opaque id the app holds of a payment keeps answering the swap it became part of (README.md "History ids").
    expect(
      await source.query(
        `SELECT "id", "joined" FROM "wallet_history_swap_entry" WHERE "wallet_account_id" = $1 ORDER BY "id"`,
        [account],
      ),
    ).toEqual([
      { id: 'd-S1', joined: [sparkEntryId('ln-1')] },
      { id: 'd-S2', joined: [sparkEntryId(TRANSFER)] },
    ]);
    const ids = new HistoryIds(source, featuresWith({ opaqueHistoryIds: true, dfxSwap: true }));
    const key = sparkEntryId('ln-1');
    expect(await ids.entryId(account, (await ids.ids(account, [key])).get(key) as string)).toBe('d-S1');
    // Off: a swap is matched by its chain transaction only, and every payment of the Spark wallet is its own entry.
    expect((await read(false)).map(({ entry }) => entry.kind).sort()).toEqual(['receive', 'send', 'swap']);
    expect((await kinds(off())).map(([, kind]) => kind).sort()).toEqual(['receive', 'send', 'swap']);
  });

  it('reads the other versions of a payment of a swap: the payment and its speed-ups, never its cancellation', async () => {
    const insert = (txid: string, kind: string, swap: object | null) =>
      source.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "swap", "replaces_txid", "replacement_kind")
         VALUES ('BitcoinRegtest', $1, $2, '00', '[]', 26000, 43, 'bcrt1qdfxdeposit', $3, $4, $5)`,
        [txid, account, swap && JSON.stringify(swap), TXID(0x51), kind],
      );
    await insert(TXID(0x61), 'speedUp', TO_SPARK);
    await insert(TXID(0x62), 'cancel', null);
    const seen: unknown[] = [];
    for (const store of [on(), off()]) {
      await store.rematch(account, (chain) => {
        seen.push(chain.map((tx) => [tx.txId, tx.versions]));
        return { entries: [], fingerprint: `versions-${seen.length}` };
      });
    }
    expect(seen).toEqual([[[TXID(0x51), [TXID(0x61)]]], [[TXID(0x51), undefined]]]);
    await source.query(`DELETE FROM "btc_outgoing_transaction" WHERE "replaces_txid" IS NOT NULL`);
  });

  it('is due again once the send of a swap names its payment, only while the feature is on', async () => {
    await entries(on());
    expect(await on().dueAccounts(10)).toEqual([]);
    await source.query(`UPDATE "spark_send_request" SET "updated_at" = now() WHERE "payment_id" = 'ln-1'`);
    expect(await off().dueAccounts(10)).toEqual([]);
    expect(await on().dueAccounts(10)).toEqual([account]);
  });

  // CONTRIBUTING.md, hard rule on events: the triggers of the migration `1799512000000-DfxSwap` mark the account due and
  // wake the matching in the transaction of the write, and the match that takes the mark hands it to the safety net of
  // the matching (`swapSafetyNet`).
  it.each([
    [
      'its Spark payment changes',
      [`UPDATE "spark_payment" SET "fee_sats" = "fee_sats" + 1, "updated_at" = now() WHERE "id" = 'ln-1'`],
    ],
    ['its chain transaction is written', [`UPDATE "btc_transaction" SET "synced_at" = now()`]],
    [
      'its Spark send names the payment',
      [
        `UPDATE "spark_send_request" SET "payment_id" = NULL WHERE "destination" = 'lnbc200u1pexample'`,
        `UPDATE "spark_send_request" SET "payment_id" = 'ln-1', "updated_at" = now()
         WHERE "destination" = 'lnbc200u1pexample'`,
      ],
    ],
    // What comes in for an account that has a swap: its payout or refund is joined without the interval.
    [
      'something comes in on its Spark wallet',
      [
        `UPDATE "spark_payment" SET "status" = 'pending', "updated_at" = now() WHERE "direction" = 'receive'`,
        `UPDATE "spark_payment" SET "status" = 'completed', "updated_at" = now() WHERE "direction" = 'receive'`,
      ],
    ],
    [
      'something comes in on its address',
      [
        `UPDATE "btc_address_transaction" SET "received" = "received" + 1`,
        `UPDATE "btc_address_transaction" SET "received" = "received" - 1`,
      ],
    ],
    [
      'DFX has a swap of it that is new',
      [
        `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "created_at", "synced_at")
         SELECT "wallet_account_id", 'S8', 'swap', 'Created', now(), now() FROM "dfx_link"`,
        `DELETE FROM "dfx_transaction" WHERE "uid" = 'S8'`,
      ],
    ],
    // A purchase can be paid out in the transaction a swap is paid out in: it changes what the swap is credited.
    [
      'DFX has a purchase of it that is new and names the transaction of its swap',
      [
        `INSERT INTO "dfx_transaction" ("wallet_account_id", "uid", "kind", "state", "output_tx_id", "created_at",
           "synced_at")
         SELECT "wallet_account_id", 'B8', 'buy', 'Completed', '${TXID(0x51)}', now(), now() FROM "dfx_link"`,
        `DELETE FROM "dfx_transaction" WHERE "uid" = 'B8'`,
      ],
    ],
  ])('is due at once, and its match takes the mark of every write, when %s', async (_case, writes) => {
    await entries(on());
    expect(await marks()).toEqual([]);
    const written: string[] = [];
    for (const write of writes) {
      await source.query(write);
      // Each write that is one of a swap adds its mark to the ones before it, and replaces none.
      const now = await marks();
      expect(now.slice(0, written.length)).toEqual(written);
      written.push(...now.slice(written.length));
    }
    // Marked whatever the switch of the sync service says: the mark is the database's.
    expect(await off().dueAccounts(10)).toEqual([account]);
    expect(written.length).toBeGreaterThanOrEqual(1);
    expect(new Set(written).size).toBe(written.length);
    expect(written.every((mark) => new RegExp(`^${account}:[0-9]+$`).test(mark))).toBe(true);
    const taken: [string[], number][] = [];
    await matchJob(
      taking((...args) => taken.push(args)),
      new MemoryLogger(),
      jest.fn(),
    ).run();
    // Taken and cleared in one: what the match hands on is what it found.
    expect(taken).toEqual([[written, 0]]);
    expect(await on().dueAccounts(10)).toEqual([]);
    expect(await stored()).toEqual({ at: null, xids: null, more: 0 });
  });

  it('takes only the writes of a swap of an account that is due with them after its last match', async () => {
    await entries(on());
    const taken: [string[], number][] = [];
    const store = taking((...args) => taken.push(args));
    let matches = 0;
    const match = () => store.rematch(account, () => ({ entries: [], fingerprint: `mark-${(matches += 1)}` }));
    const set = (values: string) => source.query(`UPDATE "wallet_history_state" SET ${values}`);
    const of = (...xids: number[]) => xids.map((xid) => `${account}:${xid}`);
    // Without a write of a swap, and due for another reason.
    await match();
    await set(`"due" = true`);
    await match();
    // Writes a match took that takes no marks (the previous version of the service, or `dfxSwap` off): it clears `due`
    // and leaves the rest. Such a list is none, also with a count.
    await set(`"due" = true, "swap_written_xids" = '{5}', "swap_written_at" = "matched_at" - interval '1 second'`);
    await match();
    await set(
      `"due" = false, "swap_written_xids" = '{6}', "swap_written_more" = 3, "swap_written_at" = clock_timestamp()`,
    );
    await match();
    expect(taken).toEqual([]);
    expect(await stored()).toEqual({ at: null, xids: null, more: 0 });
    // Due with writes after the last match, and never matched: every write of the list, in its order.
    await set(`"due" = true, "swap_written_xids" = '{7,70,71}', "swap_written_at" = clock_timestamp()`);
    await match();
    await set(`"due" = true, "swap_written_xids" = '{8}', "swap_written_at" = clock_timestamp(), "matched_at" = NULL`);
    await match();
    expect(taken).toEqual([
      [of(7, 70, 71), 0],
      [of(8), 0],
    ]);
    // A match that fails takes nothing: the marks stay for the next one.
    await set(
      `"due" = true, "swap_written_xids" = '{9,90}', "swap_written_more" = 4, "swap_written_at" = clock_timestamp()`,
    );
    await expect(
      store.rematch(account, () => {
        throw new Error('no match');
      }),
    ).rejects.toThrow('no match');
    expect(taken).toHaveLength(2);
    expect(await stored()).toMatchObject({ xids: ['9', '90'], more: 4 });
    // With the writes beyond the marks the row kept, which the match hands on as their number.
    await match();
    expect(taken[2]).toEqual([of(9, 90), 4]);
    expect(await stored()).toEqual({ at: null, xids: null, more: 0 });
    await entries(on());
  });

  // A second write of an account before its match adds its mark and replaces none: the notification of the first
  // write can be the one that is lost, and it is judged by its own notification. The writes are real, the triggers
  // of the migration mark them, the match takes them all at once, and the clock and the timer are the test's.
  it('logs the first of two writes before one match when only its notification is lost', async () => {
    await entries(on());
    const { net, wait, logged } = netOfTest();
    const job = net.guard(matchJob(taking(net.taken), new MemoryLogger(), jest.fn()));
    // The run after the start is the catch-up; the next ones are judged.
    await job.run();
    await source.query(PAYMENT_WRITTEN);
    const [first] = await marks();
    await source.query(PAYMENT_WRITTEN);
    await source.query(`UPDATE "btc_transaction" SET "synced_at" = now()`);
    const written = await marks();
    expect(written).toHaveLength(3);
    expect(written[0]).toBe(first);
    expect(new Set(written).size).toBe(3);
    // The notifications of the second and the third write arrive, before and after the match: the one of the first
    // never does.
    net.notified(written[1]);
    await job.run();
    expect(await marks()).toEqual([]);
    net.notified(written[2]);
    expect(logged()).toEqual([]);
    wait();
    expect(logged()).toEqual([[SWAP_WAKE_MISSED, { writes: 1 }]]);
    // With all three notifications nothing is logged.
    for (let write = 0; write < 3; write += 1) {
      await source.query(PAYMENT_WRITTEN);
    }
    (await marks()).forEach(net.notified);
    await job.run();
    wait();
    expect(logged()).toHaveLength(1);
  });

  // The bound of the marks of one account (`SWAP_MARKS_KEPT` of the migration): the writes beyond it have no mark, so
  // a judged run logs their number as not judged, at once, and judges the marks that were kept as ever.
  it('logs the writes beyond the marks an account keeps as not judged, in a judged run only', async () => {
    await entries(on());
    const { net, wait, logged } = netOfTest();
    const job = net.guard(matchJob(taking(net.taken), new MemoryLogger(), jest.fn()));
    const beyond = async () => {
      await source.query(PAYMENT_WRITTEN);
      await source.query(`UPDATE "wallet_history_state" SET "swap_written_more" = 2`);
      (await marks()).forEach(net.notified);
      await job.run();
      expect(await stored()).toEqual({ at: null, xids: null, more: 0 });
      wait();
    };
    // The catch-up after the start judges nothing.
    await beyond();
    expect(logged()).toEqual([]);
    await beyond();
    expect(logged()).toEqual([[SWAP_WAKE_UNJUDGED, { writes: 2 }]]);
  });

  // The rollout and the switch: while `dfxSwap` is off, the match names no column of the marks, takes none and clears
  // none; the triggers mark whatever the switch says. A mark left so is taken by the first run after the feature is
  // switched on (a start of the service: the catch-up, which is not judged), if its account is still due with it; the
  // list of an account that was matched meanwhile is none.
  it('takes no mark while the feature is off, and the one left is taken by the first run after it is on, unjudged', async () => {
    await entries(on());
    const sql: string[] = [];
    const recorded = {
      query: (text: string, params?: readonly unknown[]) => {
        sql.push(text);
        return sync.query(text, params);
      },
      transaction: <T>(work: (tx: never) => Promise<T>) =>
        sync.transaction((tx) =>
          work({
            query: (text: string, params?: readonly unknown[]) => {
              sql.push(text);
              return tx.query(text, params);
            },
          } as never),
        ),
    };
    const offJob = matchJob(
      new HistoryStore(recorded as never, { fiatBalances: false, spark: true }),
      new MemoryLogger(),
      jest.fn(),
    );
    // Off: a write is marked and matched, and the match leaves the columns of the marks as they are.
    await source.query(PAYMENT_WRITTEN);
    const [matchedOff] = await marks();
    await offJob.run();
    expect(sql.some((text) => text.includes('INSERT INTO "wallet_history_state"'))).toBe(true);
    expect(sql.filter((text) => /swap_written|order_uid|"swap"/.test(text))).toEqual([]);
    expect(await off().dueAccounts(10)).toEqual([]);
    expect((await stored()).xids).toEqual([matchedOff.split(':')[1]]);
    expect(await marks()).toEqual([]);
    // A write just before the feature is switched on, which no match with it off has taken.
    await source.query(PAYMENT_WRITTEN);
    const left = await marks();
    expect(left).toHaveLength(1);
    expect(left).not.toContain(matchedOff);
    // On: the service starts. Its first run takes the mark that was left, and only that, and judges nothing.
    const { net, wait, logged } = netOfTest();
    const taken: string[][] = [];
    const store = taking((marksTaken, more) => {
      taken.push(marksTaken);
      net.taken(marksTaken, more);
    });
    const job = net.guard(matchJob(store, new MemoryLogger(), jest.fn()));
    await job.run();
    expect(taken).toEqual([left]);
    expect(await stored()).toEqual({ at: null, xids: null, more: 0 });
    wait();
    expect(logged()).toEqual([]);
    // From then on a write whose notification is lost is logged.
    await source.query(PAYMENT_WRITTEN);
    await job.run();
    wait();
    expect(logged()).toEqual([[SWAP_WAKE_MISSED, { writes: 1 }]]);
  });

  // REVIEW.md, a periodic comparison that repairs a lost event without logging the defect: the write of a swap can
  // commit after a run of the matching began and before the run takes its account. The safety net judges the mark the
  // match itself takes, so that write is judged like every other. The clock and the timer are the test's.
  it('logs a write that commits after the run began when its notification never arrives, and none that does', async () => {
    await entries(on());
    let at = 0;
    let expire: () => void = () => undefined;
    const log = new MemoryLogger();
    const net = swapSafetyNet(log, {
      now: () => at,
      timers: {
        setTimeout: (callback) => {
          expire = callback;
          return callback;
        },
        clearTimeout: () => undefined,
      },
    });
    const store = taking(net.taken);
    const written: string[] = [];
    const job = net.guard(
      matchJob(
        {
          // The run has begun, and only now the write commits. The listener is down: nothing tells the net of it.
          dueAccounts: async (limit) => {
            await source.query(
              `UPDATE "spark_payment" SET "fee_sats" = "fee_sats" + 1, "updated_at" = now() WHERE "id" = 'ln-1'`,
            );
            written.push(...(await marks()));
            return store.dueAccounts(limit);
          },
          rematch: (id, match) => store.rematch(id, match),
        },
        new MemoryLogger(),
        jest.fn(),
      ),
    );
    const wait = () => {
      at += SWAP_WAKE_WAIT_MS;
      expire();
    };
    const missed = () => log.entries.map((entry) => [entry.message, entry.fields]);
    // The run after the start is the catch-up for what was sent while nothing listened.
    await job.run();
    expect(await marks()).toEqual([]);
    wait();
    expect(missed()).toEqual([]);
    // A run of the interval: the match takes the write, its notification never arrives, and it is logged.
    await job.run();
    expect(await marks()).toEqual([]);
    expect(missed()).toEqual([]);
    wait();
    expect(missed()).toEqual([[SWAP_WAKE_MISSED, { writes: 1 }]]);
    // The same with a notification that arrives a moment after the match.
    await job.run();
    net.notified(written[2]);
    wait();
    expect(missed()).toHaveLength(1);
    expect(new Set(written).size).toBe(3);
  });

  it('tells the open app once when the match of a payment of a swap changes both histories', async () => {
    const received: string[] = [];
    const listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ payload }) => received.push(payload as string));
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    const status = (value: string) =>
      source.query(`UPDATE "spark_payment" SET "status" = $1, "updated_at" = now() WHERE "id" = 'ln-1'`, [value]);
    try {
      await entries(on());
      const before = await kindsStored();
      await status('pending');
      await listen.query('SELECT pg_notify($1, $2)', [LIVE_EVENTS_CHANNEL, 'before']);
      await pollUntil(() => received.includes('before'));
      await matchJob(on(), new MemoryLogger(), jest.fn()).run();
      await listen.query('SELECT pg_notify($1, $2)', [LIVE_EVENTS_CHANNEL, 'after']);
      await pollUntil(() => received.includes('after'));
      expect(await kindsStored()).not.toEqual(before);
      expect(received.slice(received.indexOf('before'))).toEqual(['before', `${account}:history`, 'after']);
    } finally {
      await listen.end();
      await status('completed');
    }
  });

  it('reads no identity without the spark family, and none of an account without a Spark wallet', async () => {
    const seen: unknown[] = [];
    const match = async (store: HistoryStore) =>
      store.rematch(account, (_chain, _dfx, _fiat, _addresses, _spark, swap) => {
        seen.push(swap);
        return { entries: [], fingerprint: 'seen' };
      });
    await match(on());
    await match(off());
    await match(new HistoryStore(sync, { fiatBalances: false, swap: true }));
    await source.query(`DELETE FROM "spark_session"`);
    await match(on());
    expect(seen).toEqual([{ sparkIdentity: IDENTITY }, undefined, { sparkIdentity: null }, { sparkIdentity: null }]);
  });

  // The link job stores the history of one link after the other and starts the matching when its batch has ended. The
  // swap of DFX does not wait for that: the transaction that stores it wakes the matching.
  it('wakes the matching from the transaction in which the link job stores a swap of DFX, new or changed', async () => {
    const received: string[] = [];
    const listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ payload }) => received.push(payload as string));
    await listen.query(`LISTEN "${HISTORY_MATCH_CHANNEL}"`);
    /** What was sent since the last call: notifications arrive in the order of the commits. */
    const sent = async (marker: string) => {
      await listen.query('SELECT pg_notify($1, $2)', [HISTORY_MATCH_CHANNEL, marker]);
      await pollUntil(() => received.includes(marker));
      return received.splice(0).slice(0, -1);
    };
    const swap = (state: string) =>
      dfxRow({
        uid: 'S7',
        kind: 'swap',
        state,
        inputAsset: 'BTC',
        inputNetwork: 'Lightning',
        inputTxId: 'ef'.repeat(32),
        inputAddress: null,
        outputAsset: 'BTC',
        outputNetwork: 'Bitcoin',
      });
    const later = () => new Date(Date.now() + 60_000);
    try {
      const store = new DfxStore(sync);
      const [link] = await store.dueLinks(1);
      await entries(on());
      await sent('start');
      // New: one wake for the account, with the rows of the swaps that are gone from DFX's history.
      expect(await store.saveHistory(link, [swap('Created')], later())).toBe(true);
      // The notification names the mark the write left: the account and the transaction of the write.
      expect(await unmatched()).toBe(1);
      expect(await sent('new')).toEqual(await marks());
      await matchJob(on(), new MemoryLogger(), jest.fn()).run();
      expect(await unmatched()).toBe(0);
      // Stored again as it is: due as after every sync of the link, which the link job tells the matching itself.
      expect(await store.saveHistory(link, [swap('Created')], later())).toBe(true);
      expect(await sent('same')).toEqual([]);
      expect(await on().dueAccounts(10)).toEqual([account]);
      expect(await unmatched()).toBe(0);
      // Changed.
      expect(await store.saveHistory(link, [swap('Completed')], later())).toBe(true);
      expect(await unmatched()).toBe(1);
      expect(await sent('changed')).toEqual(await marks());
    } finally {
      await listen.end();
    }
  });
});
