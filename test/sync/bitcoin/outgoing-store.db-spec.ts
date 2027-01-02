import { DataSource } from 'typeorm';
import {
  BroadcastOutcome,
  OUTGOING_CHANNEL,
  OutgoingStore,
  SUPERSEDED_ERROR,
} from '../../../src/sync/bitcoin/outgoing-store';
import { OUTGOING_CHANNEL as API_OUTGOING_CHANNEL } from '../../../src/bitcoin/bitcoin-send.store';
import { SyncDatabase } from '../../../src/sync/database';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { pollUntil } from '../../support/poll';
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

  async function chain(byte: string, status: string, height: number | null, syncedAt = 'now()'): Promise<void> {
    await source.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "block_hash", "block_time", "vsize",
         "status", "synced_at")
       VALUES ($1, $2, '00', $3, $4, $5, 100, $6, ${syncedAt})`,
      [
        REGTEST,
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

  /** The database clock: read before an action it bounds what the action stores, however long it takes (A38). */
  const databaseNow = async (): Promise<Date> => (await source.query('SELECT clock_timestamp() AS "now"'))[0].now;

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

  it('names the next time, and of the overdue payments the last one a run would send', async () => {
    const at = (ms: number) => new Date(Date.now() + ms);
    await expect(store.nextAttempt()).resolves.toEqual({ ms: null, overdue: null });
    await outgoing('a', { next_attempt_at: at(600_000) });
    await outgoing('b', { next_attempt_at: at(60_000) });
    const { ms, overdue } = await store.nextAttempt();
    expect(overdue).toBeNull();
    expect(ms).toBeGreaterThan(50_000);
    expect(ms).toBeLessThanOrEqual(60_000);
    await outgoing('c', { next_attempt_at: at(-20_000) });
    await outgoing('d', { next_attempt_at: at(-10_000) });
    // Later ones no run sends: in the mempool, replaced, final, or of another blockchain.
    await outgoing('e', { status: 'broadcast', next_attempt_at: at(-1_000) });
    await chain('e', 'mempool', null);
    await outgoing('f', { status: 'broadcast', next_attempt_at: at(-1_000) });
    await outgoing('1', { status: 'broadcast', next_attempt_at: at(600_000), replaces_txid: txid('f') });
    await chain('1', 'mempool', null);
    await outgoing('2', { status: 'rejected', next_attempt_at: at(-1_000) });
    await outgoing('3', { next_attempt_at: at(-1_000) }, 'Bitcoin');
    const due = await store.nextAttempt();
    expect(due.overdue?.split(' ')[0]).toBe((await row('d')).id);
    expect(due.ms).toBeGreaterThan(50_000);
    // The same work is named the same again, and by another name once it is due at another time.
    expect((await store.nextAttempt()).overdue).toBe(due.overdue);
    await source.query(`UPDATE "btc_outgoing_transaction" SET "next_attempt_at" = now() WHERE "txid" = $1`, [
      txid('d'),
    ]);
    expect((await store.nextAttempt()).overdue).not.toBe(due.overdue);
  });

  it('names the payments nobody tried to send yet, and none that waits for its next attempt', async () => {
    await expect(store.firstAttempts()).resolves.toEqual([]);
    await outgoing('a');
    await outgoing('b', { attempts: 1 });
    await outgoing('c', { status: 'broadcast' });
    await outgoing('d', { status: 'rejected' });
    await outgoing('e', {}, 'Bitcoin');
    await expect(store.firstAttempts()).resolves.toEqual([(await row('a')).id]);
  });

  it('names the payments that follow the chain before anybody tried to send them, and no other that follows it', async () => {
    const at = (seconds: number) => new Date(Date.now() - seconds * 1_000);
    await outgoing('a'); // in the mempool
    await outgoing('b'); // in a block
    await outgoing('c', { created_at: at(300) }); // replaced by '1', which is in a block
    await outgoing('1', { replaces_txid: txid('c'), created_at: at(200) });
    await outgoing('d', { status: 'broadcast', created_at: at(300) }); // in a block, so '2' is superseded
    await outgoing('2', { replaces_txid: txid('d'), created_at: at(200) });
    await outgoing('e', { attempts: 1 }); // tried before, now in the mempool
    await outgoing('f', { attempts: 1 }); // tried before, now in a block
    await outgoing('3', { status: 'rejected' }); // in the mempool after all
    await outgoing('4'); // the chain knows nothing of it
    await outgoing('5'); // dropped: still to be sent
    for (const byte of ['a', 'e', '3']) {
      await chain(byte, 'mempool', null);
    }
    for (const byte of ['b', '1', 'd', 'f']) {
      await chain(byte, 'confirmed', 102);
    }
    await chain('5', 'dropped', null);
    const first: string[] = [];
    await store.followChain(600_000, (ids) => first.push(...ids));
    const ids = (bytes: string[]) => Promise.all(bytes.map(async (byte) => (await row(byte)).id as string));
    expect(first.sort()).toEqual((await ids(['a', 'b', 'c', '1', '2'])).sort());
    expect((await store.firstAttempts()).sort()).toEqual((await ids(['4', '5'])).sort());
    // They are named once.
    first.length = 0;
    await store.followChain(600_000, (again) => first.push(...again));
    expect(first).toEqual([]);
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

  // After a reorg (BitcoinStore.rollback lists every transaction of the removed blocks in the mempool): the states
  // every version is in after each of three runs.
  describe('versions after a reorg, in the states of three runs', () => {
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
      'takes a %s ended as superseded back to broadcast once a reorg took the payment out of its block',
      async (_kind, kind) => {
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
      'takes a %s ended as superseded back to broadcast once a reorg took the payment out, beside a chain row in a block',
      async (_kind, kind) => {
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
      'takes a %s ended as superseded back to broadcast once a reorg took the payment out, beside an older payment in a block',
      async (_kind, kind) => {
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
    const later = new Date(Date.now() + 3_600_000);
    await outgoing('2', { status: 'broadcast', next_attempt_at: later }); // dropped long ago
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

    const before = await databaseNow();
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
    expect((await row('c')).next_attempt_at.getTime()).toBeGreaterThanOrEqual(before.getTime() + 600_000);
    expect(await row('d')).toMatchObject({ status: 'broadcast', confirmed_at: null, block_height: null });
    expect(await row('e')).toMatchObject({ status: 'broadcast', confirmed_at: null, block_height: null });
    expect((await row('e')).next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await row('f')).toMatchObject({ status: 'confirmed', block_height: 103 });
    expect((await row('1')).next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await row('2')).next_attempt_at).toEqual(later);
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
    const before = await databaseNow();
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
    expect((await row('a')).next_attempt_at.getTime()).toBeGreaterThanOrEqual(before.getTime() + 600_000);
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
      try {
        await pollUntil(() => firstTook !== '');
        const second = await other.sendNext(async () => ({ kind: 'broadcast', nextAttemptMs: 600_000 }));
        expect(firstTook).toBe(txid('a'));
        expect(second?.txid).toBe(txid('b'));
        await expect(other.sendNext(async () => ({ kind: 'broadcast', nextAttemptMs: 1 }))).resolves.toBeUndefined();
      } finally {
        // Also when a wait ended with the test: the first send ends its transaction and frees its row.
        release();
        await first;
      }
    } finally {
      await otherDb.close();
    }
  });

  it('counts nothing for an empty outbox', async () => {
    await expect(store.counts()).resolves.toEqual({ queued: 0, broadcast: 0, oldestQueuedSeconds: 0 });
  });
});
