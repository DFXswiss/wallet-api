import { Client, QueryResultRow } from 'pg';
import { DataSource } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import {
  BroadcastOutcome,
  OUTGOING_CHANNEL,
  OutgoingStore,
  SUPERSEDED_ERROR,
} from '../../../src/sync/bitcoin/outgoing-store';
import { OUTGOING_CHANNEL as API_OUTGOING_CHANNEL } from '../../../src/bitcoin/bitcoin-send.store';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000b1';
const REGTEST = 'BitcoinRegtest';
const txid = (byte: string) => byte.repeat(64);

/** The database as the sync service's role sees it. */
function syncRoleDatabase(): SyncDatabase {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', '-c role=wallet_sync');
  return SyncDatabase.connect(url.toString(), new MemoryLogger());
}

describe('OutgoingStore (Postgres, role wallet_sync)', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let store: OutgoingStore;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncRoleDatabase();
    store = new OutgoingStore(db, REGTEST);
  });

  afterAll(async () => {
    await db?.close();
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query('DELETE FROM "btc_outgoing_transaction"');
    await source.query('DELETE FROM "btc_transaction"');
    await source.query('DELETE FROM "wallet_account"');
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  /** A row as wallet-api queues it, with the given status columns (written as the owner). */
  async function outgoing(byte: string, columns: Record<string, unknown> = {}, blockchain = REGTEST): Promise<void> {
    const names = Object.keys(columns);
    await source.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination"${names.map((name) => `, "${name}"`).join('')})
       VALUES ($1, $2, $3, $4, '[]', 1000, 100, 'bcrt1qdestination'${names.map((_, index) => `, $${index + 5}`).join('')})`,
      [blockchain, txid(byte), ACCOUNT, `${byte}${byte}00`, ...Object.values(columns)],
    );
  }

  async function chain(
    byte: string,
    status: string,
    height: number | null,
    syncedAt = 'now()',
    blockchain = REGTEST,
  ): Promise<void> {
    await source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_hash", "block_time", "vsize",
         "status", "synced_at")
       VALUES ($1, $2, '00', $3, $4, $5, 100, $6, ${syncedAt})`,
      [
        blockchain,
        txid(byte),
        height,
        height === null ? null : 'f'.repeat(64),
        height === null ? null : new Date('2026-12-01T12:00:00Z'),
        status,
      ],
    );
  }

  const row = async (byte: string) =>
    (await source.query(`SELECT * FROM "btc_outgoing_transaction" WHERE "txid" = $1`, [txid(byte)]))[0];

  it('marks a payment replaced once its cancelling replacement is in a block, and back after a reorg', async () => {
    await outgoing('a', { status: 'broadcast' }); // replaced by '1', in a block
    await outgoing('1', { replaces_txid: txid('a') });
    await outgoing('b', { status: 'broadcast' }); // its replacement '2' only in the mempool
    await outgoing('2', { replaces_txid: txid('b') });
    await outgoing('c', { status: 'replaced' }); // its replacement '3' left the block
    await outgoing('3', { status: 'confirmed', block_height: 101, replaces_txid: txid('c') });
    await outgoing('d', { status: 'broadcast' }); // in a block itself before its replacement '4'
    await outgoing('4', { status: 'rejected', replaces_txid: txid('d') });
    await chain('a', 'dropped', null);
    await chain('1', 'confirmed', 102);
    await chain('b', 'dropped', null);
    await chain('2', 'mempool', null);
    await chain('c', 'mempool', null); // a stale view of the payment does not take `replaced` away
    await chain('3', 'dropped', null);
    await chain('d', 'confirmed', 102);

    await expect(store.followChain(600_000)).resolves.toEqual({
      confirmed: [txid('1'), txid('d')],
      seen: [txid('2')],
      unconfirmed: [txid('3')],
      // Seen dropped since their last attempt; sendNext leaves them alone while their replacement is out (below).
      dropped: [txid('a'), txid('b')],
      replaced: [txid('a')],
      unreplaced: [txid('c')],
      superseded: [],
    });
    expect(await row('a')).toMatchObject({ status: 'replaced', last_error: null });
    expect(await row('b')).toMatchObject({ status: 'broadcast' });
    expect(await row('c')).toMatchObject({ status: 'broadcast' });
    expect((await row('c')).next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await row('d')).toMatchObject({ status: 'confirmed' });
    // A second run changes nothing: `replaced` stays while the replacement is in a block.
    await expect(store.followChain(600_000)).resolves.toMatchObject({ replaced: [], unreplaced: [] });
  });

  it('does not send a payment again while its replacement is in the mempool or in a block', async () => {
    const sent: string[] = [];
    const send = async (due: { txid: string }): Promise<BroadcastOutcome> => {
      sent.push(due.txid);
      return { kind: 'broadcast', nextAttemptMs: 600_000 };
    };
    await outgoing('a', { status: 'broadcast' });
    await outgoing('1', {
      status: 'broadcast',
      next_attempt_at: new Date(Date.now() + 3_600_000),
      replaces_txid: txid('a'),
    });
    await outgoing('b', { status: 'broadcast' });
    await outgoing('2', { status: 'confirmed', replaces_txid: txid('b') });
    await outgoing('c', { status: 'broadcast' }); // its replacement failed: sent again
    await outgoing('3', { status: 'rejected', replaces_txid: txid('c') });
    while (await store.sendNext(send)) {
      // all due rows
    }
    expect(sent).toEqual([txid('c')]);
  });

  // Feature bitcoinSpeedUp: the versions of a payment are the payment and every row whose replaces_txid is the payment;
  // a newer version (queued later) in a block replaces every older one, never a newer one.
  it('marks every older version of a payment replaced once a newer one is in a block, never a newer one', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    // Payment 'a', speed-up '1', speed-up '2' (in a block), cancellation '3' queued after it (refused by the node).
    await outgoing('a', { status: 'broadcast', created_at: at(400) });
    await outgoing('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(300),
    });
    await outgoing('2', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(200),
    });
    await outgoing('3', { status: 'broadcast', replaces_txid: txid('a'), created_at: at(100) });
    // Payment 'b' itself is in a block; its speed-up '4' is newer and is not replaced by it.
    await outgoing('b', { status: 'broadcast', created_at: at(400) });
    await outgoing('4', {
      status: 'broadcast',
      replaces_txid: txid('b'),
      replacement_kind: 'speedUp',
      created_at: at(300),
    });
    await chain('a', 'dropped', null);
    await chain('1', 'dropped', null);
    await chain('2', 'confirmed', 102);
    await chain('3', 'dropped', null);
    await chain('b', 'confirmed', 102);
    await chain('4', 'dropped', null);

    await expect(store.followChain(600_000)).resolves.toMatchObject({
      confirmed: [txid('2'), txid('b')],
      replaced: [txid('1'), txid('a')],
      // The newer versions conflict with the version in a block: rejected at once, without asking the node.
      superseded: [txid('3'), txid('4')],
    });
    expect(await row('a')).toMatchObject({ status: 'replaced' });
    expect(await row('1')).toMatchObject({ status: 'replaced' });
    expect(await row('2')).toMatchObject({ status: 'confirmed' });
    expect(await row('3')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR, attempts: 0 });
    expect(await row('4')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
    expect(await row('b')).toMatchObject({ status: 'confirmed' });

    // Nothing is sent again: no version older than one in a block, and no newer one.
    const sent: string[] = [];
    while (
      await store.sendNext(async (due) => {
        sent.push(due.txid);
        return { kind: 'broadcast', nextAttemptMs: 600_000 };
      })
    ) {
      // all due rows
    }
    expect(sent).toEqual([]);
    await expect(store.followChain(600_000)).resolves.toMatchObject({ replaced: [], superseded: [] });
  });

  // A miner may take an older speed-up while a newer one is out; the newer one can never be in a block.
  it('ends every newer version rejected once an older speed-up is in a block, and only on its own blockchain', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    const speedUp = (payment: string, seconds: number, status = 'broadcast') => ({
      status,
      replaces_txid: txid(payment),
      replacement_kind: 'speedUp',
      created_at: at(seconds),
    });
    // Payment 'a' with speed-ups '1', '2' (in a block), '3' (queued after it, not sent yet) and '4' out.
    await outgoing('a', { status: 'broadcast', created_at: at(500) });
    await outgoing('1', speedUp('a', 400));
    await outgoing('2', speedUp('a', 300));
    await outgoing('3', speedUp('a', 200, 'queued'));
    await outgoing('4', speedUp('a', 100));
    // Payment 'b' with speed-ups '5' (in a block) and '6' (the node refused it already): '6' keeps its reason.
    await outgoing('b', { status: 'broadcast', created_at: at(500) });
    await outgoing('5', speedUp('b', 400));
    await outgoing('6', { ...speedUp('b', 300, 'rejected'), last_error: 'insufficient fee' });
    // Payment 'c' whose speed-up '7' is out while its older speed-up of another blockchain is in a block there.
    await outgoing('c', { status: 'broadcast', created_at: at(500) });
    await outgoing('7', speedUp('c', 300));
    await outgoing('8', speedUp('c', 400), 'BitcoinTestnet4');
    // Payment 'd' whose cancellation '9' is in a block while a speed-up 'e' queued after it is out (read consistently,
    // although the routes queue no speed-up after a pending cancellation).
    await outgoing('d', { status: 'broadcast', created_at: at(500) });
    await outgoing('9', { status: 'broadcast', replaces_txid: txid('d'), created_at: at(400) });
    await outgoing('e', speedUp('d', 300));
    await chain('9', 'confirmed', 102);
    await chain('a', 'dropped', null);
    await chain('1', 'dropped', null);
    await chain('2', 'confirmed', 102);
    await chain('4', 'dropped', null);
    await chain('b', 'dropped', null);
    await chain('5', 'confirmed', 102);
    await source.query(
      `UPDATE "btc_outgoing_transaction" SET "status" = 'confirmed', "block_height" = 102 WHERE "txid" = $1`,
      [txid('8')],
    );

    await expect(store.followChain(600_000)).resolves.toMatchObject({
      confirmed: [txid('2'), txid('5'), txid('9')],
      replaced: [txid('1'), txid('a'), txid('b'), txid('d')],
      superseded: [txid('3'), txid('4'), txid('e')],
    });
    expect(await row('3')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
    expect(await row('4')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
    expect(await row('6')).toMatchObject({ status: 'rejected', last_error: 'insufficient fee' });
    expect(await row('7')).toMatchObject({ status: 'broadcast' });
  });

  it('ends a superseded speed-up the chain still lists in the mempool once, without flapping in later runs', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    // Payment 'a' in a block, its speed-up '1' still listed in the mempool by the chain sync (until it learns that the
    // node dropped it). A speed-up '2' of payment 'b', the node refused it, is in the mempool after all: `seen` takes it.
    await outgoing('a', { status: 'broadcast', created_at: at(300) });
    await outgoing('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(200),
    });
    await outgoing('b', { status: 'broadcast', created_at: at(300) });
    await outgoing('2', {
      status: 'rejected',
      replaces_txid: txid('b'),
      replacement_kind: 'speedUp',
      created_at: at(200),
    });
    await chain('a', 'confirmed', 102);
    await chain('1', 'mempool', null);
    await chain('b', 'dropped', null);
    await chain('2', 'mempool', null);
    const listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    const events: string[] = [];
    listen.on('notification', (message) => events.push(message.payload ?? ''));
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    try {
      const runs = [];
      for (let run = 0; run < 3; run++) {
        runs.push(await store.followChain(600_000));
        expect(await row('1')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
      }
      expect(runs.map((run) => [run.seen, run.superseded])).toEqual([
        [[txid('2')], [txid('1')]],
        [[], []],
        [[], []],
      ]);
      expect(await row('2')).toMatchObject({ status: 'broadcast' });
      // One notification per run that changed a row the wallet shows (Postgres folds equal ones of a transaction): the
      // first run only, none for the two after it.
      await listen.query('SELECT 1');
      expect(events).toEqual([`${ACCOUNT}:chain`]);
    } finally {
      await listen.end();
    }
  });

  // `seen` leaves out only a row the `superseded` step ended (its `last_error` SUPERSEDED_ERROR). A superseded speed-up
  // the node refused with another reason, which the chain sync lists in the mempool, goes through `seen` and is ended
  // with SUPERSEDED_ERROR in the first run; after every run it is `rejected` with that error, and from the second run
  // on no step changes it.
  it('ends a superseded speed-up the node refused with another reason, then leaves it as it is', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'broadcast', created_at: at(300) });
    await outgoing('1', {
      status: 'rejected',
      last_error: 'bad-txns-inputs-missingorspent',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(200),
    });
    await chain('a', 'confirmed', 102);
    await chain('1', 'mempool', null);
    const runs = [];
    for (let run = 0; run < 3; run++) {
      runs.push(await store.followChain(600_000));
      // The state after every run.
      expect(await row('1')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
    }
    // The first run ends it; the later ones change nothing (the row is now one the `superseded` step ended).
    expect(runs.map((run) => [run.seen, run.superseded])).toEqual([
      [[txid('1')], [txid('1')]],
      [[], []],
      [[], []],
    ]);
  });

  /**
   * An OutgoingStore whose `followChain` runs `between` right after its statement number `after` (1 `confirmed`, 2
   * `seen`, 3 `unconfirmed`, 4 `dropped`, 5 `replaced`, 6 `unreplaced`, 7 `superseded`), in its first run only, on
   * another connection that commits at once: under READ COMMITTED the chain sync and wallet-api commit between the
   * statements of the run, and each later statement sees what they wrote.
   */
  function interleaved(after: number, between: () => Promise<unknown>): OutgoingStore {
    let done = false;
    const wrapped = {
      query: db.query.bind(db),
      transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
        db.transaction((tx) => {
          let statements = 0;
          const counted: Queryable = {
            query: async <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => {
              const rows = await tx.query<R>(sql, params);
              statements++;
              if (!done && statements === after) {
                done = true;
                await between();
              }
              return rows;
            },
          };
          return work(counted);
        }),
    };
    return new OutgoingStore(wrapped, REGTEST);
  }
  /** Status, height and error of every outbox row of `byte`'s txid, oldest first. */
  const versionsOf = async (byte: string) =>
    (
      await source.query(
        `SELECT "status", "block_height", "last_error" FROM "btc_outgoing_transaction" WHERE "txid" = $1
         ORDER BY "created_at", "id"`,
        [txid(byte)],
      )
    ).map((entry: { status: string; block_height: number | null; last_error: string | null }) => [
      entry.status,
      entry.block_height,
      entry.last_error,
    ]);

  // The guard asks for the superseding version `confirmed` in the outbox, not only in a block of the chain sync: the
  // chain sync may store that block between the `confirmed` and the `seen` statement of a run, so the outbox does not
  // say it yet. Then `seen` takes the row, and the next run's `superseded` ends it.
  it('takes a version ended as superseded through seen while the version that supersedes it is confirmed only in the chain', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'confirmed', block_height: 102, created_at: at(300) });
    for (const [byte, kind, age] of [
      ['b', 'speedUp', 250],
      ['c', 'cancel', 200],
    ] as const) {
      await outgoing(byte, {
        status: 'rejected',
        last_error: SUPERSEDED_ERROR,
        replaces_txid: txid('a'),
        replacement_kind: kind,
        created_at: at(age),
      });
    }
    for (const byte of ['a', 'b', 'c']) {
      await chain(byte, 'mempool', null);
    }
    const racing = interleaved(1, () =>
      source.query(
        `UPDATE "btc_transaction" SET "status" = 'confirmed', "block_height" = 103 WHERE "blockchain" = $1 AND "txid" = $2`,
        [REGTEST, txid('b')],
      ),
    );
    const first = await racing.followChain(600_000);
    expect([first.seen, first.superseded]).toEqual([[txid('a'), txid('c')], []]);
    expect([await row('a'), await row('b'), await row('c')].map((entry) => [entry.status, entry.last_error])).toEqual([
      ['broadcast', null],
      ['rejected', SUPERSEDED_ERROR],
      ['broadcast', null],
    ]);
    const second = await racing.followChain(600_000);
    expect([second.confirmed, second.replaced, second.superseded]).toEqual([[txid('b')], [txid('a')], [txid('c')]]);
    expect([await row('a'), await row('b'), await row('c')].map((entry) => [entry.status, entry.last_error])).toEqual([
      ['replaced', null],
      ['confirmed', null],
      ['rejected', SUPERSEDED_ERROR],
    ]);
  });

  // `last_error` alone does not mark a row the `superseded` step ended: `sendNext` writes the node's message verbatim,
  // so a queued row may carry the same text. Such a row is not `rejected`, and `seen` takes it.
  it('takes a queued version through seen whose last error reads like the superseded one', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'confirmed', block_height: 102, created_at: at(300) });
    await outgoing('c', {
      status: 'queued',
      last_error: SUPERSEDED_ERROR,
      replaces_txid: txid('a'),
      created_at: at(200),
    });
    await chain('a', 'confirmed', 102);
    await chain('c', 'mempool', null);
    const run = await store.followChain(600_000);
    expect([run.seen, run.superseded]).toEqual([[txid('c')], [txid('c')]]);
    expect(await row('c')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
    expect((await row('c')).broadcast_at).not.toBeNull();
  });

  // The outbox may hold a transaction twice (two prepared payments, one signed transaction), and wallet-api may queue
  // the second row between the statements of a run: `superseded` never ends a row for a confirmed row of its own txid
  // (that transaction is in a block); the next run's `confirmed` step confirms it.
  it('does not end a version as superseded by a confirmed row of the same txid queued during the run', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'replaced', created_at: at(300) });
    await outgoing('1', {
      status: 'confirmed',
      block_height: 101,
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(200),
    });
    await chain('a', 'dropped', null);
    await chain('1', 'confirmed', 101);
    const racing = interleaved(6, () =>
      outgoing('1', { status: 'queued', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: at(100) }),
    );
    expect((await racing.followChain(600_000)).superseded).toEqual([]);
    expect(await versionsOf('1')).toEqual([
      ['confirmed', 101, null],
      ['queued', null, null],
    ]);
    expect((await racing.followChain(600_000)).confirmed).toEqual([txid('1')]);
    expect(await versionsOf('1')).toEqual([
      ['confirmed', 101, null],
      ['confirmed', 101, null],
    ]);
  });

  // `superseded` ends a version only for an OLDER version in a block; a newer one in a block makes it `replaced`. A row
  // wallet-api queues during a run carries the start of its own transaction as `created_at`, which may be before a
  // version that is in a block: that row is not ended as superseded, and the next run's `replaced` step takes it.
  it('does not end a version as superseded by a newer version in a block when it is queued during the run', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'replaced', created_at: at(300) });
    await outgoing('2', {
      status: 'confirmed',
      block_height: 101,
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(200),
    });
    await chain('a', 'dropped', null);
    await chain('2', 'confirmed', 101);
    const racing = interleaved(6, () =>
      outgoing('1', { status: 'queued', replaces_txid: txid('a'), replacement_kind: 'speedUp', created_at: at(250) }),
    );
    expect((await racing.followChain(600_000)).superseded).toEqual([]);
    expect(await row('1')).toMatchObject({ status: 'queued', last_error: null });
    expect((await racing.followChain(600_000)).replaced).toEqual([txid('1')]);
    expect(await row('1')).toMatchObject({ status: 'replaced', last_error: null });
  });

  // A `rejected` row without `last_error` is not one the `superseded` step ended: `seen` takes it, and `superseded` ends
  // it with SUPERSEDED_ERROR in the first run; the guard compares the nullable `last_error` null-safely.
  it('ends a superseded cancellation rejected without last_error, then leaves it as it is', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'replaced', created_at: at(300) });
    await outgoing('2', {
      status: 'confirmed',
      block_height: 102,
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(250),
    });
    await outgoing('3', {
      status: 'rejected',
      last_error: null,
      replaces_txid: txid('a'),
      replacement_kind: 'cancel',
      created_at: at(200),
    });
    await chain('2', 'confirmed', 102);
    await chain('3', 'mempool', null);
    const runs = [];
    for (let run = 0; run < 3; run++) {
      runs.push(await store.followChain(600_000));
      expect(await row('3')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
    }
    expect(runs.map((run) => [run.seen, run.superseded])).toEqual([
      [[txid('3')], [txid('3')]],
      [[], []],
      [[], []],
    ]);
  });

  // Whatever bitcoinSpeedUp says (a cancellation of the feature bitcoinCancel, src/config/environments/<env>.ts): a
  // cancellation whose payment got into a block first.
  it('ends a cancellation whose payment is in a block once, while the chain still lists it in the mempool', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'broadcast', created_at: at(300) });
    await outgoing('c', { status: 'broadcast', replaces_txid: txid('a'), created_at: at(200) });
    await chain('a', 'confirmed', 102);
    await chain('c', 'mempool', null);
    const listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    const events: string[] = [];
    listen.on('notification', (message) => events.push(message.payload ?? ''));
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    try {
      const runs = [];
      for (let run = 0; run < 3; run++) {
        runs.push(await store.followChain(600_000));
        expect(await row('c')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
        expect(await row('a')).toMatchObject({ status: 'confirmed' });
      }
      expect(runs.map((run) => [run.confirmed, run.seen, run.superseded])).toEqual([
        [[txid('a')], [], [txid('c')]],
        [[], [], []],
        [[], [], []],
      ]);
      // Its first broadcast time stays as it was: no later run sets it through `seen`.
      expect((await row('c')).broadcast_at).toBeNull();
      await listen.query('SELECT 1');
      expect(events).toEqual([`${ACCOUNT}:chain`]);
    } finally {
      await listen.end();
    }
  });

  // After a reorg (BitcoinStore.rollback lists every transaction of the removed blocks in the mempool), every version
  // ends where it would end without the guard of `seen`: the expected states after each of three runs.
  describe('versions after a reorg, in the states they end in without the guard of the seen step', () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    type State = [string, string, number | null, string | null];
    const states = async (bytes: string[]): Promise<State[]> =>
      Promise.all(
        bytes.map(async (byte) => {
          const entry = await row(byte);
          return [byte, entry.status, entry.block_height, entry.last_error] as State;
        }),
      );
    const threeRuns = async (bytes: string[]): Promise<State[][]> => {
      const runs: State[][] = [];
      for (let run = 0; run < 3; run++) {
        await store.followChain(600_000);
        runs.push(await states(bytes));
      }
      return runs;
    };
    const kinds = [
      ['cancellation', {}],
      ['speed-up', { replacement_kind: 'speedUp' }],
    ] as const;

    it.each(kinds)(
      'ends a %s confirmed before a reorg that put the payment into the new block',
      async (_kind, kind) => {
        // The replacement was in block 101; the reorg put the payment into block 102 and the replacement back into the
        // mempool. Expected: the payment confirmed@102, the replacement rejected as superseded.
        await outgoing('a', { status: 'replaced', created_at: at(300) });
        await outgoing('c', {
          ...kind,
          status: 'confirmed',
          block_height: 101,
          replaces_txid: txid('a'),
          created_at: at(200),
        });
        await chain('a', 'confirmed', 102);
        await chain('c', 'mempool', null);
        const end: State[] = [
          ['a', 'confirmed', 102, null],
          ['c', 'rejected', null, SUPERSEDED_ERROR],
        ];
        expect(await threeRuns(['a', 'c'])).toEqual([end, end, end]);
      },
    );

    it.each(kinds)(
      'ends a newer %s confirmed before a reorg that put an older version into the new block',
      async (_kind, kind) => {
        // Speed-up 1 (older) and the replacement 2 (newer, in block 101); the reorg put 1 into block 102. Expected: 1
        // confirmed@102, 2 rejected as superseded, the payment stays replaced.
        await outgoing('a', { status: 'replaced', created_at: at(300) });
        await outgoing('1', {
          status: 'replaced',
          replaces_txid: txid('a'),
          replacement_kind: 'speedUp',
          created_at: at(250),
        });
        await outgoing('2', {
          ...kind,
          status: 'confirmed',
          block_height: 101,
          replaces_txid: txid('a'),
          created_at: at(200),
        });
        await chain('a', 'dropped', null);
        await chain('1', 'confirmed', 102);
        await chain('2', 'mempool', null);
        const end: State[] = [
          ['a', 'replaced', null, null],
          ['1', 'confirmed', 102, null],
          ['2', 'rejected', null, SUPERSEDED_ERROR],
        ];
        expect(await threeRuns(['a', '1', '2'])).toEqual([end, end, end]);
      },
    );

    it.each(kinds)('ends a failed %s the chain lists in the mempool as superseded', async (_kind, kind) => {
      // Expected: seen takes it to broadcast, superseded ends it rejected in the same run.
      await outgoing('a', { status: 'broadcast', created_at: at(300) });
      await outgoing('c', {
        ...kind,
        status: 'failed',
        last_error: 'gave up',
        replaces_txid: txid('a'),
        created_at: at(200),
      });
      await chain('a', 'confirmed', 102);
      await chain('c', 'mempool', null);
      const end: State[] = [
        ['a', 'confirmed', 102, null],
        ['c', 'rejected', null, SUPERSEDED_ERROR],
      ];
      expect(await threeRuns(['a', 'c'])).toEqual([end, end, end]);
    });

    it.each(kinds)(
      'sends a %s ended as superseded again in the same run once a reorg took the payment out of its block',
      async (_kind, kind) => {
        // The payment was in block 102 and the replacement ended as superseded; the rollback lists both in the mempool.
        // Expected: both broadcast in the first run, and so they stay.
        await outgoing('a', { status: 'confirmed', block_height: 102, created_at: at(300) });
        await outgoing('c', {
          ...kind,
          status: 'rejected',
          last_error: SUPERSEDED_ERROR,
          replaces_txid: txid('a'),
          created_at: at(200),
        });
        await chain('a', 'mempool', null);
        await chain('c', 'mempool', null);
        const end: State[] = [
          ['a', 'broadcast', null, null],
          ['c', 'broadcast', null, null],
        ];
        expect(await threeRuns(['a', 'c'])).toEqual([end, end, end]);
      },
    );

    it.each(kinds)(
      'sends a %s ended as superseded again once a reorg took the payment out, beside other transactions in blocks',
      async (_kind, kind) => {
        // As above, while another transaction ('f', no row of the outbox) is in a block: the guard of `seen` asks for the
        // superseding version itself in a block. Expected: both broadcast in the first run, and so they stay.
        await outgoing('a', { status: 'confirmed', block_height: 102, created_at: at(300) });
        await outgoing('c', {
          ...kind,
          status: 'rejected',
          last_error: SUPERSEDED_ERROR,
          replaces_txid: txid('a'),
          created_at: at(200),
        });
        await chain('a', 'mempool', null);
        await chain('c', 'mempool', null);
        await chain('f', 'confirmed', 101);
        const end: State[] = [
          ['a', 'broadcast', null, null],
          ['c', 'broadcast', null, null],
        ];
        expect(await threeRuns(['a', 'c'])).toEqual([end, end, end]);
      },
    );

    it.each(kinds)(
      'sends a %s ended as superseded again once a reorg took the payment out, beside an older payment in a block',
      async (_kind, kind) => {
        // As above, while an unrelated older payment 'e' is in block 100, in the outbox and in the chain: the guard of
        // `seen` asks for a version of the same payment in a block. Expected: 'a' and 'c' broadcast in the first run,
        // and so they stay; 'e' stays confirmed@100.
        await outgoing('e', { status: 'confirmed', block_height: 100, created_at: at(400) });
        await outgoing('a', { status: 'confirmed', block_height: 102, created_at: at(300) });
        await outgoing('c', {
          ...kind,
          status: 'rejected',
          last_error: SUPERSEDED_ERROR,
          replaces_txid: txid('a'),
          created_at: at(200),
        });
        await chain('e', 'confirmed', 100);
        await chain('a', 'mempool', null);
        await chain('c', 'mempool', null);
        const end: State[] = [
          ['e', 'confirmed', 100, null],
          ['a', 'broadcast', null, null],
          ['c', 'broadcast', null, null],
        ];
        expect(await threeRuns(['e', 'a', 'c'])).toEqual([end, end, end]);
      },
    );

    it.each(kinds)(
      'ends a %s ended as superseded replaced once a reorg put a newer version into the new block',
      async (_kind, kind) => {
        // Speed-up 1 was in block 101, so the newer versions 2 and 3 ended as superseded. The reorg took 1 out (the
        // chain sync lists it and 2 in the mempool) and put 3 into block 102. Expected: 3 confirmed@102, 1 and 2 replaced
        // by it, the payment stays replaced.
        await outgoing('a', { status: 'replaced', created_at: at(400) });
        await outgoing('1', {
          status: 'confirmed',
          block_height: 101,
          replaces_txid: txid('a'),
          replacement_kind: 'speedUp',
          created_at: at(300),
        });
        await outgoing('2', {
          ...kind,
          status: 'rejected',
          last_error: SUPERSEDED_ERROR,
          replaces_txid: txid('a'),
          created_at: at(200),
        });
        await outgoing('3', {
          status: 'rejected',
          last_error: SUPERSEDED_ERROR,
          replaces_txid: txid('a'),
          replacement_kind: 'speedUp',
          created_at: at(100),
        });
        await chain('a', 'dropped', null);
        await chain('1', 'mempool', null);
        await chain('2', 'mempool', null);
        await chain('3', 'confirmed', 102);
        const end: State[] = [
          ['a', 'replaced', null, null],
          ['1', 'replaced', null, null],
          ['2', 'replaced', null, null],
          ['3', 'confirmed', 102, null],
        ];
        expect(await threeRuns(['a', '1', '2', '3'])).toEqual([end, end, end]);
      },
    );
  });

  // The guard of `seen` holds for a version ended by an older speed-up in a block as well, not only by the payment: such
  // a version the chain sync still lists in the mempool is left as it is: neither `seen` nor `superseded` takes it, and
  // its state is the same after every run.
  it('leaves a version ended as superseded by an older speed-up in a block as it is', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a', { status: 'replaced', created_at: at(300) });
    await outgoing('1', {
      status: 'confirmed',
      block_height: 102,
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(250),
    });
    await outgoing('2', {
      status: 'rejected',
      last_error: SUPERSEDED_ERROR,
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(200),
    });
    await chain('a', 'dropped', null);
    await chain('1', 'confirmed', 102);
    await chain('2', 'mempool', null);
    for (let run = 0; run < 3; run++) {
      expect(await store.followChain(600_000)).toMatchObject({ confirmed: [], seen: [], superseded: [] });
      expect(await row('2')).toMatchObject({ status: 'rejected', last_error: SUPERSEDED_ERROR });
      expect(await row('1')).toMatchObject({ status: 'confirmed', block_height: 102 });
      expect(await row('a')).toMatchObject({ status: 'replaced' });
    }
  });

  // `seen` and its guard read only the outbox and the chain sync of their own blockchain, as every step of followChain:
  // a version on another blockchain, or the same txid in a block of another blockchain, changes nothing here (each
  // pinned with the states it ends in without the guard).
  it('reads only its own blockchain in seen and in the guard of seen', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    const TESTNET = 'BitcoinTestnet4';
    // Payment 'a' whose speed-up '2' ended as superseded; its older speed-up '8' of another blockchain is in a block
    // there.
    await outgoing('a', { status: 'broadcast', created_at: at(500) });
    await outgoing(
      '8',
      { status: 'confirmed', block_height: 102, replaces_txid: txid('a'), created_at: at(400) },
      TESTNET,
    );
    await outgoing('2', {
      status: 'rejected',
      last_error: SUPERSEDED_ERROR,
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(300),
    });
    await chain('a', 'dropped', null);
    await chain('2', 'mempool', null);
    await chain('8', 'confirmed', 102, 'now()', TESTNET);
    // Payment 'b' whose older speed-up '3' a reorg took out of its block here, while the same txid is in a block of
    // another blockchain; its newer speed-up '4' ended as superseded.
    await outgoing('b', { status: 'replaced', created_at: at(500) });
    await outgoing('3', {
      status: 'confirmed',
      block_height: 101,
      replaces_txid: txid('b'),
      replacement_kind: 'speedUp',
      created_at: at(400),
    });
    await outgoing('4', {
      status: 'rejected',
      last_error: SUPERSEDED_ERROR,
      replaces_txid: txid('b'),
      replacement_kind: 'speedUp',
      created_at: at(300),
    });
    await chain('b', 'dropped', null);
    await chain('3', 'mempool', null);
    await chain('4', 'mempool', null);
    await chain('3', 'confirmed', 101, 'now()', TESTNET);
    // A failed payment 'f' the chain sync of another blockchain lists in the mempool.
    await outgoing('f', { status: 'failed', last_error: 'gave up', created_at: at(500) });
    await chain('f', 'mempool', null, 'now()', TESTNET);
    const states = async () =>
      Promise.all(
        ['a', '2', 'b', '3', '4', 'f'].map(async (byte) => {
          const entry = await row(byte);
          return [byte, entry.status, entry.last_error];
        }),
      );
    // Expected: '2' and the versions of 'b' are taken back to broadcast, 'f' keeps its state; so they stay.
    const end = [
      ['a', 'broadcast', null],
      ['2', 'broadcast', null],
      ['b', 'broadcast', null],
      ['3', 'broadcast', null],
      ['4', 'broadcast', null],
      ['f', 'failed', 'gave up'],
    ];
    for (let run = 0; run < 3; run++) {
      await store.followChain(600_000);
      expect([run, await states()]).toEqual([run, end]);
    }
  });

  it('does not send an older version while a newer one is out, and sends it again once the newer one failed', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    const sent: string[] = [];
    const send = async (due: { txid: string }): Promise<BroadcastOutcome> => {
      sent.push(due.txid);
      return { kind: 'broadcast', nextAttemptMs: 600_000 };
    };
    // 'a' with its live speed-up '1' (out) and a newer speed-up '2' the node refused.
    await outgoing('a', { status: 'broadcast', created_at: at(300) });
    await outgoing('1', {
      status: 'broadcast',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      next_attempt_at: new Date(Date.now() + 3_600_000),
      created_at: at(200),
    });
    await outgoing('2', {
      status: 'rejected',
      replaces_txid: txid('a'),
      replacement_kind: 'speedUp',
      created_at: at(100),
    });
    while (await store.sendNext(send)) {
      // all due rows
    }
    expect(sent).toEqual([]);
    // The live speed-up failed: the payment is sent again.
    await source.query(`UPDATE "btc_outgoing_transaction" SET "status" = 'failed' WHERE "txid" = $1`, [txid('1')]);
    while (await store.sendNext(send)) {
      // all due rows
    }
    expect(sent).toEqual([txid('a')]);
  });

  it('uses the channel wallet-api notifies', () => {
    expect(OUTGOING_CHANNEL).toBe(API_OUTGOING_CHANNEL);
  });

  it('follows confirmations, the mempool, reorgs, and drops of the chain sync', async () => {
    await outgoing('a'); // queued, now in a block
    await outgoing('b', { status: 'rejected', last_error: 'txn-mempool-conflict' }); // in a block after all
    await outgoing('c'); // queued, in the mempool
    await outgoing('d', { status: 'confirmed', block_height: 101, confirmed_at: new Date() }); // back in the mempool
    await outgoing('e', { status: 'confirmed', block_height: 101, confirmed_at: new Date() }); // in no block any more
    await outgoing('f', { status: 'confirmed', block_height: 101, confirmed_at: new Date() }); // in another block
    await outgoing('1', {
      status: 'broadcast',
      next_attempt_at: new Date(Date.now() + 3_600_000),
      updated_at: new Date(Date.now() - 60_000),
    });
    await outgoing('2', { status: 'broadcast', next_attempt_at: new Date(Date.now() + 3_600_000) }); // dropped long ago
    await outgoing('3', { status: 'confirmed', block_height: 102 }); // unchanged
    await outgoing('4', {}, 'BitcoinTestnet4'); // another blockchain
    await chain('a', 'confirmed', 102);
    await chain('b', 'confirmed', 102);
    await chain('c', 'mempool', null);
    await chain('d', 'mempool', null);
    await chain('e', 'dropped', null);
    await chain('f', 'confirmed', 103);
    await chain('1', 'dropped', null);
    await chain('2', 'dropped', null, `now() - interval '1 day'`);
    await chain('3', 'confirmed', 102);
    await chain('4', 'confirmed', 102);

    await expect(store.followChain(600_000)).resolves.toEqual({
      confirmed: [txid('a'), txid('b'), txid('f')],
      seen: [txid('c'), txid('d')],
      unconfirmed: [txid('e')],
      dropped: [txid('1')],
      replaced: [],
      unreplaced: [],
      superseded: [],
    });
    expect(await row('a')).toMatchObject({ status: 'confirmed', block_height: 102, last_error: null });
    expect((await row('a')).confirmed_at).toEqual(new Date('2026-12-01T12:00:00Z'));
    expect((await row('a')).broadcast_at).toBeInstanceOf(Date);
    expect(await row('b')).toMatchObject({ status: 'confirmed', last_error: null });
    expect(await row('c')).toMatchObject({ status: 'broadcast', confirmed_at: null });
    expect((await row('c')).next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 500_000);
    expect(await row('d')).toMatchObject({ status: 'broadcast', confirmed_at: null, block_height: null });
    expect(await row('e')).toMatchObject({ status: 'broadcast', confirmed_at: null, block_height: null });
    expect((await row('e')).next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await row('f')).toMatchObject({ status: 'confirmed', block_height: 103 });
    expect((await row('1')).next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await row('2')).next_attempt_at.getTime()).toBeGreaterThan(Date.now());
    expect(await row('4')).toMatchObject({ status: 'queued' });

    // Nothing changes on the next run.
    await expect(store.followChain(600_000)).resolves.toEqual({
      confirmed: [],
      seen: [],
      unconfirmed: [],
      dropped: [],
      replaced: [],
      unreplaced: [],
      superseded: [],
    });
  });

  it('sends due rows in order, skips rows the chain sync sees, and writes each outcome', async () => {
    await outgoing('a', { next_attempt_at: new Date(Date.now() - 3_000) });
    await outgoing('b', { next_attempt_at: new Date(Date.now() - 2_000) });
    await outgoing('c', { next_attempt_at: new Date(Date.now() - 1_000), status: 'broadcast', attempts: 1 });
    await outgoing('d', { next_attempt_at: new Date(Date.now() - 500) });
    await outgoing('e', { next_attempt_at: new Date(Date.now() + 60_000) }); // not due
    await outgoing('f', { next_attempt_at: new Date(Date.now() - 4_000) }); // in the mempool already
    await outgoing('9', { next_attempt_at: new Date(Date.now() - 5_000), status: 'rejected' }); // final
    await chain('f', 'mempool', null);
    const outcomes: BroadcastOutcome[] = [
      { kind: 'broadcast', nextAttemptMs: 600_000 },
      { kind: 'retry', error: 'timeout', nextAttemptMs: 5_000 },
      { kind: 'rejected', error: 'bad-txns-inputs-missingorspent' },
      { kind: 'failed', error: 'not accepted by the node within 24 hours' },
    ];
    const seen: string[] = [];
    for (;;) {
      const sent = await store.sendNext(async (due) => {
        seen.push(due.txid);
        expect(due.ageMs).toBeGreaterThanOrEqual(0);
        return outcomes.shift() as BroadcastOutcome;
      });
      if (!sent) {
        break;
      }
    }
    expect(seen).toEqual([txid('a'), txid('b'), txid('c'), txid('d')]);
    expect(await row('a')).toMatchObject({ status: 'broadcast', attempts: 1, last_error: null });
    expect((await row('a')).broadcast_at).toBeInstanceOf(Date);
    expect((await row('a')).next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 500_000);
    expect(await row('b')).toMatchObject({ status: 'queued', attempts: 1, last_error: 'timeout', broadcast_at: null });
    expect(await row('c')).toMatchObject({
      status: 'rejected',
      attempts: 2,
      last_error: 'bad-txns-inputs-missingorspent',
    });
    expect(await row('d')).toMatchObject({
      status: 'failed',
      attempts: 0,
      last_error: 'not accepted by the node within 24 hours',
    });
    // b (tried once), e (not due yet), and f (the chain sync sees it; the next followChain marks it broadcast).
    expect(await store.counts()).toEqual({ queued: 3, broadcast: 1, oldestQueuedSeconds: expect.any(Number) });
  });

  it('keeps a row unchanged and due when the attempt throws (as after a crash)', async () => {
    await outgoing('a', { next_attempt_at: new Date(Date.now() - 1_000) });
    await expect(
      store.sendNext(async () => {
        throw new Error('process died');
      }),
    ).rejects.toThrow('process died');
    expect(await row('a')).toMatchObject({ status: 'queued', attempts: 0 });
    await expect(store.sendNext(async () => ({ kind: 'broadcast', nextAttemptMs: 1_000 }))).resolves.toMatchObject({
      txid: txid('a'),
    });
  });

  it('lets a second instance take another row while one is being sent (FOR UPDATE SKIP LOCKED)', async () => {
    await outgoing('a', { next_attempt_at: new Date(Date.now() - 2_000) });
    await outgoing('b', { next_attempt_at: new Date(Date.now() - 1_000) });
    const otherDb = syncRoleDatabase();
    const other = new OutgoingStore(otherDb, REGTEST);
    try {
      let release: () => void = () => undefined;
      const holding = new Promise<void>((resolve) => (release = resolve));
      let firstTook = '';
      const first = store.sendNext(async (due) => {
        firstTook = due.txid;
        await holding;
        return { kind: 'broadcast', nextAttemptMs: 600_000 };
      });
      while (!firstTook) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const second = await other.sendNext(async () => ({ kind: 'broadcast', nextAttemptMs: 600_000 }));
      expect(firstTook).toBe(txid('a'));
      expect(second?.txid).toBe(txid('b'));
      await expect(other.sendNext(async () => ({ kind: 'broadcast', nextAttemptMs: 1 }))).resolves.toBeUndefined();
      release();
      await first;
    } finally {
      await otherDb.close();
    }
  });

  it('counts nothing for an empty outbox', async () => {
    await expect(store.counts()).resolves.toEqual({ queued: 0, broadcast: 0, oldestQueuedSeconds: 0 });
  });
});
