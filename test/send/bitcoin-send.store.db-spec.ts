import { Logger } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import {
  MAX_ENDED_PREPARES_PER_TRANSACTION,
  MAX_LIVE_PREPARES,
  PREPARE_RETENTION_MS,
  PREPARE_SWEEP_BATCH,
  PREPARE_SWEEP_INTERVAL_MS,
  REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
  REQUESTED_ADDRESSES_WINDOW_DAYS,
  SPEND_LOCK_TIMEOUT_MS,
} from '../../src/bitcoin/bitcoin-limits';
import { walletError } from '../../src/common/wallet-error';
import { walletCodeAsync } from '../bitcoin-fixtures';
import {
  BITCOIN_SPEND_ADVISORY_LOCK,
  BitcoinSendStore,
  NewOutgoing,
  NewPrepared,
  OUTGOING_CHANNEL,
  SpendTransaction,
} from '../../src/bitcoin/bitcoin-send.store';
import {
  ADDRESS_REQUEST_CHANNEL,
  HISTORY_TOO_LONG,
  LOCK_ACCOUNT_REQUESTS,
} from '../../src/bitcoin/chain/address-request';
import { ChainStore } from '../../src/bitcoin/chain/chain.store';
import { UltraStore } from '../../src/bitcoin/ultra/ultra.store';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { BitcoinStore } from '../../src/sync/bitcoin/bitcoin-store';
import { SyncDatabase } from '../../src/sync/database';
import { DatabaseListener, pgListenClient } from '../../src/sync/database-listener';
import { SyncMetrics } from '../../src/sync/metrics';
import { pollUntil } from '../support/poll';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const REGTEST = 'BitcoinRegtest';
const ADDRESS = 'bcrt1qaddress0';
const CHANGE = 'bcrt1qaddress1';
const txid = (byte: string) => byte.repeat(64);

/** A connection URL of the test database as `role`. */
function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

const prepared = (change: Partial<NewPrepared> = {}): NewPrepared => ({
  walletAccountId: ACCOUNT,
  blockchain: REGTEST,
  txid: txid('9'),
  psbt: 'cHNidP8=',
  inputs: [{ txid: txid('a'), vout: 0, value: 1_000, address: ADDRESS }],
  outputs: [{ address: 'bcrt1qdestination', value: 500, kind: 'destination' }],
  amount: 500,
  fee: 100,
  feeRate: 2,
  ...change,
});

/** Runs `sql` as `role` in a transaction that is rolled back; answers the error message or 'ok'. */
async function asRole(source: DataSource, role: string, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query(`SET LOCAL ROLE "${role}"`);
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

describe('BitcoinSendStore (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: BitcoinSendStore;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    store = new BitcoinSendStore(api);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_transaction',
      'btc_watched_address',
      'btc_wallet_descriptor',
      'btc_chain_tip',
      'btc_fee_estimate',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)', [ACCOUNT, OTHER]);
  });

  /** The database clock: read before an action it bounds what the action stores, however long it takes (A38). */
  const databaseNow = async (): Promise<Date> => (await owner.query('SELECT clock_timestamp() AS "now"'))[0].now;

  /** A synced output of a watched address (written as the owner, the way the sync service would). */
  async function utxo(
    byte: string,
    vout: number,
    address = ADDRESS,
    spentBy: string | null = null,
    blockchain = REGTEST,
  ) {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status") VALUES ($1, $2, 'synced')
       ON CONFLICT DO NOTHING`,
      [blockchain, address],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
         "spent_by_txid", "synced_at")
       VALUES ($1, $2, $3, $4, 1000, '0014', $5, $6, now())`,
      [blockchain, txid(byte), vout, address, vout === 9 ? null : 100, spentBy],
    );
  }

  /** The live, unsubmitted prepared payments of the account, of every blockchain and kind. */
  const countLive = async (account: string): Promise<number> =>
    (
      await owner.query(
        `SELECT count(*)::int AS "n" FROM "bitcoin_prepared_payment"
         WHERE "wallet_account_id" = $1 AND "submitted_at" IS NULL AND "expires_at" > clock_timestamp()`,
        [account],
      )
    )[0].n;

  /** Why and whether a prepared payment ended. */
  const endOf = async (id: string) =>
    (
      await owner.query(
        `SELECT "end_reason" AS "reason", "expires_at" <= clock_timestamp() AS "ended"
         FROM "bitcoin_prepared_payment" WHERE "id" = $1`,
        [id],
      )
    )[0];

  /** A prepared payment that ended in the transaction that stored it. */
  const insertEnded = async (tx: SpendTransaction, change: Partial<NewPrepared> = {}) => {
    const row = await tx.insertPrepared(prepared(change));
    await tx.endPrepared(row.id, 'released');
    return row;
  };

  const outgoing = (change: Partial<NewOutgoing> = {}): NewOutgoing => ({
    blockchain: REGTEST,
    txid: txid('9'),
    prepareId: '',
    walletAccountId: ACCOUNT,
    rawHex: '0200',
    inputs: [{ txid: txid('a'), vout: 0, value: 1_000, address: ADDRESS }],
    amount: 500,
    fee: 100,
    destination: 'bcrt1qdestination',
    ...change,
  });

  it('reads the tip and the fee estimates with their age by the database clock', async () => {
    await expect(store.chainTip(REGTEST)).resolves.toBeUndefined();
    await expect(store.feeEstimates(REGTEST)).resolves.toBeUndefined();
    await owner.query(`INSERT INTO "btc_chain_tip" VALUES ($1, 105, 'h', 106, now() - interval '10 seconds')`, [
      REGTEST,
    ]);
    await owner.query(`INSERT INTO "btc_fee_estimate" VALUES ($1, '{"1": 3.5}', now() - interval '3 minutes')`, [
      REGTEST,
    ]);
    const tip = await store.chainTip(REGTEST);
    expect(tip).toMatchObject({ height: 105, nodeHeight: 106 });
    // Only the lower bound: the age grows while the test runs, so an upper one would judge a time (A38).
    expect(tip?.ageMs).toBeGreaterThanOrEqual(10_000);
    const fees = await store.feeEstimates(REGTEST);
    expect(fees?.estimates).toEqual({ '1': 3.5 });
    expect(fees?.ageMs).toBeGreaterThanOrEqual(180_000);
  });

  it('requests watched addresses and answers their sync status', async () => {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "last_requested_at")
      VALUES ($1, $2, 'synced', now() - interval '1 day')`,
      [REGTEST, ADDRESS],
    );
    const before = await databaseNow();
    // Both are new to the account (ADDRESS is watched, but the account never asked for it): a cap of 1 refuses them
    // and writes nothing, a cap of 2 lets them in, and both are answered pending the first time.
    expect(await store.watch(REGTEST, ACCOUNT, [ADDRESS, CHANGE], 1)).toBeUndefined();
    expect(await owner.query(`SELECT count(*)::int AS "n" FROM "btc_watched_address"`)).toEqual([{ n: 1 }]);
    expect(await owner.query(`SELECT count(*)::int AS "n" FROM "btc_address_request"`)).toEqual([{ n: 0 }]);
    const pending = new Map([
      [ADDRESS, 'pending'],
      [CHANGE, 'pending'],
    ]);
    expect(await store.watch(REGTEST, ACCOUNT, [CHANGE, ADDRESS], 2)).toEqual(pending);
    // Asked again before the sync service synced ADDRESS since the account's first request: the same answer.
    expect(await store.watch(REGTEST, ACCOUNT, [CHANGE, ADDRESS], 2)).toEqual(pending);
    // A pass of the sync service synced ADDRESS.
    await owner.query(`UPDATE "btc_watched_address" SET "synced_at" = now() WHERE "address" = $1`, [ADDRESS]);
    const statuses = await store.watch(REGTEST, ACCOUNT, [CHANGE, ADDRESS], 2);
    expect(statuses).toEqual(
      new Map([
        [ADDRESS, 'synced'],
        [CHANGE, 'pending'],
      ]),
    );
    const rows = await owner.query(
      `SELECT "address", "wallet_account_id", "last_requested_at" >= $1 AS "fresh"
       FROM "btc_watched_address" ORDER BY "address"`,
      [before],
    );
    expect(rows).toEqual([
      { address: ADDRESS, wallet_account_id: null, fresh: true },
      { address: CHANGE, wallet_account_id: ACCOUNT, fresh: true },
    ]);
    // Known addresses only: answered at any cap.
    expect(await store.watch(REGTEST, ACCOUNT, [ADDRESS, CHANGE], 0)).toEqual(statuses);
  });

  it('asks for addresses again without waiting for a lock that stays taken, and writes nothing then', async () => {
    const watched = () => owner.query(`SELECT "address", "status" FROM "btc_watched_address"`);
    const holder = owner.createQueryRunner();
    await holder.startTransaction();
    try {
      await holder.query(LOCK_ACCOUNT_REQUESTS, [REGTEST, ACCOUNT]);
      // Without its own wait the call would wait for the holder, which is released only below.
      expect(await store.watchAgain(REGTEST, ACCOUNT, [ADDRESS], 1, 100)).toBe('busy');
      expect(await watched()).toEqual([]);
      // The lock is that of the account: another account asks meanwhile.
      expect(await store.watchAgain(REGTEST, OTHER, [CHANGE], 1, 100)).toBe('asked');
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
    expect(await store.watchAgain(REGTEST, ACCOUNT, [ADDRESS], 0, 100)).toBe('refused');
    expect(await watched()).toEqual([{ address: CHANGE, status: 'pending' }]);
    expect(await store.watchAgain(REGTEST, ACCOUNT, [ADDRESS], 1, 100)).toBe('asked');
    expect(await watched()).toHaveLength(2);
  });

  it('leaves out outputs spent in the mempool, reserved by a live prepare, or by a queued or broadcast transaction', async () => {
    await utxo('a', 0); // reserved by the live prepare
    await utxo('a', 1); // input of an ended prepare: free again
    await utxo('b', 0, ADDRESS, txid('e')); // spent in the mempool
    await utxo('c', 0); // input of a queued transaction
    await utxo('c', 1); // input of a broadcast transaction
    await utxo('c', 2); // input of a rejected transaction: free again
    await utxo('d', 9, CHANGE); // unconfirmed, free
    await utxo('d', 0, CHANGE, null, 'BitcoinTestnet4'); // another blockchain
    await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      await tx.insertPrepared(prepared());
      await insertEnded(tx, { txid: txid('8'), inputs: [{ txid: txid('a'), vout: 1, value: 1, address: ADDRESS }] });
      const queued = await tx.insertPrepared(prepared({ txid: txid('7'), inputs: [] }));
      await tx.queue(
        outgoing({
          txid: txid('7'),
          prepareId: queued.id,
          inputs: [{ txid: txid('c'), vout: 0, value: 1, address: ADDRESS }],
        }),
      );
    });
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount", "fee",
         "destination", "status")
       VALUES ($1, $2, $3, '00', $4, 1, 1, 'x', 'broadcast'), ($1, $5, $3, '00', $6, 1, 1, 'x', 'rejected')`,
      [
        REGTEST,
        txid('6'),
        ACCOUNT,
        JSON.stringify([{ txid: txid('c'), vout: 1 }]),
        txid('5'),
        JSON.stringify([{ txid: txid('c'), vout: 2 }]),
      ],
    );
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at")
       VALUES ($1, $2, 'beefbeef', 10, 'confirmed', now()), ('BitcoinTestnet4', $3, 'dead', 10, 'confirmed', now())`,
      [REGTEST, txid('a'), txid('c')],
    );
    const spendable = await store.underSpendLock(REGTEST, null, (tx) =>
      tx.spendableOutputs(ACCOUNT, [ADDRESS, CHANGE], true, 10),
    );
    expect(spendable).toEqual([
      { txid: txid('a'), vout: 1, value: 1000, address: ADDRESS, blockHeight: 100, previousBytes: 4 },
      { txid: txid('c'), vout: 2, value: 1000, address: ADDRESS, blockHeight: 100, previousBytes: 0 },
      { txid: txid('d'), vout: 9, value: 1000, address: CHANGE, blockHeight: null, previousBytes: 0 },
    ]);
    const confirmed = await store.underSpendLock(REGTEST, null, (tx) =>
      tx.spendableOutputs(ACCOUNT, [ADDRESS, CHANGE], false, 10),
    );
    expect(confirmed.map((output) => output.txid)).toEqual([txid('a'), txid('c')]);
    // The live prepare of another account reserves nothing; a queued or broadcast transaction of any account does.
    const theirs = await store.underSpendLock(REGTEST, null, (tx) => tx.spendableOutputs(OTHER, [ADDRESS], true, 10));
    expect(theirs.map((output) => `${output.txid[0]}:${output.vout}`)).toEqual(['a:0', 'a:1', 'c:2']);
  });

  it('releases a cancelled prepare at once: its outputs are spendable again and it is no longer live', async () => {
    await utxo('a', 0);
    const live = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared()));
    const spendable = () =>
      store
        .underSpendLock(REGTEST, null, (tx) => tx.spendableOutputs(ACCOUNT, [ADDRESS], true, 10))
        .then((rows) => rows.length);
    expect(await spendable()).toBe(0);
    expect(await countLive(ACCOUNT)).toBe(1);

    // Another account, or another blockchain, cannot release it.
    expect(await store.underSpendLock(REGTEST, OTHER, (tx) => tx.releasePrepared(live.id, OTHER))).toBe('missing');
    expect(await store.underSpendLock('BitcoinTestnet4', ACCOUNT, (tx) => tx.releasePrepared(live.id, ACCOUNT))).toBe(
      'missing',
    );
    expect(await spendable()).toBe(0);

    expect(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.releasePrepared(live.id, ACCOUNT))).toBe('released');
    expect(await spendable()).toBe(1);
    expect(await countLive(ACCOUNT)).toBe(0);
    expect((await store.findPrepared(live.id, ACCOUNT, REGTEST))?.live).toBe(false);
    expect(await endOf(live.id)).toEqual({ reason: 'released', ended: true });
    // Again: the same answer, and the end does not move.
    const [{ expires_at: released }] = await owner.query(
      `SELECT "expires_at" FROM "bitcoin_prepared_payment" WHERE "id" = $1`,
      [live.id],
    );
    expect(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.releasePrepared(live.id, ACCOUNT))).toBe('released');
    expect(await owner.query(`SELECT "expires_at" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [live.id])).toEqual(
      [{ expires_at: released }],
    );

    // A submitted one is never released.
    const sent = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      const row = await tx.insertPrepared(prepared({ txid: txid('7') }));
      await tx.queue(outgoing({ txid: txid('7'), prepareId: row.id }));
      return row;
    });
    expect(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.releasePrepared(sent.id, ACCOUNT))).toBe(
      'submitted',
    );
    expect((await store.findPrepared(sent.id, ACCOUNT, REGTEST))?.live).toBe(true);
  });

  it('releases the earlier unsubmitted single-key prepares of the account that spend from the new addresses', async () => {
    await utxo('a', 0);
    await utxo('a', 1, CHANGE);
    const input = (vout: number, address = ADDRESS) => [{ txid: txid('a'), vout, value: 1_000, address }];
    const rows = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      const replaced = await tx.insertPrepared(prepared());
      const otherAddress = await tx.insertPrepared(prepared({ txid: txid('8'), inputs: input(1, CHANGE) }));
      const ultra = await tx.insertMultisigPrepared(
        prepared({ txid: txid('7'), inputs: input(3) }),
        '00000000-0000-4000-8000-0000000000d1',
      );
      const sent = await tx.insertPrepared(prepared({ txid: txid('6') }));
      await tx.queue(outgoing({ txid: txid('6'), prepareId: sent.id, inputs: input(2) }));
      const ended = await insertEnded(tx, { txid: txid('5') });
      return { replaced, otherAddress, ultra, sent, ended };
    });
    const theirs = await store.underSpendLock(REGTEST, OTHER, (tx) =>
      tx.insertPrepared(prepared({ walletAccountId: OTHER, txid: txid('4'), inputs: input(4) })),
    );
    const otherChain = await store.underSpendLock('BitcoinTestnet4', ACCOUNT, (tx) =>
      tx.insertPrepared(prepared({ blockchain: 'BitcoinTestnet4', txid: txid('3') })),
    );
    const expiry = async (id: string) =>
      (await owner.query(`SELECT "expires_at" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [id]))[0].expires_at;
    const before = new Map(
      await Promise.all(
        [...Object.values(rows), theirs, otherChain].map(async (row) => [row.id, await expiry(row.id)] as const),
      ),
    );

    expect(await countLive(ACCOUNT)).toBe(4);

    // A refused prepare rolls its release back.
    const failure = new Error('refused');
    await expect(
      store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
        expect(await tx.releaseReplacedPrepares(ACCOUNT, [ADDRESS])).toBe(1);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await expiry(rows.replaced.id)).toEqual(before.get(rows.replaced.id));

    // In the transaction of the new prepare its coin is spendable at once, and only that prepare ended.
    const spendable = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      expect(await tx.releaseReplacedPrepares(ACCOUNT, [ADDRESS, ADDRESS, 'bcrt1qunknown'])).toBe(1);
      return tx.spendableOutputs(ACCOUNT, [ADDRESS], true, 10);
    });
    expect(spendable.map((row) => [row.txid, row.vout])).toEqual([[txid('a'), 0]]);
    expect(await endOf(rows.replaced.id)).toEqual({ reason: 'superseded', ended: true });
    expect((await store.findPrepared(rows.replaced.id, ACCOUNT, REGTEST))?.live).toBe(false);
    for (const row of [rows.otherAddress, rows.ultra, rows.sent, rows.ended, theirs, otherChain]) {
      expect(await expiry(row.id)).toEqual(before.get(row.id));
    }
    expect(await countLive(ACCOUNT)).toBe(3);
    // Nothing left to release: again it answers 0.
    expect(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.releaseReplacedPrepares(ACCOUNT, [ADDRESS]))).toBe(
      0,
    );
  });

  const WALLET = '00000000-0000-4000-8000-0000000000e1';
  const releases: [string, Partial<NewPrepared>, (tx: SpendTransaction) => Promise<unknown>][] = [
    ['of the addresses', {}, (tx) => tx.releaseReplacedPrepares(ACCOUNT, [ADDRESS])],
    ['of the wallet', {}, (tx) => tx.releaseWalletPrepares(ACCOUNT, WALLET)],
    [
      'that replace a payment',
      { replacesTxid: txid('b'), replacementKind: 'speedUp' },
      (tx) => tx.endPreparedReplacements(txid('b'), ACCOUNT),
    ],
    ['of a parent', { parentTxid: txid('b') }, (tx) => tx.endPreparedChildren(txid('b'), ACCOUNT)],
  ];

  it.each(releases)('locks the prepares %s by id, as a release of a key does', async (_name, of, release) => {
    const [low, high] = ['00000000-0000-4000-8000-000000000001', 'ffffffff-ffff-4fff-bfff-ffffffffffff'];
    // The one with the higher id lies first in the table and in the indexes.
    for (const id of [high, low]) {
      const row = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared(of)));
      await owner.query(`UPDATE "bitcoin_prepared_payment" SET "id" = $1, "encrypted_secret_id" = $2 WHERE "id" = $3`, [
        id,
        WALLET,
        row.id,
      ]);
    }
    const other = owner.createQueryRunner();
    await other.startTransaction();
    let releasing: Promise<unknown> = Promise.resolve();
    try {
      const lock = (id: string) =>
        other.query(`SELECT 1 FROM "bitcoin_prepared_payment" WHERE "id" = $1 FOR UPDATE NOWAIT`, [id]);
      await lock(low);
      releasing = store.underSpendLock(REGTEST, ACCOUNT, release);
      releasing.catch(() => undefined);
      await pollUntil(async () => {
        const [{ n }] = await owner.query(
          `SELECT count(*)::int AS "n" FROM pg_stat_activity
           WHERE "datname" = current_database() AND cardinality(pg_blocking_pids("pid")) > 0`,
        );
        return n > 0;
      });
      // It waits for the lower id and holds no higher one, so the other transaction goes on.
      await lock(high);
    } finally {
      await other.rollbackTransaction();
      await other.release();
      await releasing;
    }
    expect(await countLive(ACCOUNT)).toBe(0);
  });

  it('reads the spendable outputs largest value first, at most the limit', async () => {
    await utxo('a', 0);
    await utxo('b', 0);
    await utxo('c', 0);
    await owner.query(`UPDATE "btc_utxo" SET "value" = 5000 WHERE "txid" = $1`, [txid('b')]);
    await owner.query(`UPDATE "btc_utxo" SET "value" = 3000 WHERE "txid" = $1`, [txid('c')]);
    const read = (limit: number) =>
      store.underSpendLock(REGTEST, null, async (tx) =>
        (await tx.spendableOutputs(ACCOUNT, [ADDRESS], false, limit)).map((output) => [output.txid[0], output.value]),
      );
    expect(await read(10)).toEqual([
      ['b', 5000],
      ['c', 3000],
      ['a', 1000],
    ]);
    expect(await read(2)).toEqual([
      ['b', 5000],
      ['c', 3000],
    ]);
  });

  it('answers 503 SpendLockBusy when the spend lock stays taken, and passes other errors on', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered = false;
    const holder = store.underSpendLock(REGTEST, null, async () => {
      entered = true;
      await held;
    });
    const waiting = new BitcoinSendStore(api);
    try {
      await pollUntil(() => entered);
      waiting.lockTimeoutMs = 100;
      const work = jest.fn();
      // Without the lock timeout the call would wait for the holder, which is released only below.
      expect(await walletCodeAsync(() => waiting.underSpendLock(REGTEST, ACCOUNT, work))).toEqual({
        status: 503,
        code: 'SpendLockBusy',
      });
      // With the wait of the caller, and with one longer than that of the store.
      expect(await walletCodeAsync(() => store.underSpendLock(REGTEST, ACCOUNT, work, 100))).toEqual({
        status: 503,
        code: 'SpendLockBusy',
      });
      expect(await walletCodeAsync(() => waiting.underSpendLock(REGTEST, ACCOUNT, work, 60_000))).toEqual({
        status: 503,
        code: 'SpendLockBusy',
      });
      // Every route that takes the lock names the wait, in the body and as `Retry-After`.
      await expect(waiting.underSpendLock(REGTEST, null, work)).rejects.toMatchObject({
        response: { code: 'SpendLockBusy', retryAfter: 5 },
      });
      expect(work).not.toHaveBeenCalled();
    } finally {
      // Also when a wait ended with the test: the holder's transaction ends and frees the lock.
      release();
      await holder;
    }
    // The wait Postgres holds for the locks of the transaction: that of the caller when it is the shorter one.
    expect(store.lockTimeoutMs).toBe(SPEND_LOCK_TIMEOUT_MS);
    const waitOf = (waitMs?: number) =>
      store.underSpendLock(
        REGTEST,
        ACCOUNT,
        async (tx) => {
          const { runner } = tx as unknown as { runner: { query: (sql: string) => Promise<{ wait: string }[]> } };
          return (await runner.query(`SELECT current_setting('lock_timeout') AS "wait"`))[0].wait;
        },
        waitMs,
      );
    expect([await waitOf(), await waitOf(100), await waitOf(60_000)]).toEqual(['5s', '100ms', '5s']);
    // Free again: the same store takes the lock. Errors of the work are passed on unchanged.
    await expect(waiting.underSpendLock(REGTEST, null, async () => 'ok')).resolves.toBe('ok');
    const failure = new QueryFailedError('SELECT', [], Object.assign(new Error('syntax'), { code: '42601' }));
    await expect(waiting.underSpendLock(REGTEST, null, () => Promise.reject(failure))).rejects.toBe(failure);
    const plain = new Error('boom');
    await expect(waiting.underSpendLock(REGTEST, null, () => Promise.reject(plain))).rejects.toBe(plain);
  });

  it('reads stored previous transactions', async () => {
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at")
       VALUES ($1, $2, 'beef', 10, 'confirmed', now()), ('BitcoinTestnet4', $3, 'dead', 10, 'confirmed', now())`,
      [REGTEST, txid('a'), txid('b')],
    );
    const found = await store.underSpendLock(REGTEST, null, (tx) => tx.previousTransactions([txid('a'), txid('b')]));
    expect(found).toEqual(new Map([[txid('a'), 'beef']]));
  });

  describe('the unconfirmed ancestors of a payment (mempoolAncestors)', () => {
    /** A legacy transaction spending output 0 of each of `inputs` (txids) and paying 1,000 sats to one P2WPKH. */
    const rawTx = (...inputs: string[]) =>
      [
        '02000000',
        inputs.length.toString(16).padStart(2, '0'),
        ...inputs.map((input) => `${Buffer.from(input, 'hex').reverse().toString('hex')}00000000` + '00ffffffff'),
        '01',
        'e803000000000000',
        `160014${'00'.repeat(20)}`,
        '00000000',
      ].join('');
    /** A stored transaction `byte` spending `inputs` (bytes); unconfirmed unless `height` is given. */
    const stored = (
      byte: string,
      inputs: string[],
      columns: { fee?: number | null; vsize?: number; height?: number; unconfirmedParents?: boolean | null } = {},
    ) =>
      owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "vsize", "status", "synced_at", "block_height",
           "fee", "unconfirmed_parents")
         VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`,
        [
          REGTEST,
          txid(byte),
          rawTx(...inputs.map(txid)),
          columns.vsize ?? 100,
          columns.height === undefined ? 'mempool' : 'confirmed',
          columns.height ?? null,
          columns.fee === undefined ? 100 : columns.fee,
          columns.unconfirmedParents ?? null,
        ],
      );
    const ancestors = (txids: string[], limit = 25) =>
      store.underSpendLock(REGTEST, null, (tx) => tx.mempoolAncestors(txids.map(txid), limit));

    it('reads a chain of unconfirmed transactions with their fees, and ends the walk at a confirmed input', async () => {
      // c (confirmed) <- b (unconfirmed, fee only in the outbox) <- a (unconfirmed, fee stored by the sync service).
      await stored('c', ['f'], { height: 90 });
      await stored('b', ['c'], { fee: null, vsize: 120 });
      await stored('a', ['b'], { fee: 300, vsize: 150 });
      await owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "status")
         VALUES ($1, $2, $3, '00', '[]', 1, 77, 'x', 'broadcast')`,
        [REGTEST, txid('b'), ACCOUNT],
      );
      const found = await ancestors(['a', 'a']);
      expect([...found.keys()].sort()).toEqual([txid('a'), txid('b')]);
      expect(found.get(txid('a'))).toEqual({
        txid: txid('a'),
        fee: 300,
        vsize: 150,
        parents: [txid('b')],
        unknownParents: false,
      });
      // The confirmed input ends the walk: no parent, and not unknown.
      expect(found.get(txid('b'))).toEqual({
        txid: txid('b'),
        fee: 77,
        vsize: 120,
        parents: [],
        unknownParents: false,
      });
      // A confirmed transaction has no unconfirmed ancestors.
      expect((await ancestors(['c'])).size).toBe(0);
    });

    it('marks a transaction whose input is not stored unknownParents unless Electrum named it without unconfirmed parents', async () => {
      await stored('d', ['1'], { unconfirmedParents: true });
      await stored('e', ['2'], { unconfirmedParents: null, fee: null });
      await stored('f', ['3'], { unconfirmedParents: false });
      const found = await ancestors(['d', 'e', 'f']);
      expect(found.get(txid('d'))).toMatchObject({ parents: [], unknownParents: true });
      // Neither the sync service nor the outbox knows the fee of e.
      expect(found.get(txid('e'))).toMatchObject({ fee: null, parents: [], unknownParents: true });
      expect(found.get(txid('f'))).toMatchObject({ parents: [], unknownParents: false });
    });

    it('stops the walk once more than limit unconfirmed transactions are found', async () => {
      // 4 <- 5 <- 6 <- 7, all unconfirmed: with limit 1 the walk ends after the second level.
      await stored('4', ['0'], { unconfirmedParents: false });
      await stored('5', ['4']);
      await stored('6', ['5']);
      await stored('7', ['6']);
      const found = await ancestors(['7'], 1);
      expect([...found.keys()].sort()).toEqual([txid('6'), txid('7')]);
      // 6's parent 5 was never read: it is no parent here and not unknown either.
      expect(found.get(txid('6'))).toMatchObject({ parents: [], unknownParents: false });
      expect((await ancestors(['7'])).size).toBe(4);
    });
  });

  it('stores prepared payments without a time limit, and deletes those that ended before the retention', async () => {
    const record = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      const inserted = await tx.insertPrepared(prepared());
      await insertEnded(tx, { txid: txid('8') });
      await tx.insertPrepared(prepared({ txid: txid('7'), walletAccountId: OTHER }));
      return inserted;
    });
    expect(
      await owner.query(`SELECT "expires_at", "end_reason" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [
        record.id,
      ]),
    ).toEqual([{ expires_at: new Date('9999-12-31T23:59:59.999Z'), end_reason: null }]);
    await expect(countLive(ACCOUNT)).resolves.toBe(1);
    const found = await store.findPrepared(record.id, ACCOUNT, REGTEST);
    expect(found).toMatchObject({
      id: record.id,
      walletAccountId: ACCOUNT,
      blockchain: REGTEST,
      txid: txid('9'),
      amount: '500',
      fee: '100',
      submittedAt: null,
      live: true,
      endReason: null,
      multisig: false,
      inputs: prepared().inputs,
      outputs: prepared().outputs,
    });
    await expect(store.findPrepared(record.id, OTHER, REGTEST)).resolves.toBeUndefined();
    await expect(store.findPrepared(record.id, ACCOUNT, 'BitcoinTestnet4')).resolves.toBeUndefined();

    await owner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - make_interval(secs => $1::double precision / 1000 + 1)
       WHERE "txid" = $2`,
      [PREPARE_RETENTION_MS, txid('8')],
    );
    // A live one stays, however long ago it was prepared.
    await owner.query(`UPDATE "bitcoin_prepared_payment" SET "created_at" = now() - interval '400 days'`);
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.sweepEnded());
    expect(
      (await owner.query('SELECT "txid" FROM "bitcoin_prepared_payment" ORDER BY "txid"')).map(
        (r: { txid: string }) => r.txid,
      ),
    ).toEqual([txid('7'), txid('9')]);
    await owner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - make_interval(secs => $1::double precision / 1000 + 1)`,
      [PREPARE_RETENTION_MS],
    );
    await store.sweepEnded();
    expect(await owner.query('SELECT * FROM "bitcoin_prepared_payment"')).toEqual([]);
  });

  it('keeps a submitted prepare past retention, so its outbox row keeps its prepare id', async () => {
    const [submitted, abandoned] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await tx.insertPrepared(prepared()),
      await tx.insertPrepared(prepared({ txid: txid('8') })),
    ]);
    await store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: submitted.id })));
    await owner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - make_interval(secs => $1::double precision / 1000 + 1)`,
      [PREPARE_RETENTION_MS],
    );
    await store.sweepEnded();
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.sweepEnded());
    expect((await owner.query('SELECT "id" FROM "bitcoin_prepared_payment"')).map((r: { id: string }) => r.id)).toEqual(
      [submitted.id],
    );
    expect(abandoned.id).not.toBe(submitted.id);
    await expect(store.outgoingOfPrepare(REGTEST, submitted.id, ACCOUNT)).resolves.toMatchObject({
      prepareId: submitted.id,
    });
    await expect(store.findPrepared(submitted.id, ACCOUNT, REGTEST)).resolves.toMatchObject({ live: false });
    // The kept submitted rows stay out of the index the sweep and the reads of live prepares use.
    const [index] = await owner.query(
      `SELECT "indexdef" FROM pg_indexes WHERE "indexname" = 'IDX_bitcoin_prepared_payment_unsubmitted_expires'`,
    );
    expect(index.indexdef).toMatch(/\(expires_at\) WHERE \(submitted_at IS NULL\)$/);
  });

  it('keeps an ended prepare whose transaction is out, and marks it submitted once that is in a block', async () => {
    const digits = ['1', '2', '3', '4', '5', '6', '7'];
    await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      for (const digit of digits) {
        await tx.insertPrepared(prepared({ txid: txid(digit) }));
      }
    });
    await owner.query(
      `UPDATE "bitcoin_prepared_payment" SET "end_reason" = 'released',
         "expires_at" = now() - make_interval(secs => $1::double precision / 1000 + 1)`,
      [PREPARE_RETENTION_MS],
    );
    // 1 to 3 are known to the chain sync, 4, 5 and 7 were sent through another prepared payment, 6 was never sent. A
    // speed-up or cancellation of 7 is in a block.
    for (const [digit, status] of [
      ['1', 'mempool'],
      ['2', 'confirmed'],
      ['3', 'dropped'],
    ]) {
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
         VALUES ($1, $2, '00', 1, 100, $3, now())`,
        [REGTEST, txid(digit), status],
      );
    }
    for (const [digit, status] of [
      ['4', 'broadcast'],
      ['5', 'rejected'],
      ['7', 'replaced'],
    ]) {
      await owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "status") VALUES ($1, $2, $3, '00', '[]', 1, 1, 'x', $4)`,
        [REGTEST, txid(digit), OTHER, status],
      );
    }
    const kept = async () =>
      (
        await owner.query(
          `SELECT "txid", "submitted_at" IS NOT NULL AS "sent" FROM "bitcoin_prepared_payment" ORDER BY "txid"`,
        )
      ).map((row: { txid: string; sent: boolean }) => [row.txid[0], row.sent]);
    await store.sweepEnded();
    expect(await kept()).toEqual([
      ['1', false],
      ['2', true],
      ['4', false],
      ['7', true],
    ]);
    // What dropped out of the mempool is deleted, what got into a block stays, also after the chain forgets it. A sweep
    // that follows at once does not read what this one kept; a day later it does.
    await owner.query(`UPDATE "btc_transaction" SET "status" = 'dropped'`);
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'confirmed' WHERE "txid" = $1`, [txid('4')]);
    expect(await store.underSpendLock(REGTEST, null, (tx) => tx.sweepEnded())).toBe(0);
    await owner.query(
      `UPDATE "bitcoin_prepared_payment" SET "expires_at" = "expires_at" - make_interval(secs => $1::double precision / 1000)
       WHERE "submitted_at" IS NULL`,
      [PREPARE_RETENTION_MS],
    );
    expect(await store.underSpendLock(REGTEST, null, (tx) => tx.sweepEnded())).toBe(2);
    expect(await kept()).toEqual([
      ['2', true],
      ['4', true],
      ['7', true],
    ]);
  });

  /** Moves the end of these prepared payments to before the retention. */
  const pastRetention = (ids: string[]) =>
    owner.query(
      `UPDATE "bitcoin_prepared_payment"
       SET "expires_at" = now() - make_interval(secs => $1::double precision / 1000 + 1) WHERE "id" = ANY($2)`,
      [PREPARE_RETENTION_MS, ids],
    );

  /** The ids of the prepared payments that remain. */
  const remaining = async (): Promise<string[]> =>
    (await owner.query('SELECT "id" FROM "bitcoin_prepared_payment"')).map((row: { id: string }) => row.id).sort();

  /** Gives a prepared payment an id without kin, as those stored before the ids had one. */
  const withoutKin = async (record: { id: string }) => {
    const [[row]] = await owner.query(
      `UPDATE "bitcoin_prepared_payment" SET "id" = gen_random_uuid() WHERE "id" = $1 RETURNING "id"`,
      [record.id],
    );
    return row as { id: string };
  };

  it('stores a few ended prepares of one transaction, and answers a deleted one from any row that is left', async () => {
    const ids: string[] = [];
    // One transaction each, as the requests of a client that prepares the same payment again and again.
    for (let count = 0; count < 12; count++) {
      const row = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
        await tx.releaseReplacedPrepares(ACCOUNT, [ADDRESS]);
        return tx.insertPrepared(prepared());
      });
      ids.push(row.id);
    }
    const theirs = await store.underSpendLock(REGTEST, OTHER, (tx) =>
      tx.insertPrepared(prepared({ walletAccountId: OTHER })),
    );
    const otherTransaction = await store.underSpendLock(REGTEST, ACCOUNT, (tx) =>
      tx.insertPrepared(prepared({ txid: txid('8') })),
    );
    // Its own kin: the first 80 bits. Another account's payment of the transaction, and another transaction, have others.
    expect(new Set(ids.map((id) => id.slice(0, 24))).size).toBe(1);
    expect(new Set([ids[0], theirs.id, otherTransaction.id].map((id) => id.slice(0, 24))).size).toBe(3);
    expect(new Set(ids).size).toBe(12);
    expect(await remaining()).toEqual(
      [...ids.slice(-1 - MAX_ENDED_PREPARES_PER_TRANSACTION), theirs.id, otherTransaction.id].sort(),
    );

    const [deleted] = ids;
    const forgotten = {
      id: deleted,
      txid: txid('9'),
      live: false,
      submittedAt: null,
      endReason: null,
      forgotten: true,
    };
    const read = () => store.underReadSnapshot(REGTEST, (tx) => tx.readPrepared(deleted, ACCOUNT));
    expect(await read()).toMatchObject(forgotten);
    expect(await store.findPrepared(deleted, ACCOUNT, REGTEST)).toMatchObject(forgotten);
    expect(await store.findPrepared(deleted, ACCOUNT, REGTEST, OTHER)).toMatchObject(forgotten);
    await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      expect(await tx.lockPrepared(deleted, ACCOUNT)).toMatchObject(forgotten);
      expect(await tx.releasePrepared(deleted, ACCOUNT)).toBe('released');
    });
    // Only to its account and on its blockchain, and never for an id that is stored.
    expect(await store.findPrepared(deleted, OTHER, REGTEST)).toBeUndefined();
    expect(await store.findPrepared(deleted, ACCOUNT, 'BitcoinTestnet4')).toBeUndefined();
    expect(await store.findPrepared(ids[11], ACCOUNT, REGTEST, OTHER)).toBeUndefined();

    // The last one is submitted: it answers for every deleted one, also when nothing else is left.
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.queue(outgoing({ prepareId: ids[11] })));
    await pastRetention(ids);
    await store.sweepEnded();
    expect(await remaining()).toEqual([ids[11], theirs.id, otherTransaction.id].sort());
    expect(await read()).toMatchObject(forgotten);
    expect(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.releasePrepared(deleted, ACCOUNT))).toBe(
      'submitted',
    );
  });

  it('stores a few ended prepares of a DFX Ultra transaction too', async () => {
    const ids: string[] = [];
    const descriptor = '00000000-0000-4000-8000-0000000000d1';
    for (let count = 0; count < 8; count++) {
      const row = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
        await tx.endMultisigPrepares(ACCOUNT, descriptor);
        return tx.insertMultisigPrepared(prepared(), descriptor);
      });
      ids.push(row.id);
    }
    expect(await remaining()).toEqual(ids.slice(-1 - MAX_ENDED_PREPARES_PER_TRANSACTION).sort());
    expect(await new UltraStore(api).findPrepared(ids[0], ACCOUNT, REGTEST)).toMatchObject({
      id: ids[0],
      psbt: 'cHNidP8=',
      multisigDescriptorId: descriptor,
      live: false,
      submittedAt: null,
    });
    // The Bitcoin routes do not know it, as every Ultra payment.
    expect(await store.findPrepared(ids[0], ACCOUNT, REGTEST)).toBeUndefined();
  });

  it('sweeps every payment past its day in batches, those it keeps once a day', async () => {
    const count = 2 * PREPARE_SWEEP_BATCH + 7;
    // Ended ones without kin of a transaction that a live one of the account can still pay, and of one in the mempool.
    await owner.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at")
       SELECT $1, $2, CASE WHEN i % 3 = 0 THEN $3 WHEN i % 3 = 1 THEN $4 ELSE $5 END, 'cHNidP8=', '[]', '[]', 1, 1, 1,
         now() - interval '2 days' FROM generate_series(1, $6::int) i`,
      [ACCOUNT, REGTEST, txid('9'), txid('8'), txid('7'), count],
    );
    const live = await withoutKin(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared())));
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
       VALUES ($1, $2, '00', 1, 100, 'mempool', now())`,
      [REGTEST, txid('8')],
    );
    const sweep = () => store.underSpendLock(REGTEST, null, (tx) => tx.sweepEnded());
    expect([await sweep(), await sweep(), await sweep(), await sweep()]).toEqual([
      PREPARE_SWEEP_BATCH,
      PREPARE_SWEEP_BATCH,
      7,
      0,
    ]);
    const kept = await owner.query(
      `SELECT left("txid", 1) AS "tx", count(*)::int AS "n", bool_and("expires_at" <= now()) AS "ended"
       FROM "bitcoin_prepared_payment" WHERE "id" <> $1 GROUP BY 1 ORDER BY 1`,
      [live.id],
    );
    expect(kept).toEqual([
      { tx: '8', n: Math.ceil(count / 3), ended: true },
      { tx: '9', n: Math.floor(count / 3), ended: true },
    ]);
  });

  it('keeps an ended prepare without kin while another one of the account can pay its transaction, or did', async () => {
    const [first, second, theirs] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await insertEnded(tx),
      await tx.insertPrepared(prepared()),
      await insertEnded(tx, { walletAccountId: OTHER }),
    ]);
    Object.assign(first, await withoutKin(first));
    await pastRetention([first.id, theirs.id]);
    await store.sweepEnded();
    // The live one of another account keeps nothing: only the account that asks can pay by it.
    expect(await remaining()).toEqual([first.id, second.id].sort());
    // Submitted, and refused at once: the first one stays unsubmitted, and stays.
    await store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: second.id })));
    for (const status of ['rejected', 'failed', 'queued', 'broadcast']) {
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = $1`, [status]);
      await pastRetention([first.id]);
      await store.sweepEnded();
      expect(await remaining()).toEqual([first.id, second.id].sort());
      await expect(store.findPrepared(first.id, ACCOUNT, REGTEST)).resolves.toMatchObject({ submittedAt: null });
    }
    // Refused after the node had taken it: final, so it is marked, and the outbox row is not needed for it any more.
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected', "broadcast_at" = now()`);
    await pastRetention([first.id]);
    await store.sweepEnded();
    const { submittedAt } = await store.findPrepared(first.id, ACCOUNT, REGTEST);
    expect(submittedAt).toBeInstanceOf(Date);
  });

  it('deletes the prepares of one transaction once all of them ended before the retention', async () => {
    const [first, second] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await insertEnded(tx),
      await insertEnded(tx),
    ]);
    await pastRetention([first.id]);
    await store.sweepEnded();
    expect(await remaining()).toEqual([second.id]);
    await pastRetention([second.id]);
    await store.sweepEnded();
    expect(await remaining()).toEqual([]);
  });

  it('decides what it sweeps under the spend lock: a submit that commits at this moment is seen', async () => {
    const [first, second] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await insertEnded(tx),
      await tx.insertPrepared(prepared()),
    ]);
    const other = await store.underSpendLock('BitcoinTestnet4', ACCOUNT, (tx) =>
      insertEnded(tx, { blockchain: 'BitcoinTestnet4' }),
    );
    Object.assign(first, await withoutKin(first));
    // The second one ended too, so only its submission keeps the first one.
    await pastRetention([first.id, second.id, other.id]);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let queued = false;
    const submit = store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      await tx.queue(outgoing({ prepareId: second.id }));
      queued = true;
      await held;
    });
    const started: Promise<unknown>[] = [submit];
    try {
      await pollUntil(() => queued);
      // A batch sweeps its own blockchain only.
      await store.underSpendLock('BitcoinTestnet4', OTHER, (tx) => tx.sweepEnded());
      expect(await remaining()).toEqual([first.id, second.id].sort());
      const sweep = store.sweepEnded();
      started.push(sweep);
      await pollUntil(
        async () =>
          (
            await owner.query(
              `SELECT count(*)::int AS "n" FROM pg_locks
               WHERE "locktype" = 'advisory' AND NOT "granted" AND "classid" = $1::bigint::oid`,
              [BITCOIN_SPEND_ADVISORY_LOCK],
            )
          )[0].n > 0,
      );
      release();
      await Promise.all([submit, sweep]);
    } finally {
      release();
      await Promise.allSettled(started);
    }
    expect(await remaining()).toEqual([first.id, second.id].sort());
    expect(await store.underReadSnapshot(REGTEST, (tx) => tx.outState(txid('9')))).toBe('queued');
  });

  it('never releases a prepare whose transaction is out through another one', async () => {
    const [first, second] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await insertEnded(tx),
      await tx.insertPrepared(prepared()),
    ]);
    const release = (id: string) => store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.releasePrepared(id, ACCOUNT));
    expect(await release(first.id)).toBe('released');
    await store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: second.id })));
    expect(await release(first.id)).toBe('submitted');
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected'`);
    expect(await release(first.id)).toBe('released');
    expect(await release(second.id)).toBe('submitted');
  });

  it('ends an unsubmitted live prepare once, and never a submitted or ended one', async () => {
    const [live, submitted, ended] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await tx.insertPrepared(prepared()),
      await tx.insertPrepared(prepared({ txid: txid('8') })),
      await insertEnded(tx, { txid: txid('7') }),
    ]);
    await store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: submitted.id, txid: txid('8') })));
    const answers = await store.underSpendLock(REGTEST, null, async (tx) => [
      await tx.endPrepared(live.id, 'feeTooLow'),
      await tx.endPrepared(live.id, 'released'),
      await tx.endPrepared(submitted.id, 'inputsSpent'),
      await tx.endPrepared(ended.id, 'inputsSpent'),
    ]);
    expect(answers).toEqual([true, false, false, false]);
    await expect(store.findPrepared(live.id, ACCOUNT, REGTEST)).resolves.toMatchObject({
      live: false,
      endReason: 'feeTooLow',
    });
    await expect(store.findPrepared(submitted.id, ACCOUNT, REGTEST)).resolves.toMatchObject({ live: true });
    await expect(countLive(ACCOUNT)).resolves.toBe(0);
  });

  it('shows an ended prepare as not live to a transaction that began before it was ended', async () => {
    const live = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared()));
    // A submit's transaction begins first, then another request ends the prepare and commits.
    const early = api.createQueryRunner();
    await early.startTransaction();
    try {
      await early.query('SELECT now()');
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(store.underSpendLock(REGTEST, null, (tx) => tx.endPrepared(live.id, 'released'))).resolves.toBe(
        true,
      );
      // The early transaction reads the row only now: by the clock of its statement the prepare is over.
      const seen = await new SpendTransaction(early.manager, REGTEST).lockPrepared(live.id, ACCOUNT);
      expect(seen).toMatchObject({ id: live.id, live: false, submittedAt: null });
    } finally {
      await early.rollbackTransaction();
      await early.release();
    }
  });

  it('reads the unresolved payment: the oldest queued row of the account and blockchain', async () => {
    await expect(store.unresolvedOfAccount(ACCOUNT, REGTEST)).resolves.toBeUndefined();
    const [first, second, other] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await tx.insertPrepared(prepared()),
      await tx.insertPrepared(prepared({ txid: txid('8') })),
      await tx.insertPrepared(prepared({ txid: txid('7'), walletAccountId: OTHER })),
    ]);
    await store.underSpendLock(REGTEST, null, async (tx) => {
      await tx.queue(outgoing({ prepareId: first.id }));
      await tx.queue(outgoing({ prepareId: second.id, txid: txid('8') }));
      await tx.queue(outgoing({ prepareId: other.id, txid: txid('7'), walletAccountId: OTHER }));
    });
    await owner.query(
      `UPDATE "btc_outgoing_transaction" SET "created_at" = now() - interval '1 minute' WHERE "prepare_id" = $1`,
      [first.id],
    );
    await expect(store.unresolvedOfAccount(ACCOUNT, REGTEST)).resolves.toMatchObject({ prepareId: first.id });
    await expect(store.unresolvedOfAccount(ACCOUNT, 'BitcoinTestnet4')).resolves.toBeUndefined();
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast' WHERE "prepare_id" = $1`, [
      first.id,
    ]);
    await expect(store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.unresolved(ACCOUNT))).resolves.toMatchObject({
      prepareId: second.id,
      status: 'queued',
    });
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected' WHERE "prepare_id" = $1`, [
      second.id,
    ]);
    await expect(store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.unresolved(ACCOUNT))).resolves.toBeUndefined();
    await expect(store.unresolvedOfAccount(OTHER, REGTEST)).resolves.toMatchObject({ prepareId: other.id });
  });

  it('queues a transaction once, marks the payment submitted, and notifies the sync service on commit', async () => {
    const listener = new DatabaseListener(
      roleUrl(SYNC_ROLE),
      new MemoryLogger(),
      new SyncMetrics(),
      {
        minBackoffMs: 10,
        maxBackoffMs: 20,
      },
      pgListenClient,
    );
    const payloads: Array<string | undefined> = [];
    listener.on(OUTGOING_CHANNEL, (payload) => payloads.push(payload));
    listener.start();
    try {
      await pollUntil(() => listener.listening);
      const record = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared()));
      const first = await store.underSpendLock(REGTEST, null, async (tx) => {
        const locked = await tx.lockPrepared(record.id, ACCOUNT);
        expect(locked).toMatchObject({ id: record.id, live: true, submittedAt: null });
        await expect(tx.lockPrepared(record.id, OTHER)).resolves.toBeUndefined();
        const queued = await tx.queue(outgoing({ prepareId: record.id }));
        expect(payloads).toEqual([undefined]);
        return queued;
      });
      expect(first).toBe(true);
      // No deadline of its own, and it ends with the test (test/support/poll.ts).
      await pollUntil(() => payloads.length >= 3);
      // The row names itself, and the notification of an earlier image follows.
      const [{ id }] = await owner.query(`SELECT "id" FROM "btc_outgoing_transaction" WHERE "prepare_id" = $1`, [
        record.id,
      ]);
      expect(payloads).toEqual([undefined, `${REGTEST}:${id}`, REGTEST]);
      await expect(
        store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: record.id }))),
      ).resolves.toBe(false);
      expect((await store.findPrepared(record.id, ACCOUNT, REGTEST))?.submittedAt).toBeInstanceOf(Date);
      const row = await store.outgoingOfPrepare(REGTEST, record.id, ACCOUNT);
      expect(row).toMatchObject({
        txid: txid('9'),
        prepareId: record.id,
        status: 'queued',
        attempts: 0,
        lastError: null,
        amount: '500',
        fee: '100',
        destination: 'bcrt1qdestination',
        broadcastAt: null,
        confirmedAt: null,
        blockHeight: null,
      });
      expect(row?.createdAt).toBeInstanceOf(Date);
      await expect(store.outgoingOfPrepare(REGTEST, record.id, OTHER)).resolves.toBeUndefined();
      await expect(store.outgoingOfPrepare('BitcoinTestnet4', record.id, ACCOUNT)).resolves.toBeUndefined();
    } finally {
      await listener.stop();
    }
  });

  // Feature transactionPasskeyConfirmation: a confirm challenge as `beginConfirmation` stores it, and the checked
  // confirmation `verifyConfirmation` answers for it (answered by the passkey `cred-1` of ACCOUNT).
  const confirmChallenge = async (id: string, change: Record<string, string | null> = {}) => {
    const row = {
      account: ACCOUNT,
      challenge: `challenge-${id.slice(-2)}`,
      purpose: 'confirm',
      session: 'session-1',
      expires: '5 minutes',
      used: null,
      ...change,
    };
    await owner.query(
      `INSERT INTO "passkey_challenge" ("id", "wallet_account_id", "challenge", "purpose", "session_key", "expires_at",
         "used_at")
       VALUES ($1, $2, $3, $4, $5, now() + $6::interval, $7)`,
      [id, row.account, row.challenge, row.purpose, row.session, row.expires, row.used],
    );
    return {
      challengeId: id,
      challenge: row.challenge,
      walletAccountId: ACCOUNT,
      sessionKey: 'session-1',
      credentialId: 'cred-1',
    };
  };
  const passkey = (account: string, credentialId: string, revoked = false) =>
    owner.query(
      `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle", "revoked_at")
       VALUES ($1, $2, 'pk', 'handle', $3)`,
      [account, credentialId, revoked ? new Date() : null],
    );
  const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
  const use = (confirmation: Parameters<SpendTransaction['useConfirmation']>[0]) =>
    walletCodeAsync(() => store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.useConfirmation(confirmation)));
  const refused = { status: 400, code: 'TransactionConfirmationInvalid' };
  const left = async () =>
    (await owner.query(`SELECT "id" FROM "passkey_challenge" ORDER BY "id"`)).map((row: { id: string }) => row.id);

  // The confirm challenge a checked confirmation names is used up in the transaction that queues the payment, as
  // wallet-api's role, once, and only while it is its own and unused.
  it('uses a transaction confirmation once, and only its own unused, unexpired confirm challenge', async () => {
    await owner.query(`DELETE FROM "passkey_challenge"`);
    await passkey(ACCOUNT, 'cred-1');
    const challenge = confirmChallenge;

    // Null (the feature is off) reads and changes nothing.
    await expect(store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.useConfirmation(null))).resolves.toBeUndefined();

    const own = await challenge(id(1));
    await challenge(id(2), { account: OTHER });
    await challenge(id(3), { session: 'session-2' });
    await challenge(id(4), { purpose: 'revoke' });
    await challenge(id(5), { expires: '-1 second' });
    await challenge(id(6), { used: new Date().toISOString() });
    for (const other of [2, 3, 4, 5, 6]) {
      await expect(use({ ...own, challengeId: id(other), challenge: `challenge-0${other}` })).resolves.toEqual(refused);
    }
    // Its own row, but another challenge text, account or session than the check read.
    await expect(use({ ...own, challenge: 'challenge-02' })).resolves.toEqual(refused);
    await expect(use({ ...own, walletAccountId: OTHER })).resolves.toEqual(refused);
    await expect(use({ ...own, sessionKey: 'session-2' })).resolves.toEqual(refused);
    expect(await left()).toEqual([1, 2, 3, 4, 5, 6].map(id));

    await expect(store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.useConfirmation(own))).resolves.toBeUndefined();
    expect(await left()).toEqual([2, 3, 4, 5, 6].map(id));
    // Once: a second submit with the same confirmation finds nothing to use.
    await expect(use(own)).resolves.toEqual(refused);

    // A refusal later in the same transaction rolls the use back: the confirmation stays for the next submit.
    const kept = await challenge(id(7));
    await expect(
      walletCodeAsync(() =>
        store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
          await tx.useConfirmation(kept);
          throw walletError(410, 'PrepareExpired');
        }),
      ),
    ).resolves.toEqual({ status: 410, code: 'PrepareExpired' });
    expect(await left()).toContain(id(7));
  });

  // The passkey that answered the confirmation must still be an active passkey of the account when it is used up:
  // `verifyConfirmation` checks it before the spend lock, and the DELETE checks it again.
  it('uses a confirmation only while the passkey that answered it is an active passkey of the account', async () => {
    await owner.query(`DELETE FROM "passkey_challenge"`);
    await passkey(ACCOUNT, 'cred-1');
    await passkey(ACCOUNT, 'cred-revoked', true);
    await passkey(OTHER, 'cred-other');
    const own = await confirmChallenge(id(1));
    for (const credentialId of ['cred-revoked', 'cred-other', 'cred-unknown']) {
      await expect(use({ ...own, credentialId })).resolves.toEqual(refused);
    }
    // Revoked after the check (as `finishRevocation` stamps it): nothing is used, so nothing can be queued.
    await owner.query(`UPDATE "passkey_credential" SET "revoked_at" = now() WHERE "credential_id" = 'cred-1'`);
    await expect(use(own)).resolves.toEqual(refused);
    expect(await left()).toEqual([id(1)]);
    await owner.query(`UPDATE "passkey_credential" SET "revoked_at" = NULL WHERE "credential_id" = 'cred-1'`);
    await expect(store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.useConfirmation(own))).resolves.toBeUndefined();
    expect(await left()).toEqual([]);
  });

  // The confirmation of an e-mail account is used up by its provider in the queue transaction (the runner it gets runs
  // in that transaction, so a refusal later rolls it back), and only while the account has no passkey credential at
  // all, so it can never stand in for the assertion of a passkey account.
  it('lets the provider use an e-mail confirmation in the queue transaction, only while the account has no passkey', async () => {
    await owner.query(`DELETE FROM "passkey_challenge"`);
    await confirmChallenge(id(1));
    // The provider's use as a statement of the transaction it is handed: it deletes the challenge row.
    const email = {
      kind: 'password' as const,
      walletAccountId: ACCOUNT,
      use: jest.fn(async (runner: { query(sql: string, parameters?: unknown[]): Promise<unknown> }) => {
        await runner.query(`DELETE FROM "passkey_challenge" WHERE "id" = $1`, [id(1)]);
      }),
    };
    await passkey(ACCOUNT, 'cred-revoked', true);
    await expect(use(email)).resolves.toEqual(refused);
    expect(email.use).not.toHaveBeenCalled();
    await owner.query(`DELETE FROM "passkey_credential" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
    // Another account's passkey does not count.
    await passkey(OTHER, 'cred-other');
    // A refusal after the use in the same transaction rolls the use back.
    await expect(
      walletCodeAsync(() =>
        store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
          await tx.useConfirmation(email);
          throw walletError(410, 'PrepareExpired');
        }),
      ),
    ).resolves.toEqual({ status: 410, code: 'PrepareExpired' });
    expect(await left()).toEqual([id(1)]);
    await expect(store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.useConfirmation(email))).resolves.toBeUndefined();
    expect(await left()).toEqual([]);
  });

  // The race of the review: a revocation that holds the passkey's row (`finishRevocation` locks it FOR UPDATE) while
  // the payment is being queued. The use waits for it and then sees the passkey revoked.
  it('waits for a revocation in progress and then queues nothing', async () => {
    await owner.query(`DELETE FROM "passkey_challenge"`);
    await passkey(ACCOUNT, 'cred-1');
    const own = await confirmChallenge(id(1));
    const revocation = owner.createQueryRunner();
    await revocation.connect();
    try {
      await revocation.startTransaction();
      await revocation.query(`SELECT "id" FROM "passkey_credential" WHERE "credential_id" = 'cred-1' FOR UPDATE`);
      await revocation.query(`UPDATE "passkey_credential" SET "revoked_at" = now() WHERE "credential_id" = 'cred-1'`);
      let settled = false;
      const pending = use(own).finally(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Still waiting for the revocation's lock.
      expect(settled).toBe(false);
      await revocation.commitTransaction();
      await expect(pending).resolves.toEqual(refused);
    } finally {
      if (revocation.isTransactionActive) {
        await revocation.rollbackTransaction();
      }
      await revocation.release();
    }
    expect(await left()).toEqual([id(1)]);
  });

  it('reads a prepared payment of either kind for its check, on a read-only snapshot without a lock', async () => {
    const [live, submitted, ended, ultra] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await tx.insertPrepared(prepared()),
      await tx.insertPrepared(prepared({ txid: txid('8') })),
      await insertEnded(tx, { txid: txid('7') }),
      await tx.insertMultisigPrepared(prepared({ txid: txid('6') }), id(91)),
    ]);
    await store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: submitted.id, txid: txid('8') })));
    const read = (prepareId: string, account = ACCOUNT, blockchain = REGTEST) =>
      store.underReadSnapshot(blockchain, (tx) => tx.readPrepared(prepareId, account));
    await expect(read(live.id)).resolves.toMatchObject({
      id: live.id,
      txid: txid('9'),
      submittedAt: null,
      live: true,
      endReason: null,
      multisig: false,
    });
    const sent = await read(submitted.id);
    expect(sent).toMatchObject({ id: submitted.id, txid: txid('8'), live: true });
    expect(sent?.submittedAt).toBeInstanceOf(Date);
    await expect(read(ended.id)).resolves.toMatchObject({ live: false, endReason: 'released' });
    await expect(read(ultra.id)).resolves.toMatchObject({ live: true, multisig: true });
    await expect(read(live.id, OTHER)).resolves.toBeUndefined();
    await expect(read(live.id, ACCOUNT, 'BitcoinTestnet4')).resolves.toBeUndefined();
    // The submit of the Bitcoin routes never finds an Ultra one.
    await expect(store.findPrepared(ultra.id, ACCOUNT, REGTEST)).resolves.toBeUndefined();
    // Nothing can be written on the snapshot, and it waits for no spend lock.
    await store.underSpendLock(REGTEST, ACCOUNT, async () => {
      await expect(read(live.id)).resolves.toMatchObject({ live: true });
    });
    await expect(store.underReadSnapshot(REGTEST, (tx) => tx.endPrepared(live.id, 'released'))).rejects.toThrow(
      /read-only/,
    );
    await expect(read(live.id)).resolves.toMatchObject({ live: true });
  });

  it('ends the oldest live prepares of the account at the cap, of every blockchain and kind', async () => {
    const rows = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      const stored = [await tx.insertMultisigPrepared(prepared({ inputs: [] }), id(91))];
      for (let index = 1; index < MAX_LIVE_PREPARES + 1; index++) {
        const blockchain = index === 1 ? 'BitcoinTestnet4' : REGTEST;
        stored.push(await tx.insertPrepared(prepared({ inputs: [], blockchain })));
      }
      return stored;
    });
    // One transaction gives them one time: the order of the test is the order of their age.
    for (const [index, row] of rows.entries()) {
      await owner.query(
        `UPDATE "bitcoin_prepared_payment" SET "created_at" = now() - make_interval(mins => $2) WHERE "id" = $1`,
        [row.id, 100 - index],
      );
    }
    const theirs = await store.underSpendLock(REGTEST, OTHER, (tx) =>
      tx.insertPrepared(prepared({ walletAccountId: OTHER })),
    );
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.endOldestPrepares(ACCOUNT));
    // Room for one more: the two oldest of the 21 ended, whatever their blockchain or kind.
    expect(await countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES - 1);
    const superseded = { reason: 'superseded', ended: true };
    expect(await Promise.all(rows.slice(0, 3).map((row) => endOf(row.id)))).toEqual([
      superseded,
      superseded,
      { reason: null, ended: false },
    ]);
    expect(await countLive(OTHER)).toBe(1);
    expect(await endOf(theirs.id)).toEqual({ reason: null, ended: false });
    // Below the cap nothing ends.
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.endOldestPrepares(ACCOUNT));
    expect(await countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES - 1);
  });

  it('ends the live prepares of one Ultra account only', async () => {
    const [first, second, other, single] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await tx.insertMultisigPrepared(prepared(), id(91)),
      await tx.insertMultisigPrepared(prepared({ txid: txid('8') }), id(91)),
      await tx.insertMultisigPrepared(prepared({ txid: txid('7') }), id(92)),
      await tx.insertPrepared(prepared({ txid: txid('6') })),
    ]);
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) =>
      tx.queue(outgoing({ prepareId: second.id, txid: txid('8'), inputs: [] })),
    );
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.endMultisigPrepares(ACCOUNT, id(91)));
    expect(await endOf(first.id)).toEqual({ reason: 'superseded', ended: true });
    for (const row of [second, other, single]) {
      expect(await endOf(row.id)).toEqual({ reason: null, ended: false });
    }
  });

  it('reads whether the coins of a prepared payment are spent, unspent, or not known to be either', async () => {
    await utxo('a', 0);
    const coins = (...vouts: number[]) =>
      vouts.map((vout) => ({ txid: txid('a'), vout, value: 1_000, address: ADDRESS }));
    const state = (change: Partial<Parameters<SpendTransaction['inputsState']>[0]> = {}) =>
      store.underReadSnapshot(REGTEST, (tx) =>
        tx.inputsState({ walletAccountId: ACCOUNT, txid: txid('9'), inputs: coins(0), replacesTxid: null, ...change }),
      );
    const spentBy = (by: string | null) => owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = $1`, [by]);
    expect(await state()).toBe('unspent');
    // A mempool transaction spends it; the payment itself does not count.
    await spentBy(txid('e'));
    expect(await state()).toBe('spent');
    await spentBy(txid('9'));
    expect(await state()).toBe('unspent');
    await spentBy(null);
    // Missing: gone at a synced address. At one that is not in step nothing proves a coin unspent, stored or not.
    expect(await state({ inputs: coins(0, 1) })).toBe('spent');
    for (const status of ['pending', 'error']) {
      await owner.query(`UPDATE "btc_watched_address" SET "status" = $1`, [status]);
      expect(await state()).toBe('unsynced');
      expect(await state({ inputs: coins(0, 1) })).toBe('unsynced');
    }
    await owner.query(`UPDATE "btc_watched_address" SET "status" = 'synced'`);
    // The watch of the address expired; one such coin is enough, and a coin that is spent decides before it.
    const unwatched = { ...coins(1)[0], address: 'bcrt1qunwatched' };
    expect(await state({ inputs: [unwatched] })).toBe('unsynced');
    expect(await state({ inputs: [...coins(0), unwatched] })).toBe('unsynced');
    await spentBy(txid('e'));
    expect(await state({ inputs: [...coins(0), unwatched] })).toBe('spent');
    await spentBy(null);

    // A payment of any account that is queued or broadcast has the coin; a refused one does not.
    const insert = (byte: string, account: string, replaces: string | null = null) =>
      owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
           "amount", "fee", "destination", "replaces_txid", "replacement_kind")
         VALUES ($1, $2, $3, '00', $4, 1, 1, 'x', $5, $6)`,
        [REGTEST, txid(byte), account, JSON.stringify(coins(0)), replaces, replaces ? 'speedUp' : null],
      );
    await insert('d', OTHER);
    expect(await state()).toBe('spent');
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
    expect(await state()).toBe('spent');
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected'`);
    expect(await state()).toBe('unspent');
    // A replacement spends the coins of the payment and of its other versions by its nature, of its own account only.
    await insert('b', ACCOUNT);
    await insert('c', ACCOUNT, txid('b'));
    await spentBy(txid('c'));
    expect(await state({ replacesTxid: txid('b') })).toBe('unspent');
    expect(await state({ replacesTxid: txid('b'), walletAccountId: OTHER })).toBe('spent');
    expect(await state()).toBe('spent');
    // What a version that is out has needs no synced address; a coin a speed-up adds does.
    await owner.query('DELETE FROM "btc_utxo"');
    await owner.query(`UPDATE "btc_watched_address" SET "status" = 'pending'`);
    expect(await state({ replacesTxid: txid('b') })).toBe('unspent');
    expect(await state({ replacesTxid: txid('b'), inputs: coins(0, 1) })).toBe('unsynced');
  });

  it('frees the coins of a broadcast payment the node takes no more only for its fee', async () => {
    await utxo('a', 0);
    const coin = { txid: txid('a'), vout: 0, value: 1_000, address: ADDRESS };
    const insert = (byte: string, change: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = {
        blockchain: REGTEST,
        txid: txid(byte),
        wallet_account_id: ACCOUNT,
        raw_hex: '00',
        inputs: JSON.stringify([coin]),
        amount: 1,
        fee: 1,
        destination: 'x',
        status: 'broadcast',
        broadcast_at: new Date(),
        ...change,
      };
      const names = Object.keys(row);
      return owner.query(
        `INSERT INTO "btc_outgoing_transaction" (${names.map((name) => `"${name}"`).join(', ')})
         VALUES (${names.map((_name, index) => `$${index + 1}`).join(', ')})`,
        Object.values(row),
      );
    };
    const set = (byte: string, change: string) =>
      owner.query(`UPDATE "btc_outgoing_transaction" SET ${change} WHERE "txid" = $1`, [txid(byte)]);
    /** Whether the coin is free, by every read of the reserved coins alike. */
    const free = async () => {
      const reads = await store.underReadSnapshot(REGTEST, async (tx) => [
        (await tx.spendableOutputs(ACCOUNT, [ADDRESS], true, 10)).length === 1,
        (await tx.inputsState({ walletAccountId: ACCOUNT, txid: txid('9'), inputs: [coin], replacesTxid: null })) ===
          'unspent',
        !(await tx.parentOutputs(ACCOUNT, txid('a'), [ADDRESS]))[0].taken,
      ]);
      reads.push((await new ChainStore(api).snapshot((chain) => chain.utxos(REGTEST, [ADDRESS]))).length === 1);
      expect(new Set(reads).size).toBe(1);
      return reads[0];
    };
    expect(await free()).toBe(true);

    // A single-key payment and one of a DFX Ultra account alike.
    const refused = `"last_error" = 'the node: Mempool Min Fee Not Met, 282 < 1410'`;
    for (const change of [{}, { multisig_descriptor_id: id(91) }]) {
      await insert('b', change);
      expect(await free()).toBe(false);
      await set('b', refused);
      expect(await free()).toBe(true);
      // In the mempool or in a block after all, as the chain sync sees it.
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
         VALUES ($1, $2, '00', 1, 100, 'mempool', now())`,
        [REGTEST, txid('b')],
      );
      for (const [status, expected] of [
        ['mempool', false],
        ['confirmed', false],
        ['dropped', true],
      ]) {
        await owner.query(`UPDATE "btc_transaction" SET "status" = $1 WHERE "txid" = $2`, [status, txid('b')]);
        expect([status, await free()]).toEqual([status, expected]);
      }
      await owner.query(`DELETE FROM "btc_transaction" WHERE "txid" = $1`, [txid('b')]);
      // Not known to be refused, never taken, or handed to a provider, which no DFX Ultra payment is (a check forbids it).
      const handedOver = `${refused}, "status" = 'broadcast', "handover_until" = now()`;
      for (const kept of [
        `"last_error" = 'timeout'`,
        `"last_error" = NULL`,
        `${refused}, "status" = 'queued'`,
        ...(change.multisig_descriptor_id ? [] : [handedOver]),
      ]) {
        await set('b', kept);
        expect([kept, await free()]).toEqual([kept, false]);
      }
      await owner.query('DELETE FROM "btc_outgoing_transaction"');
    }

    // The newest version that is out decides for all of them, whatever the node said of an older one.
    await insert('b', { created_at: new Date(Date.now() - 60_000) });
    await insert('c', { replaces_txid: txid('b'), replacement_kind: 'speedUp' });
    await set('b', refused);
    expect(await free()).toBe(false);
    await set('b', `"last_error" = NULL`);
    await set('c', refused);
    expect(await free()).toBe(true);
    // Another payment that has the coin reserves it, also of another account.
    await insert('d', { wallet_account_id: OTHER, status: 'queued', broadcast_at: null });
    expect(await free()).toBe(false);
    await owner.query('DELETE FROM "btc_outgoing_transaction"');

    // Only a coin every version spends is free: once the speed-up ended, the payment is sent again, and a payment that
    // spends only the coin the speed-up added does not conflict with it.
    const other = { ...coin, txid: txid('e') };
    await insert('b', { created_at: new Date(Date.now() - 60_000), inputs: JSON.stringify([other]) });
    await insert('c', {
      replaces_txid: txid('b'),
      replacement_kind: 'speedUp',
      inputs: JSON.stringify([other, coin]),
    });
    await set('c', refused);
    expect(await free()).toBe(false);
    // The coin they share is free.
    await utxo('e', 0);
    const shared = await store.underReadSnapshot(REGTEST, (tx) => tx.spendableOutputs(ACCOUNT, [ADDRESS], true, 10));
    expect(shared.map((output) => output.txid)).toEqual([txid('e')]);
    await set('c', `"status" = 'rejected'`);
    await owner.query('DELETE FROM "btc_utxo" WHERE "txid" = $1', [txid('e')]);
    expect(await free()).toBe(true);
    // Both versions spend the coin: free. A third one between them that does not spend it: reserved again.
    await set('c', `"status" = 'broadcast'`);
    await set('b', `"inputs" = '${JSON.stringify([other, coin])}'::jsonb`);
    expect(await free()).toBe(true);
    await insert('d', {
      replaces_txid: txid('b'),
      replacement_kind: 'speedUp',
      created_at: new Date(Date.now() - 30_000),
      inputs: JSON.stringify([other]),
    });
    expect(await free()).toBe(false);
    await owner.query('DELETE FROM "btc_outgoing_transaction"');

    // Another payment took the freed coin `e` and added this one, and the node refuses both: a payment that spent only
    // this one would not conflict with the first, which can still be in a block.
    await insert('b', { inputs: JSON.stringify([other]) });
    await insert('c', { inputs: JSON.stringify([other, coin]) });
    await set('b', refused);
    await set('c', refused);
    expect(await free()).toBe(false);
    await utxo('e', 0);
    const linked = await store.underReadSnapshot(REGTEST, (tx) => tx.spendableOutputs(ACCOUNT, [ADDRESS], true, 10));
    expect(linked.map((output) => output.txid)).toEqual([txid('e')]);
    await owner.query('DELETE FROM "btc_utxo" WHERE "txid" = $1', [txid('e')]);
    // The first one ended, or spends the coin as well: free.
    await set('b', `"status" = 'rejected'`);
    expect(await free()).toBe(true);
    await set('b', `"status" = 'broadcast', "inputs" = '${JSON.stringify([other, coin])}'::jsonb`);
    expect(await free()).toBe(true);
    // Linked to two payments that have no coin in common: neither coin conflicts with all of them.
    await set('b', `"inputs" = '${JSON.stringify([other])}'::jsonb`);
    await insert('d', { inputs: JSON.stringify([coin]) });
    await set('d', refused);
    expect(await free()).toBe(false);
  });

  it('names the payment of the account a transaction was sent as', async () => {
    const sent = (account = ACCOUNT, blockchain = REGTEST) =>
      store.underReadSnapshot(blockchain, (tx) => tx.sentAs(txid('9'), account));
    await expect(sent()).resolves.toBeUndefined();
    const record = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared()));
    await store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: record.id })));
    for (const [status, named] of [
      ['queued', true],
      ['broadcast', true],
      ['confirmed', true],
      ['replaced', true],
      ['rejected', false],
      ['failed', false],
    ] as const) {
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = $1`, [status]);
      expect([status, await sent()]).toEqual([
        status,
        named ? { prepareId: record.id, openCryptoPayId: null } : undefined,
      ]);
    }
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`);
    await expect(sent(OTHER)).resolves.toBeUndefined();
    await expect(sent(ACCOUNT, 'BitcoinTestnet4')).resolves.toBeUndefined();
  });

  it('counts the age of the tip to the moment of the read, not to the start of the transaction', async () => {
    await owner.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, 200, $2, 200, now()) ON CONFLICT ("blockchain") DO UPDATE SET "synced_at" = now()`,
      [REGTEST, '00'.repeat(32)],
    );
    // A submit that began and then waited: it is written after its start, so an age counted to the start is negative.
    const age = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      await owner.query(`UPDATE "btc_chain_tip" SET "synced_at" = clock_timestamp()`);
      return (await tx.chainTip())?.ageMs;
    });
    expect(age).toBeGreaterThanOrEqual(0);
  });

  it('reads how far a transaction got: in the mempool, in a block, or in the outbox', async () => {
    const out = (blockchain = REGTEST) => store.underReadSnapshot(blockchain, (tx) => tx.outState(txid('9')));
    expect(await out()).toBeNull();
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "fee", "vsize", "status", "synced_at")
       VALUES ($1, $2, '00', 1, 100, 'mempool', now())`,
      [REGTEST, txid('9')],
    );
    for (const [status, expected] of [
      ['mempool', 'broadcast'],
      ['confirmed', 'broadcast'],
      ['dropped', null],
    ]) {
      await owner.query(`UPDATE "btc_transaction" SET "status" = $1 WHERE "txid" = $2`, [status, txid('9')]);
      expect([status, await out()]).toEqual([status, expected]);
    }
    // Submitted through a prepared payment of another account.
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination") VALUES ($1, $2, $3, '00', '[]', 1, 1, 'x')`,
      [REGTEST, txid('9'), OTHER],
    );
    for (const [status, expected] of [
      // The node has not taken it yet.
      ['queued', 'queued'],
      ['broadcast', 'broadcast'],
      ['confirmed', 'broadcast'],
      ['rejected', null],
      ['failed', null],
      // A speed-up or cancellation of it is in a block.
      ['replaced', 'replaced'],
    ]) {
      await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = $1`, [status]);
      expect([status, await out()]).toEqual([status, expected]);
    }
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'queued'`);
    expect(await out('BitcoinTestnet4')).toBeNull();
    // The chain sync has it already: out, whatever the row says.
    await owner.query(`UPDATE "btc_transaction" SET "status" = 'mempool' WHERE "txid" = $1`, [txid('9')]);
    expect(await out()).toBe('broadcast');
    // The node took it once and refused it later: other nodes may still hold it.
    await owner.query(`DELETE FROM "btc_transaction"`);
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected', "broadcast_at" = now()`);
    expect(await out()).toBe('rejected');
  });

  it('reads a transaction as out while a prepare of it is marked submitted without an outbox row', async () => {
    const [marked, live] = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => [
      await tx.insertPrepared(prepared()),
      await tx.insertPrepared(prepared()),
    ]);
    const out = () => store.underReadSnapshot(REGTEST, (tx) => tx.outState(txid('9')));
    expect(await out()).toBeNull();
    await owner.query(`UPDATE "bitcoin_prepared_payment" SET "submitted_at" = now() WHERE "id" = $1`, [marked.id]);
    expect(await out()).toBe('broadcast');
    // One submitted with a row says what its row says.
    await owner.query(`UPDATE "bitcoin_prepared_payment" SET "submitted_at" = NULL WHERE "id" = $1`, [marked.id]);
    await store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: live.id })));
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'rejected'`);
    expect(await out()).toBeNull();
  });

  it('names the version in a block that replaced a transaction, whichever prepared payment submitted it', async () => {
    const insert = (byte: string, status: string, replaces: string | null, kind: string | null, ago: number) =>
      owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "status", "replaces_txid", "replacement_kind", "created_at")
         VALUES ($1, $2, $3, '00', '[]', 1, 1, 'x', $4, $5, $6, now() - make_interval(mins => $7::int))`,
        [REGTEST, txid(byte), OTHER, status, replaces, kind, ago],
      );
    await insert('9', 'broadcast', null, null, 30);
    await expect(store.endedOutgoing(REGTEST, txid('9'))).resolves.toBeUndefined();
    // Sped up twice; the second speed-up is in a block. Both older versions lead to it.
    await insert('b', 'replaced', txid('9'), 'speedUp', 20);
    await insert('c', 'confirmed', txid('9'), 'speedUp', 10);
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'replaced' WHERE "txid" = $1`, [txid('9')]);
    for (const byte of ['9', 'b']) {
      await expect(store.endedOutgoing(REGTEST, txid(byte))).resolves.toMatchObject({
        txid: txid(byte),
        status: 'replaced',
        replacedByTxid: txid('c'),
        replacedByKind: 'speedUp',
      });
    }
    await expect(store.endedOutgoing(REGTEST, txid('c'))).resolves.toBeUndefined();
    await expect(store.endedOutgoing('BitcoinTestnet4', txid('9'))).resolves.toBeUndefined();
    // Refused by the node: named only when it had taken the transaction before.
    await insert('d', 'rejected', null, null, 5);
    await expect(store.endedOutgoing(REGTEST, txid('d'))).resolves.toBeUndefined();
    await owner.query(`UPDATE "btc_outgoing_transaction" SET "broadcast_at" = now() WHERE "txid" = $1`, [txid('d')]);
    await expect(store.endedOutgoing(REGTEST, txid('d'))).resolves.toMatchObject({ status: 'rejected' });
  });

  it('notifies the sync service of an address it has to read, in the transaction that asks for it', async () => {
    const client = owner.createQueryRunner();
    const connection = (await client.connect()) as {
      on(event: 'notification', heard: (message: { payload?: string }) => void): void;
    };
    const heard: string[] = [];
    connection.on('notification', (message) => heard.push(message.payload ?? ''));
    let marks = 0;
    // Everything committed before a mark is heard before it.
    const announced = async () => {
      const mark = `mark ${++marks}`;
      await owner.query('SELECT pg_notify($1, $2)', [ADDRESS_REQUEST_CHANNEL, mark]);
      await pollUntil(() => heard.includes(mark));
      return heard.splice(0).filter((payload) => !payload.startsWith('mark '));
    };
    const sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    const wakes = new BitcoinStore(sync, REGTEST);
    // One notification, which names the mark that the sync service then finds, once.
    const announcedOnce = async () => {
      const payloads = await announced();
      expect(payloads).toEqual([expect.stringMatching(/^BitcoinRegtest:\d+$/)]);
      expect(await new BitcoinStore(sync, 'BitcoinTestnet4').takeAddressWakes()).toEqual([]);
      expect(await wakes.takeAddressWakes()).toEqual(payloads);
      expect(await wakes.takeAddressWakes()).toEqual([]);
    };
    try {
      await owner.query('DELETE FROM "btc_address_wake"');
      await client.query(`LISTEN "${ADDRESS_REQUEST_CHANNEL}"`);
      const again = () => store.watchAgain(REGTEST, ACCOUNT, [ADDRESS], 1, 100);
      // Refused: nothing written, nobody woken.
      await expect(store.watchAgain(REGTEST, ACCOUNT, [ADDRESS], 0, 100)).resolves.toBe('refused');
      expect(await announced()).toEqual([]);
      await expect(again()).resolves.toBe('asked');
      await announcedOnce();
      await store.watch(REGTEST, ACCOUNT, [ADDRESS], 1);
      await announcedOnce();
      // In step: a wallet that asks for its addresses again wakes nobody.
      const change = (set: string) => owner.query(`UPDATE "btc_watched_address" SET ${set}`);
      await change(`"status" = 'synced', "synced_at" = clock_timestamp()`);
      await again();
      expect(await announced()).toEqual([]);
      // Failed last time: not before its pause is over, and never when its history is too long.
      await change(`"status" = 'error', "last_error" = 'x', "next_retry_at" = now() + interval '1 hour'`);
      await again();
      expect(await announced()).toEqual([]);
      // Without a script hash the address job never reads it.
      await change(`"next_retry_at" = now() - interval '1 second', "scripthash" = NULL`);
      await again();
      expect(await announced()).toEqual([]);
      await change(`"scripthash" = repeat('a', 64)`);
      await again();
      await announcedOnce();
      await change(`"last_error" = '${HISTORY_TOO_LONG}', "next_retry_at" = NULL`);
      await again();
      expect(await announced()).toEqual([]);
      expect(await wakes.takeAddressWakes()).toEqual([]);
      // Each side writes only its own part of the marks.
      expect(await asRole(owner, API_ROLE, 'DELETE FROM "btc_address_wake"')).toContain('permission denied');
      expect(
        await asRole(owner, SYNC_ROLE, `INSERT INTO "btc_address_wake" ("blockchain") VALUES ('${REGTEST}')`),
      ).toContain('permission denied');
    } finally {
      await sync.close();
      await client.query('UNLISTEN *');
      await client.release();
    }
  });

  it('reads the lowest fee rate the sync service stored, while it was read recently by the database clock', async () => {
    const sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    const node = new BitcoinStore(sync, REGTEST);
    // The bound lies beyond the end of the test, so no time of the test decides.
    const HOUR = 3_600_000;
    const read = (blockchain = REGTEST) => store.underReadSnapshot(blockchain, (tx) => tx.relayFeeRate(HOUR));
    try {
      await owner.query('DELETE FROM "btc_relay_fee"');
      await expect(read()).resolves.toBeUndefined();
      await node.saveRelayFee(50, performance.now());
      await node.saveRelayFee(1.5, performance.now());
      await expect(read()).resolves.toBe(1.5);
      await expect(read('BitcoinTestnet4')).resolves.toBeUndefined();
      await expect(store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.relayFeeRate(HOUR))).resolves.toBe(1.5);
      await owner.query(`UPDATE "btc_relay_fee" SET "read_at" = clock_timestamp() - interval '1 hour'`);
      await expect(read()).resolves.toBeUndefined();
      // The next run reads it again; then the node gives none.
      await node.saveRelayFee(2, performance.now());
      await expect(read()).resolves.toBe(2);
      await node.saveRelayFee(null, performance.now());
      await expect(read()).resolves.toBeUndefined();
      // Its write waited an hour after the answer: as old as its answer, so it judges nothing.
      await node.saveRelayFee(3, performance.now() - HOUR);
      await expect(read()).resolves.toBeUndefined();
      await expect(store.underReadSnapshot(REGTEST, (tx) => tx.relayFeeRate(2 * HOUR))).resolves.toBe(3);
      // Only the sync service writes it.
      for (const sql of ['UPDATE "btc_relay_fee" SET "rate" = 1', 'DELETE FROM "btc_relay_fee"']) {
        expect(await asRole(owner, API_ROLE, sql)).toContain('permission denied');
      }
    } finally {
      await sync.close();
    }
  });

  it('counts the age of that rate to the moment of the read, not to the start of the transaction', async () => {
    await owner.query(
      `INSERT INTO "btc_relay_fee" ("blockchain", "rate", "read_at") VALUES ($1, 1, now())
       ON CONFLICT ("blockchain") DO UPDATE SET "rate" = 1`,
      [REGTEST],
    );
    // A submit that began and then waited for its locks: the rate was read after its start and is older than 0 ms now.
    const rate = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      await owner.query(`UPDATE "btc_relay_fee" SET "read_at" = clock_timestamp()`);
      return tx.relayFeeRate(0);
    });
    expect(rate).toBeUndefined();
  });

  // A transaction begins before it waits for its locks, so `now()` lies before what ended meanwhile. Here the other
  // request ends the payment inside of the transaction, whose `now()` is older for certain.
  describe('a prepare that waited for its locks while another request ended a payment', () => {
    /** Ends a payment as another request does, committed at once. */
    const endedMeanwhile = (id: string) =>
      owner.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = clock_timestamp(), "end_reason" = 'released' WHERE "id" = $1`,
        [id],
      );

    it('counts only the 19 left of 20 and ends no live one for the cap', async () => {
      const ids: string[] = [];
      for (let index = 0; index < MAX_LIVE_PREPARES; index++) {
        const row = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared({ inputs: [] })));
        ids.push(row.id);
      }
      await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
        await endedMeanwhile(ids[ids.length - 1]);
        await tx.endOldestPrepares(ACCOUNT);
      });
      expect(await endOf(ids[0])).toEqual({ reason: null, ended: false });
      expect(await countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES - 1);
    });

    it('leaves the reason and the time the payment ended with', async () => {
      const read = async (id: string) =>
        (
          await owner.query(`SELECT "end_reason", "expires_at" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [id])
        )[0];
      const single = (tx: SpendTransaction) => tx.insertPrepared(prepared({ replacesTxid: txid('8') }));
      const child = (tx: SpendTransaction) => tx.insertPrepared(prepared({ parentTxid: txid('7') }));
      const ultra = (tx: SpendTransaction) => tx.insertMultisigPrepared(prepared(), id(91));
      for (const [insert, end] of [
        [single, (tx) => tx.releaseReplacedPrepares(ACCOUNT, [ADDRESS])],
        [single, (tx) => tx.endPreparedReplacements(txid('8'), ACCOUNT)],
        [child, (tx) => tx.endPreparedChildren(txid('7'), ACCOUNT)],
        [single, (tx, prepareId) => tx.releasePrepared(prepareId, ACCOUNT)],
        [single, (tx, prepareId) => tx.endPrepared(prepareId, 'feeTooLow')],
        [ultra, (tx) => tx.endMultisigPrepares(ACCOUNT, id(91))],
      ] as Array<[typeof single, (tx: SpendTransaction, prepareId: string) => Promise<unknown>]>) {
        const row = await store.underSpendLock(REGTEST, ACCOUNT, insert);
        const first = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
          await endedMeanwhile(row.id);
          const before = await read(row.id);
          await end(tx, row.id);
          return before;
        });
        expect(first.end_reason).toBe('released');
        expect(await read(row.id)).toEqual(first);
      }
    });
  });

  it('judges a prepared payment live at the time of the read, not at the start of the transaction', async () => {
    const record = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared()));
    // A submit that waited for its locks while the payment ended: its transaction began while it was live. The end is
    // set to the clock between the two reads, so it lies after the start of the transaction and before the second
    // read, however long each step takes (A38: no wait for a short lifetime).
    const live = await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      const before = (await tx.lockPrepared(record.id, ACCOUNT))?.live;
      expect(await tx.endPrepared(record.id, 'released')).toBe(true);
      return [before, (await tx.lockPrepared(record.id, ACCOUNT))?.live];
    });
    expect(live).toEqual([true, false]);
  });

  it('queues a payment whose txid has a final row of another account, and answers each payment its own row', async () => {
    const victim = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared()));
    const attacker = await store.underSpendLock(REGTEST, OTHER, (tx) =>
      tx.insertPrepared(prepared({ walletAccountId: OTHER })),
    );
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "prepare_id", "wallet_account_id", "raw_hex",
         "inputs", "amount", "fee", "destination", "status")
       VALUES ($1, $2, $3, $4, '00', '[]', 1, 1, 'x', 'failed')`,
      [REGTEST, txid('9'), attacker.id, OTHER],
    );
    await expect(
      store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: victim.id }))),
    ).resolves.toBe(true);
    expect(await store.outgoingOfPrepare(REGTEST, victim.id, ACCOUNT)).toMatchObject({
      prepareId: victim.id,
      status: 'queued',
    });
    expect(await store.outgoingOfPrepare(REGTEST, attacker.id, OTHER)).toMatchObject({ status: 'failed' });
    expect((await store.findPrepared(victim.id, ACCOUNT, REGTEST))?.submittedAt).toBeInstanceOf(Date);
  });

  it('marks the prepared payment submitted only when its row was inserted', async () => {
    const record = await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.insertPrepared(prepared()));
    // A row of this payment exists already (written as the owner), but the payment is not marked submitted.
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "prepare_id", "wallet_account_id", "raw_hex",
         "inputs", "amount", "fee", "destination")
       VALUES ($1, $2, $3, $4, '00', '[]', 1, 1, 'x')`,
      [REGTEST, txid('8'), record.id, ACCOUNT],
    );
    await expect(
      store.underSpendLock(REGTEST, null, (tx) => tx.queue(outgoing({ prepareId: record.id }))),
    ).resolves.toBe(false);
    expect((await store.findPrepared(record.id, ACCOUNT, REGTEST))?.submittedAt).toBeNull();
    expect(await owner.query(`SELECT "txid" FROM "btc_outgoing_transaction"`)).toEqual([{ txid: txid('8') }]);
  });

  // The sync service stops watching an address nobody asked for within the window; ownership must survive that, or
  // the next account to ask for the address would become its owner and could spend from it.
  it('keeps the owner of an address through the expiry of its watch row', async () => {
    const address = 'bcrt1qexpired';
    await expect(store.watch(REGTEST, ACCOUNT, [address], 1000)).resolves.toBeDefined();
    // A submit of the account with valid signatures spent from it.
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.claimOwnership(ACCOUNT, [address]));
    const old = `now() - make_interval(days => ${REQUESTED_ADDRESSES_WINDOW_DAYS + 10})`;
    await owner.query(
      `UPDATE "btc_watched_address" SET "first_requested_at" = ${old}, "last_requested_at" = ${old} WHERE "address" = $1`,
      [address],
    );
    await owner.query(`UPDATE "btc_address_request" SET "first_requested_at" = ${old}, "last_requested_at" = ${old}`);
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    const syncDb = SyncDatabase.connect(url.toString(), new MemoryLogger());
    try {
      await new BitcoinStore(syncDb, REGTEST).expireRequested(
        REQUESTED_ADDRESSES_WINDOW_DAYS,
        REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
      );
    } finally {
      await syncDb.close();
    }
    expect(await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "address" = $1`, [address])).toEqual([]);
    // Another account asks for it now: the watch row is new and names that account, the owner stays.
    await store.watch(REGTEST, OTHER, [address], 1000);
    expect(
      await owner.query(`SELECT "wallet_account_id" FROM "btc_watched_address" WHERE "address" = $1`, [address]),
    ).toEqual([{ wallet_account_id: OTHER }]);
    await expect(store.foreignAddresses(REGTEST, ACCOUNT, [address])).resolves.toEqual([]);
    await expect(store.foreignAddresses(REGTEST, OTHER, [address])).resolves.toEqual([address]);
    expect(await owner.query(`SELECT "wallet_account_id" FROM "btc_address_owner"`)).toEqual([
      { wallet_account_id: ACCOUNT },
    ]);
  });

  it('answers the spending addresses an account may not spend from', async () => {
    // A watched address with its owner (the account whose signed spend of it submit verified first), if any.
    const watch = async (address: string, account: string | null, descriptor: string | null = null) => {
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "status")
         VALUES ($1, $2, $3, $4, 'synced')`,
        [REGTEST, address, account, descriptor],
      );
      if (account !== null) {
        await owner.query(
          `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
          [REGTEST, address, account],
        );
      }
    };
    const request = (account: string, address: string) =>
      owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ($1, $2, $3)`,
        [REGTEST, account, address],
      );
    const descriptor = async (account: string | null, key: string) =>
      (
        await owner.query(
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
           VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}) RETURNING "id"`,
          [REGTEST, account, `wpkh([00000000/84h/1h/0h]${key}/<0;1>/*)`],
        )
      )[0].id as string;
    const own = await descriptor(ACCOUNT, 'tpubown');
    const orphan = await descriptor(null, 'tpuborphan');
    const others = await descriptor(OTHER, 'tpubothers');
    // Derived from ACCOUNT's descriptor, without owner or with ACCOUNT as owner: ACCOUNT's.
    await watch('bcrt1qderived', null, own);
    await watch('bcrt1qagreed', ACCOUNT, own);
    // Owner and descriptor disagree: the owner (proven by a signed spend) decides, the descriptor proves nothing.
    await watch('bcrt1qdisputed', OTHER, own);
    await watch('bcrt1qproven', ACCOUNT, others);
    // No descriptor: the owner decides, also against a request of another account.
    await watch('bcrt1qowned', ACCOUNT);
    await request(OTHER, 'bcrt1qowned');
    // No owner and no descriptor: the account that asked for it may spend from it (and claims it when it does).
    await watch('bcrt1qasked', null);
    await request(ACCOUNT, 'bcrt1qasked');
    await watch('bcrt1qnobody', null);
    // Derived from a descriptor without account, and no owner: nobody's.
    await watch('bcrt1qorphan', null, orphan);
    // The watch row names an account that neither owns nor asked for it (the row was added after an expiry).
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status")
       VALUES ($1, 'bcrt1qwatchonly', $2, 'synced')`,
      [REGTEST, ACCOUNT],
    );
    const all = [
      'bcrt1qagreed',
      'bcrt1qasked',
      'bcrt1qderived',
      'bcrt1qdisputed',
      'bcrt1qnobody',
      'bcrt1qorphan',
      'bcrt1qowned',
      'bcrt1qproven',
      'bcrt1qunknown',
      'bcrt1qwatchonly',
    ];
    await expect(store.foreignAddresses(REGTEST, ACCOUNT, all)).resolves.toEqual([
      'bcrt1qdisputed',
      'bcrt1qnobody',
      'bcrt1qorphan',
      'bcrt1qunknown',
      'bcrt1qwatchonly',
    ]);
    await expect(store.foreignAddresses(REGTEST, OTHER, all)).resolves.toEqual(
      all.filter((address) => address !== 'bcrt1qdisputed'),
    );
    await expect(store.foreignAddresses('BitcoinTestnet4', ACCOUNT, ['bcrt1qowned'])).resolves.toEqual(['bcrt1qowned']);
    await expect(
      store.foreignAddresses(REGTEST, ACCOUNT, ['bcrt1qderived', 'bcrt1qowned', 'bcrt1qasked']),
    ).resolves.toEqual([]);
  });

  it('reads the derivation of the account’s own descriptor addresses for a hardware wallet', async () => {
    const descriptor = async (account: string, key: string) =>
      (
        await owner.query(
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
           VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}) RETURNING "id", "descriptor"`,
          [REGTEST, account, `wpkh([0badf00d/84h/1h/0h]${key}/<0;1>/*)`],
        )
      )[0] as { id: string; descriptor: string };
    const watch = (address: string, id: string | null, chain: number | null, index: number | null, chainId = REGTEST) =>
      owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
           "status") VALUES ($1, $2, $3, $4, $5, 'synced')`,
        [chainId, address, id, chain, index],
      );
    const own = await descriptor(ACCOUNT, 'tpubown');
    const others = await descriptor(OTHER, 'tpubothers');
    await watch('bcrt1qreceive', own.id, 0, 0);
    await watch('bcrt1qchange', own.id, 1, 3);
    // Claimed by the account itself: still its own.
    await watch('bcrt1qclaimed', own.id, 0, 1);
    await owner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
      [REGTEST, 'bcrt1qclaimed', ACCOUNT],
    );
    // Derived from the account's descriptor, but another account proved it holds the key: not the account's.
    await watch('bcrt1qdisputed', own.id, 0, 2);
    await owner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, $2, $3)`,
      [REGTEST, 'bcrt1qdisputed', OTHER],
    );
    // Another account's descriptor, an address without descriptor, and one of another blockchain.
    await watch('bcrt1qtheirs', others.id, 0, 0);
    await watch('bcrt1qloose', null, null, null);
    await watch('bcrt1qreceive', own.id, 0, 9, 'BitcoinTestnet4');
    const asked = ['bcrt1qreceive', 'bcrt1qchange', 'bcrt1qclaimed', 'bcrt1qdisputed', 'bcrt1qtheirs', 'bcrt1qloose'];
    const rows = await store.underSpendLock(REGTEST, ACCOUNT, (tx) =>
      tx.derivations(ACCOUNT, [...asked, 'bcrt1qreceive', 'bcrt1qunknown']),
    );
    const registered = { descriptorId: own.id, descriptor: own.descriptor, publicKey: null, keyMissing: false };
    expect(rows).toEqual([
      { address: 'bcrt1qchange', ...registered, chain: 1, index: 3 },
      { address: 'bcrt1qclaimed', ...registered, chain: 0, index: 1 },
      { address: 'bcrt1qreceive', ...registered, chain: 0, index: 0 },
    ]);
    const theirs = await store.underSpendLock(REGTEST, OTHER, (tx) => tx.derivations(OTHER, asked));
    expect(theirs.map((row) => row.address)).toEqual(['bcrt1qtheirs']);
  });

  it('claims only addresses without owner and never replaces an owner', async () => {
    await store.underSpendLock(REGTEST, OTHER, (tx) => tx.claimOwnership(OTHER, ['bcrt1qtaken']));
    // A claim rolls back with the transaction it ran in.
    await expect(
      store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
        await tx.claimOwnership(ACCOUNT, ['bcrt1qfree']);
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    expect(await owner.query(`SELECT "address" FROM "btc_address_owner" ORDER BY "address"`)).toEqual([
      { address: 'bcrt1qtaken' },
    ]);
    await store.underSpendLock(REGTEST, ACCOUNT, (tx) =>
      tx.claimOwnership(ACCOUNT, ['bcrt1qtaken', 'bcrt1qfree', 'bcrt1qfree']),
    );
    expect(
      await owner.query(`SELECT "address", "wallet_account_id" FROM "btc_address_owner" ORDER BY "address"`),
    ).toEqual([
      { address: 'bcrt1qfree', wallet_account_id: ACCOUNT },
      { address: 'bcrt1qtaken', wallet_account_id: OTHER },
    ]);
  });

  it('lists the account’s outgoing transactions that are open or became final recently', async () => {
    const insert = (byte: string, account: string, status: string, updated: string, blockchain = REGTEST) =>
      owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "status", "updated_at", "created_at")
         VALUES ($1, $2, $3, '00', '[]', 1, 1, 'x', $4, ${updated}, ${updated})`,
        [blockchain, txid(byte), account, status],
      );
    await insert('a', ACCOUNT, 'queued', `now() - interval '30 days'`);
    await insert('b', ACCOUNT, 'broadcast', `now() - interval '20 days'`);
    await insert('c', ACCOUNT, 'confirmed', `now() - interval '1 day'`);
    await insert('d', ACCOUNT, 'confirmed', `now() - interval '10 days'`);
    await insert('e', OTHER, 'queued', 'now()');
    await insert('f', ACCOUNT, 'rejected', 'now()', 'BitcoinTestnet4');
    const rows = await store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 50, null);
    expect(rows.map((row) => [row.txid, row.status])).toEqual([
      [txid('c'), 'confirmed'],
      [txid('b'), 'broadcast'],
      [txid('a'), 'queued'],
    ]);
    expect(await store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 1, null)).toHaveLength(1);
  });

  it('reads a payment for its cancellation, with its newest replacement, and stores the replacement’s link', async () => {
    const insert = (byte: string, columns: Record<string, unknown>, account = ACCOUNT) => {
      const names = Object.keys(columns);
      return owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination"${names.map((name) => `, "${name}"`).join('')})
         VALUES ($1, $2, $3, 'ab', $4, 40000, 282, 'x'${names.map((_, index) => `, $${index + 5}`).join('')})`,
        [
          REGTEST,
          txid(byte),
          account,
          JSON.stringify([{ txid: txid('0'), vout: 0, value: 1_000, address: ADDRESS }]),
          ...Object.values(columns),
        ],
      );
    };
    const [payment] = await owner.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at")
       VALUES ($1, $2, $3, 'p', '[]', $4, 40000, 282, 2, now()) RETURNING "id"`,
      [
        ACCOUNT,
        REGTEST,
        txid('a'),
        JSON.stringify([
          { address: 'bcrt1qdestination', value: 40_000, kind: 'destination' },
          { address: 'bcrt1qchange', value: 59_718, kind: 'change' },
        ]),
      ],
    );
    await insert('a', { status: 'broadcast', prepare_id: payment.id });
    // The replacement that is out decides, also before a newer one the node refused.
    await insert('2', { status: 'broadcast', replaces_txid: txid('a'), created_at: new Date(Date.now() - 60_000) });
    await insert('1', { status: 'rejected', replaces_txid: txid('a'), last_error: 'insufficient fee' });
    await insert('b', { status: 'broadcast' }); // its change spent by a queued payment
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination") VALUES ($1, $2, $3, 'ab', $4, 1, 1, 'x')`,
      [REGTEST, txid('c'), ACCOUNT, JSON.stringify([{ txid: txid('b'), vout: 1, value: 1, address: ADDRESS }])],
    );
    await insert('d', { status: 'broadcast', multisig_descriptor_id: OTHER }); // a DFX Ultra payment

    const read = (byte: string, account = ACCOUNT) =>
      store.underSpendLock(REGTEST, account, (tx) => tx.lockOutgoing(txid(byte), account));
    expect(await read('a')).toEqual({
      txid: txid('a'),
      status: 'broadcast',
      rawHex: 'ab',
      inputs: [{ txid: txid('0'), vout: 0, value: 1_000, address: ADDRESS }],
      amount: '40000',
      fee: '282',
      replacesTxid: null,
      cancelStatus: 'broadcast',
      cancelStuck: false,
      cancelOutdated: false,
      cancelFee: '282',
      cancelRawHex: 'ab',
      stuckFee: null,
      stuckRawHex: null,
      hasDescendant: false,
      cancelPrepared: false,
      changeAddress: 'bcrt1qchange',
      // Feature bitcoinSpeedUp: the payment itself is its live version while it has no speed-up.
      replacementKind: null,
      prepareId: payment.id,
      destination: 'x',
      paymentRawHex: 'ab',
      currentTxid: txid('a'),
      currentStatus: 'broadcast',
      // Feature openCryptoPay: this service broadcasts it, no provider.
      handover: false,
    });
    expect(await read('2')).toMatchObject({ replacementKind: 'cancel' });
    expect(await read('b')).toMatchObject({ hasDescendant: true, cancelStatus: null, changeAddress: null });
    expect(await read('2')).toMatchObject({ replacesTxid: txid('a') });
    expect(await read('a', OTHER)).toBeUndefined();
    expect(await read('d')).toBeUndefined();

    const rows = await store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 50, null);
    expect(rows.find((row) => row.txid === txid('a'))).toMatchObject({
      replacesTxid: null,
      cancelTxid: txid('2'),
      cancelStatus: 'broadcast',
      cancelFee: '282',
      cancelAmount: '40000',
      cancelError: null,
      hasDescendant: false,
    });
    expect(rows.find((row) => row.txid === txid('b'))).toMatchObject({ cancelTxid: null, hasDescendant: true });

    // A prepared replacement keeps its link, and queuing it copies the link into the outbox.
    await store.underSpendLock(REGTEST, ACCOUNT, async (tx) => {
      const record = await tx.insertPrepared({
        walletAccountId: ACCOUNT,
        blockchain: REGTEST,
        txid: txid('e'),
        psbt: 'p',
        inputs: [{ txid: txid('0'), vout: 0, value: 1_000, address: ADDRESS }],
        outputs: [{ address: ADDRESS, value: 600, kind: 'destination' }],
        amount: 600,
        fee: 400,
        feeRate: 4,
        replacesTxid: txid('a'),
      });
      await tx.queue(outgoing({ txid: txid('e'), prepareId: record.id, amount: 600, fee: 400 }));
    });
    expect(
      await owner.query(`SELECT "replaces_txid" FROM "bitcoin_prepared_payment" WHERE "txid" = $1`, [txid('e')]),
    ).toEqual([{ replaces_txid: txid('a') }]);
    expect(
      await owner.query(`SELECT "replaces_txid" FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [txid('e')]),
    ).toEqual([{ replaces_txid: txid('a') }]);

    // One txid with a failed attempt and the same payment again, broadcast: the broadcast row decides, also when the
    // failed one is newer; without a broadcast row, the newest.
    await insert('7', { status: 'broadcast', created_at: new Date(Date.now() - 120_000) });
    await insert('7', { status: 'failed' });
    expect(await read('7')).toMatchObject({ status: 'broadcast' });
    await owner.query(
      `UPDATE "btc_outgoing_transaction" SET "status" = 'rejected' WHERE "txid" = $1 AND "status" = 'broadcast'`,
      [txid('7')],
    );
    expect(await read('7')).toMatchObject({ status: 'failed' });

    // A live prepared replacement that is not submitted counts, except the one named.
    const prepared = await store.underSpendLock(REGTEST, ACCOUNT, (tx) =>
      tx.insertPrepared({
        walletAccountId: ACCOUNT,
        blockchain: REGTEST,
        txid: txid('f'),
        psbt: 'p',
        inputs: [],
        outputs: [],
        amount: 1,
        fee: 1,
        feeRate: 1,
        replacesTxid: txid('b'),
      }),
    );
    expect(await read('b')).toMatchObject({ cancelPrepared: true });
    expect(
      await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.lockOutgoing(txid('b'), ACCOUNT, prepared.id)),
    ).toMatchObject({ cancelPrepared: false });
    // A new cancellation ends it; another account's or an ended one is not counted.
    expect(await store.underSpendLock(REGTEST, OTHER, (tx) => tx.endPreparedReplacements(txid('b'), OTHER))).toBe(0);
    expect(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.endPreparedReplacements(txid('b'), ACCOUNT))).toBe(
      1,
    );
    expect(await read('b')).toMatchObject({ cancelPrepared: false });
    expect(await store.underSpendLock(REGTEST, ACCOUNT, (tx) => tx.endPreparedReplacements(txid('b'), ACCOUNT))).toBe(
      0,
    );
  });

  it('refuses a replaces_txid that is no txid and lets the status be replaced', async () => {
    await expect(
      owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "replaces_txid") VALUES ($1, $2, $3, 'ab', '[]', 1, 1, 'x', 'nope')`,
        [REGTEST, txid('a'), ACCOUNT],
      ),
    ).rejects.toThrow(/CHK_btc_outgoing_transaction_replaces_txid/);
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status") VALUES ($1, $2, $3, 'ab', '[]', 1, 1, 'x', 'replaced')`,
      [REGTEST, txid('b'), ACCOUNT],
    );
    await expect(
      owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
           "fee", "destination", "status") VALUES ($1, $2, $3, 'ab', '[]', 1, 1, 'x', 'gone')`,
        [REGTEST, txid('c'), ACCOUNT],
      ),
    ).rejects.toThrow(/btc_outgoing_transaction_status_check/);
  });

  it('serializes the spend work of a blockchain', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = store.underSpendLock(REGTEST, ACCOUNT, async () => {
      order.push('first in');
      await held;
      order.push('first out');
    });
    const started: Promise<unknown>[] = [first];
    try {
      // No deadline of its own, and it ends with the test (test/support/poll.ts).
      await pollUntil(() => order.length > 0);
      const second = store.underSpendLock(REGTEST, null, async () => {
        order.push('second');
      });
      started.push(second);
      const otherChain = store.underSpendLock('BitcoinTestnet4', OTHER, async () => {
        order.push('other blockchain');
      });
      started.push(otherChain);
      await otherChain;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(order).toEqual(['first in', 'other blockchain']);
      release();
      await Promise.all([first, second]);
      expect(order).toEqual(['first in', 'other blockchain', 'first out', 'second']);
      expect(BITCOIN_SPEND_ADVISORY_LOCK).toBe(481201006);
    } finally {
      // A wait that ends with the test still lets the first holder go, so no spend lock stays held.
      release();
      await Promise.allSettled(started);
    }
  });

  it('sweeps every interval while the module runs, and logs a failed sweep', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const query = jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('down'));
    const timed = new BitcoinSendStore({ query } as unknown as DataSource);
    try {
      timed.onModuleInit();
      await jest.advanceTimersByTimeAsync(PREPARE_SWEEP_INTERVAL_MS);
      expect(query).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(PREPARE_SWEEP_INTERVAL_MS);
      expect(warn).toHaveBeenCalledWith('Sweeping ended prepared payments failed');
      timed.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(PREPARE_SWEEP_INTERVAL_MS);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      timed.onModuleDestroy();
      warn.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe('btc_outgoing_transaction grants', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  afterAll(() => source.destroy());

  const insert = `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
    "amount", "fee", "destination") VALUES ('BitcoinRegtest', '${txid('a')}', '${ACCOUNT}', '00', '[]', 1, 1, 'x')`;

  it('lets wallet-api queue and read, and only the sync service write the status', async () => {
    expect(await asRole(source, API_ROLE, insert)).toBe('ok');
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "btc_outgoing_transaction"')).toBe('ok');
    expect(await asRole(source, SYNC_ROLE, insert)).toContain('permission denied');
    await source.query(insert);
    for (const column of ['status', 'attempts', 'last_error', 'next_attempt_at']) {
      expect(await asRole(source, API_ROLE, `UPDATE "btc_outgoing_transaction" SET "${column}" = DEFAULT`)).toContain(
        'permission denied',
      );
    }
    expect(await asRole(source, SYNC_ROLE, `UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast'`)).toBe('ok');
    for (const column of ['raw_hex', 'inputs', 'txid', 'wallet_account_id']) {
      expect(
        await asRole(source, SYNC_ROLE, `UPDATE "btc_outgoing_transaction" SET "${column}" = "${column}"`),
      ).toContain('permission denied');
    }
    expect(await asRole(source, API_ROLE, 'DELETE FROM "btc_outgoing_transaction"')).toContain('permission denied');
    expect(await asRole(source, SYNC_ROLE, 'DELETE FROM "btc_outgoing_transaction"')).toContain('permission denied');
    expect(
      await asRole(
        source,
        API_ROLE,
        insert
          .replace(`'${txid('a')}'`, `'${txid('b')}'`)
          .replace('"destination")', '"destination", "status")')
          .replace("'x')", "'x', 'broadcast')"),
      ),
    ).toContain('permission denied');
  });

  it('checks the txid and the raw transaction', async () => {
    expect(await asRole(source, API_ROLE, insert.replace(`'${txid('a')}'`, "'xyz'"))).toContain(
      'CHK_btc_outgoing_transaction_txid',
    );
    expect(
      await asRole(source, API_ROLE, insert.replace(`'${txid('a')}'`, `'${txid('c')}'`).replace("'00'", "'0'")),
    ).toContain('CHK_btc_outgoing_transaction_raw_hex');
  });

  it('migrates down and up again', async () => {
    while ((await source.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'BitcoinOutgoing%'`)).length > 0) {
      await source.undoLastMigration();
    }
    expect(await source.query(`SELECT to_regclass('btc_outgoing_transaction') AS t`)).toEqual([{ t: null }]);
    await source.runMigrations();
    expect(await asRole(source, API_ROLE, 'SELECT * FROM "btc_outgoing_transaction"')).toBe('ok');
  });
});
