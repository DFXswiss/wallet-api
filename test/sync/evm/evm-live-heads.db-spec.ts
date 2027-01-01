import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import type { Hex } from '../../../src/evm/evm-hex';
import type { EvmNetworkId } from '../../../src/evm/evm-networks';
import { EvmReadStore } from '../../../src/evm/evm-read.store';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import {
  EVM_HEADS_FUNCTION,
  EVM_HEADS_TRIGGERS,
  EVM_TAKEN_BACK_FUNCTION,
  EvmLiveHeads1799557300000,
} from '../../../src/migrations/1799557300000-EvmLiveHeads';
import type { SyncDatabase } from '../../../src/sync/database';
import { EvmAccountStore, EvmSnapshot } from '../../../src/sync/evm/evm-account-store';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { pollUntil } from '../../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { insertAccount } from './support/accounts.fixtures';

// The events of a head and of the fees, and the progress of a comparison the user asked for (README.md, "EVM
// networks"), written by the stores of the sync service with its own rights.

const ADDRESS: Hex = `0x${'a1'.repeat(20)}`;
const OTHER: Hex = `0x${'b2'.repeat(20)}`;
const MARKERS = 'evm_live_heads_test_marker';
const block = (height: number, fork = 0) => ({
  height,
  hash: `0x${fork}${height.toString(16).padStart(63, '0')}` as Hex,
  time: new Date(height * 1000),
});

describe('what the open app is told of an EVM network', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let heads: EvmStore;
  let accounts: EvmAccountStore;
  let listen: Client;
  let received: string[] = [];
  let lastMarker = 0;
  let markersSent = 0;
  let account: string;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
    heads = new EvmStore(db);
    accounts = new EvmAccountStore(db);
    listen = new Client({ connectionString: testDatabaseUrl() });
    await listen.connect();
    listen.on('notification', ({ channel, payload }) => {
      if (channel === MARKERS) {
        lastMarker = Number(payload);
      } else {
        received.push(payload ?? '');
      }
    });
    await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    await listen.query(`LISTEN "${MARKERS}"`);
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE "wallet_account", "evm_address", "evm_balance", "evm_transaction", "evm_transfer",
      "evm_chain_head", "evm_block", "evm_fee" CASCADE`);
    account = await insertAccount(source, ADDRESS);
  });

  afterAll(async () => {
    await listen?.end();
    await db?.close();
    await source?.destroy();
  });

  /** Notifications come in the order of the commits, so all of them are there once a later marker is. */
  async function settled(): Promise<void> {
    const marker = ++markersSent;
    await listen.query('SELECT pg_notify($1, $2)', [MARKERS, String(marker)]);
    await pollUntil(() => lastMarker >= marker);
  }

  /** The notifications `write` caused, one after the other. */
  async function notified(write: () => Promise<unknown>): Promise<string[]> {
    await settled();
    received = [];
    await write();
    await settled();
    return [...received].sort();
  }

  const chainOf = (...ids: string[]) => ids.map((id) => `${id}:chain`).sort();
  /** The one notification of a head or of the fees: it names no account. */
  const EVERYONE = ['*:evmHead'];
  /** The head job asked the provider for its newest block; `isTold`: it only took one the provider told of. */
  const saveHead = async (height: number, network: EvmNetworkId = 'Base', { fork = 0, isTold = false } = {}) => {
    const { now } = await heads.waitingRequests(network);
    const change = { forkHeight: null as number | null, anchor: null as null, checkedAt: isTold ? null : now };
    await heads.saveHead(network, 1n, block(height, fork), change);
  };
  /** An address known up to a block, with its history read. */
  const known = (network: EvmNetworkId, address: Hex, height: number) =>
    source.query(
      `INSERT INTO "evm_address" ("network_id", "address", "nonce", "nonce_height", "synced_height", "synced_at",
         "explained_height", "history_height", "history_registry_at", "history_done_at")
       VALUES ($1, $2, 0, $3::bigint, $3::bigint, now(), $3::bigint, 0, now(), now())`,
      [network, address, height],
    );

  describe('a new head and new fees', () => {
    const fees = (baseFee: bigint) => ({ baseFee, slow: 1n, normal: 2n, fast: 3n });

    it('tell every account once, whatever networks, addresses and open wallets there are', async () => {
      // The fees are answered to an account without an EVM address, too.
      await source.query(`DELETE FROM "evm_account_address"`);
      expect(await notified(() => saveHead(10))).toEqual(EVERYONE);
      expect(await notified(() => heads.saveFees('Base', fees(5n), 0n))).toEqual(EVERYONE);
      for (const address of [ADDRESS, ADDRESS, OTHER]) {
        await insertAccount(source, address);
      }
      await known('Base', ADDRESS, 1);
      expect(await notified(() => saveHead(11))).toEqual(EVERYONE);
      expect(await notified(() => saveHead(10, 'Polygon'))).toEqual(EVERYONE);
      expect(await notified(() => heads.saveFees('Base', fees(6n), 0n))).toEqual(EVERYONE);
      expect(await notified(() => heads.saveFees('Base', fees(6n), 7n))).toEqual(EVERYONE);
    });

    it('send nothing for the same block or the same fees again, but do for another block of the same height', async () => {
      await saveHead(10);
      await heads.saveFees('Base', fees(5n), 0n);
      expect(await notified(() => saveHead(10))).toEqual([]);
      expect(await notified(() => heads.saveFees('Base', fees(5n), 0n))).toEqual([]);
      expect(await notified(() => saveHead(10, 'Base', { fork: 1 }))).toEqual(EVERYONE);
    });

    it('send nothing for a head that is rolled back', async () => {
      const failing = () =>
        source.transaction(async (tx) => {
          await tx.query(
            `INSERT INTO "evm_chain_head" ("network_id", "chain_id", "height", "hash", "block_time", "synced_at")
             VALUES ('Base', 1, 10, $1, now(), now())`,
            [block(10).hash],
          );
          throw new Error('rolled back');
        });
      expect(await notified(() => expect(failing()).rejects.toThrow('rolled back'))).toEqual([]);
    });
  });

  describe('a reorg', () => {
    const BALANCES = new Map([
      ['Base:ETH', 5n],
      ['Base:USDC', 3n],
    ]);
    const state = async () => {
      const { complete, refreshing } = await new EvmReadStore(source).account(account, 'Base');
      return { complete, refreshing };
    };
    /** The head job finds another block of height 10, and nobody asked for anything. */
    const replace = (fork: number) =>
      heads.saveHead('Base', 1n, block(10, fork), { forkHeight: 9, anchor: null, checkedAt: null });
    /** The address job reads the same amounts again. */
    const readAgain = async (fork: number, historyAt: string | null) => {
      const registry = { native: 'Base:ETH', tokens: new Map(), version: '' };
      const snapshot: EvmSnapshot = {
        address: ADDRESS,
        historyAt,
        nonce: 0,
        balances: BALANCES,
        transactions: [],
        movements: [],
        gone: [],
        waiting: false,
        hasMoreLost: false,
        lacksSent: false,
        index: 'notAsked',
        toHistory: false,
      };
      expect(await accounts.saveSnapshots('Base', block(10, fork), registry, [snapshot])).toBe(true);
    };
    const historyAt = async (): Promise<string> =>
      (await source.query(`SELECT "history_registry_at"::text AS "at" FROM "evm_address"`))[0].at;

    beforeEach(async () => {
      await known('Base', ADDRESS, 10);
      await saveHead(10);
      for (const [asset, amount] of BALANCES) {
        await source.query(
          `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
           VALUES ('Base', $1, $2, $3, 10)`,
          [ADDRESS, asset, amount.toString()],
        );
        // What explains it is older than the fork, so the reorg takes no movement.
        await source.query(
          `INSERT INTO "evm_transfer" ("network_id", "address", "id", "hash", "asset_id", "kind", "amount", "height",
             "block_time") VALUES ('Base', $1, $2, $3, $2, 'token', $4, 5, now())`,
          [ADDRESS, asset, block(5).hash, amount.toString()],
        );
      }
    });

    it('is told when its last balance is read again, also with the same amounts, and only then', async () => {
      const second = await insertAccount(source, ADDRESS);
      await insertAccount(source, OTHER);
      expect(await state()).toEqual({ complete: true, refreshing: false });
      expect(await notified(() => replace(1))).toEqual(EVERYONE);
      // An app that reads now shows an incomplete history.
      expect(await state()).toEqual({ complete: false, refreshing: false });
      expect(await notified(async () => readAgain(1, await historyAt()))).toEqual(chainOf(account, second));
      expect(await state()).toEqual({ complete: true, refreshing: false });
      expect(await notified(async () => readAgain(1, await historyAt()))).toEqual([]);
    });

    it('is told also when the migration ran while its balances were not read again yet', async () => {
      await known('Base', OTHER, 10);
      await replace(1);
      // The state a sync service from before the migration leaves: the columns are new.
      const migration = new EvmLiveHeads1799557300000();
      const runner = source.createQueryRunner();
      try {
        await migration.down(runner);
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      const flags = await source.query(`SELECT "address", "taken_back" FROM "evm_address" ORDER BY "address"`);
      expect(flags).toEqual([
        { address: ADDRESS, taken_back: true },
        { address: OTHER, taken_back: false },
      ]);
      expect(await state()).toEqual({ complete: false, refreshing: false });
      expect(await notified(async () => readAgain(1, await historyAt()))).toEqual(chainOf(account));
      expect(await state()).toEqual({ complete: true, refreshing: false });
    });

    it('is not told by the read of an address whose history is open: its end does that', async () => {
      await source.query(`UPDATE "evm_address" SET "history_done_at" = NULL, "history_height" = 4`);
      await replace(1);
      expect(await notified(async () => readAgain(1, await historyAt()))).toEqual([]);
      expect(await state()).toEqual({ complete: false, refreshing: false });
      expect(await notified(() => source.query(`UPDATE "evm_address" SET "history_done_at" = now()`))).toEqual(
        chainOf(account),
      );
      expect(await state()).toEqual({ complete: true, refreshing: false });
    });
  });

  describe('a comparison the user asked for', () => {
    const ask = () => source.query(`UPDATE "evm_account_address" SET "asked_at" = now()`);
    const refreshing = async () => (await new EvmReadStore(source).account(account, 'Base')).refreshing;
    /** The head job asks the provider for the newest block, and the address job takes the requests up. */
    const take = async (height: number) => {
      await saveHead(height);
      return accounts.takeRequests('Base');
    };
    const row = async () => (await source.query(`SELECT * FROM "evm_address"`))[0];
    const historyAt = async (): Promise<string | null> =>
      (await source.query(`SELECT "history_registry_at"::text AS "at" FROM "evm_address"`))[0].at;
    const check = (height: number, changed: Hex[] = []) =>
      accounts.saveChecked('Base', block(height), {
        changed,
        unchanged: changed.length === 0 ? [ADDRESS] : [],
        sent: [],
      });
    const snapshot = (index: EvmSnapshot['index'], rest: Partial<EvmSnapshot>): EvmSnapshot => ({
      address: ADDRESS,
      historyAt: null,
      nonce: 0,
      balances: new Map(),
      transactions: [],
      movements: [],
      gone: [],
      waiting: false,
      hasMoreLost: false,
      lacksSent: false,
      index,
      toHistory: false,
      ...rest,
    });
    const save = async (height: number, index: EvmSnapshot['index'] = 'asked', rest: Partial<EvmSnapshot> = {}) =>
      accounts.saveSnapshots('Base', block(height), { native: 'Base:ETH', tokens: new Map(), version: '' }, [
        snapshot(index, { historyAt: await historyAt(), ...rest }),
      ]);

    it('runs until the blocks after the last sync are compared, and its end is told also without a change', async () => {
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      expect(await refreshing()).toBe(false);
      await ask();
      expect(await refreshing()).toBe(true);
      expect(await notified(() => take(10))).toEqual([]);
      expect(await refreshing()).toBe(true);
      expect(await notified(() => check(10))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);
      // The next blocks bring news by themselves and are no comparison the user asked for.
      await saveHead(11);
      expect(await refreshing()).toBe(false);
      expect(await notified(() => check(11))).toEqual([]);
    });

    it('is not answered by a head the provider was not asked for since the request, however new that is', async () => {
      const isWaiting = async () => (await heads.waitingRequests('Base')).isWaiting;
      await known('Base', ADDRESS, 10);
      await saveHead(10);
      expect(await isWaiting()).toBe(false);
      await ask();
      // The stored head is from before the request, and so can a block be the provider only told of.
      expect(await accounts.takeRequests('Base')).toEqual([]);
      await saveHead(11, 'Base', { isTold: true });
      expect(await accounts.takeRequests('Base')).toEqual([]);
      expect(await notified(() => check(11))).toEqual([]);
      expect(await refreshing()).toBe(true);
      // Another network has its own source.
      await saveHead(10, 'Polygon');
      expect(await isWaiting()).toBe(true);

      await saveHead(12);
      expect(await isWaiting()).toBe(false);
      expect(await accounts.takeRequests('Base')).toEqual([ADDRESS]);
      expect((await row()).asked_height).toBe('12');
      expect(await refreshing()).toBe(true);
      expect(await notified(() => check(12))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);
    });

    it('reads an address again at a block it was compared at already, and leaves nothing of the request behind', async () => {
      await known('Base', ADDRESS, 10);
      await saveHead(10);
      await ask();
      expect(await notified(() => take(10))).toEqual([]);
      expect(await refreshing()).toBe(true);
      const due = await accounts.due('Base', 10, 5, []);
      expect(due.map(({ address, indexDue }) => [address, indexDue])).toEqual([[ADDRESS, true]]);
      expect(await notified(() => save(10, 'notAsked'))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);
      // A later change, which nobody asked for, may not ask the index.
      expect(await row()).toMatchObject({ index_due: false, due_at: null });
    });

    it('is taken up at once right after another one, and only its look at the index waits for the ten seconds to end', async () => {
      await known('Base', ADDRESS, 10);
      await saveHead(10);
      await ask();
      await take(10);
      // The index answers, and with that the ten seconds of the address begin.
      expect(await notified(() => save(10))).toEqual(chainOf(account));
      expect((await row()).index_asked_at).not.toBeNull();
      expect(await refreshing()).toBe(false);

      await ask();
      expect((await heads.waitingRequests('Base')).isWaiting).toBe(true);
      expect(await take(10)).toEqual([ADDRESS]);
      const [due] = await accounts.due('Base', 10, 5, []);
      expect(due).toMatchObject({ address: ADDRESS, indexDue: true });
      expect(due.indexHeldMs).toBeGreaterThan(0);
      expect(due.indexHeldMs).toBeLessThanOrEqual(10_000);
      // What the chain says is stored now. The look at the index is due ten seconds after the last one, to the
      // microsecond, and the comparison lasts until then.
      expect(await notified(() => save(10, 'held'))).toEqual([]);
      const [{ waits }] = await source.query(
        `SELECT "due_at" = "index_asked_at" + interval '10 seconds' AND "due_at" > now() AS "waits" FROM "evm_address"`,
      );
      expect(waits).toBe(true);
      expect(await row()).toMatchObject({ index_due: true, index_answered: false, comparing: true });
      expect(await accounts.due('Base', 10, 5, [])).toEqual([]);
      expect(await refreshing()).toBe(true);
      // A head that changes nothing for the address does not end the wait for the index.
      await saveHead(11);
      expect(await notified(() => check(11))).toEqual([]);
      expect(await row()).toMatchObject({ index_due: true, comparing: true, synced_height: '11' });

      // The ten seconds are over: the address is due, the index free, and its answer ends the comparison.
      await source.query(
        `UPDATE "evm_address" SET "index_asked_at" = "index_asked_at" - interval '10 seconds',
           "due_at" = "due_at" - interval '10 seconds'`,
      );
      const [free] = await accounts.due('Base', 11, 5, []);
      expect(free).toMatchObject({ address: ADDRESS, indexDue: true, indexHeldMs: 0 });
      expect(await notified(() => save(11))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);
      expect(await row()).toMatchObject({ index_due: false, index_answered: true, due_at: null });
    });

    it('does not hold back what the sync service asks the index by itself after an answer', async () => {
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      await ask();
      await take(10);
      // The index answered and lacks a payment: it is asked again after its own pause, not after ten seconds.
      await save(10, 'asked', { nonce: 1, lacksSent: true });
      await source.query(`UPDATE "evm_address" SET "due_at" = now()`);
      const [again] = await accounts.due('Base', 10, 5, []);
      expect(again).toMatchObject({ address: ADDRESS, indexDue: true, indexHeldMs: 0 });
    });

    it('goes on while a changed address waits for its read, also for the index', async () => {
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      await ask();
      await take(10);
      await check(10, [ADDRESS]);
      expect(await refreshing()).toBe(true);
      // The look at the index has opened and not ended yet.
      expect(await notified(() => save(10, 'pending'))).toEqual([]);
      expect(await refreshing()).toBe(true);
      expect(await notified(() => save(10))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);
    });

    it('goes on while the provider does not answer, and for an address with an open difference at the same block', async () => {
      await known('Base', ADDRESS, 10);
      await saveHead(10);
      await source.query(
        `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height", "unexplained",
           "unexplained_height", "unexplained_since") VALUES ('Base', $1, 'Base:ETH', 5, 10, 5, 10, now())`,
        [ADDRESS],
      );
      await ask();
      expect(await notified(() => take(10))).toEqual([]);
      expect(await notified(() => accounts.fail('Base', ADDRESS, 'down'))).toEqual([]);
      expect(await refreshing()).toBe(true);
      expect(await notified(() => save(10))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);
    });

    it('goes on while the history job loads what a read left to it, but not with the first history', async () => {
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      await ask();
      await take(10);
      // The history that was complete begins again, which `complete` tells; the comparison has not ended.
      expect(await notified(() => save(10, 'notAsked', { toHistory: true }))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(true);
      const registry = { native: 'Base:ETH', tokens: new Map(), version: new Date().toISOString() };
      const scan = await accounts.openHistory('Base', ADDRESS, registry);
      expect(scan).toMatchObject({ to: 10, from: 0 });
      // Its end leaves one more look at the index, and that ends the comparison.
      expect(await accounts.finishHistory('Base', ADDRESS, scan)).toBe(true);
      expect(await new EvmReadStore(source).account(account, 'Base')).toMatchObject({
        refreshing: true,
        complete: false,
      });
      expect(await notified(() => save(10))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);

      await source.query(`UPDATE "evm_address" SET "history_done_at" = NULL`);
      expect(await refreshing()).toBe(false);
    });

    it('ends although a token contract does not answer; the account is not complete then', async () => {
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      await ask();
      await take(10);
      const balances = new Map([['Base:USDC', null]]);
      expect(await notified(() => save(10, 'asked', { balances }))).toEqual(chainOf(account));
      expect(await new EvmReadStore(source).account(account, 'Base')).toMatchObject({
        refreshing: false,
        complete: false,
      });
    });

    it('waits for the look at the end of a load also while a token contract does not answer', async () => {
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      await ask();
      await take(10);
      const balances = new Map([['Base:USDC', null]]);
      await save(10, 'notAsked', { balances, toHistory: true });
      const registry = { native: 'Base:ETH', tokens: new Map(), version: new Date().toISOString() };
      const scan = await accounts.openHistory('Base', ADDRESS, registry);
      expect(await notified(() => accounts.finishHistory('Base', ADDRESS, scan))).toEqual([]);
      expect(await refreshing()).toBe(true);
      expect(await notified(() => save(10, 'asked', { balances }))).toEqual(chainOf(account));
      expect(await new EvmReadStore(source).account(account, 'Base')).toMatchObject({
        refreshing: false,
        complete: false,
      });
    });

    it('ends although the index lacks a payment the nonce counts, and runs again for the next request', async () => {
      const state = async () => {
        const { refreshing: isRunning, complete } = await new EvmReadStore(source).account(account, 'Base');
        return { isRunning, complete };
      };
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      await ask();
      await take(10);
      expect(await notified(() => save(10, 'asked', { nonce: 1, lacksSent: true }))).toEqual(chainOf(account));
      expect(await state()).toEqual({ isRunning: false, complete: false });
      // The sync service asks again by itself, and that is no comparison of the user.
      await saveHead(11);
      expect(await notified(() => save(11, 'asked', { nonce: 1, lacksSent: true }))).toEqual([]);
      expect(await state()).toEqual({ isRunning: false, complete: false });
      // The next request runs at the same block too, until the index was asked for it.
      await source.query(`UPDATE "evm_address" SET "asked_at" = "asked_at" - interval '61 seconds'`);
      await ask();
      expect(await notified(() => take(11))).toEqual([]);
      expect(await state()).toEqual({ isRunning: true, complete: false });
      expect(await notified(() => save(11, 'asked', { nonce: 1 }))).toEqual(chainOf(account));
      expect(await state()).toEqual({ isRunning: false, complete: true });
    });

    it('goes on while the index was not asked for a payment yet, also beside a token that does not answer', async () => {
      await known('Base', ADDRESS, 9);
      await saveHead(10);
      await ask();
      await take(10);
      const open = { nonce: 1, lacksSent: true, balances: new Map([['Base:USDC', null]]) };
      // The look at the index has opened and not ended yet: nothing was in vain yet, and what it decides keeps its value.
      await save(10, 'pending', open);
      expect(await row()).toMatchObject({ incomplete_reads: 0, index_due: true, history_done_at: null });
      expect(await refreshing()).toBe(true);
      expect(await notified(() => save(10, 'asked', open))).toEqual(chainOf(account));
      expect(await refreshing()).toBe(false);
    });

    it('does not take a read from before the end of the history for the comparison that end asks for', async () => {
      await known('Base', ADDRESS, 10);
      await saveHead(10);
      await source.query(
        `UPDATE "evm_address" SET "history_done_at" = NULL, "history_registry_at" = NULL, "history_height" = 10`,
      );
      const before = await historyAt();
      const registry = { native: 'Base:ETH', tokens: new Map(), version: new Date().toISOString() };
      const scan = await accounts.openHistory('Base', ADDRESS, registry);
      expect(await accounts.finishHistory('Base', ADDRESS, scan)).toBe(true);
      // The address job had read it while the history was open, so it did not ask the index.
      await save(10, 'notAsked', { historyAt: before });
      expect(await row()).toMatchObject({ history_done_at: null, index_due: true });
      const [due] = await accounts.due('Base', 10, 5, []);
      expect(due).toMatchObject({ address: ADDRESS, historyDone: true, indexDue: true });
      expect(due.historyAt).not.toBe(before);
      await save(10, 'asked', { historyAt: due.historyAt });
      const done = await row();
      expect(done).toMatchObject({ index_due: false, due_at: null });
      expect(done.history_done_at).not.toBeNull();
    });

    it('covers the first sync, and is over when nobody took the request up in time', async () => {
      await ask();
      expect(await refreshing()).toBe(true);
      await source.query(`UPDATE "evm_account_address" SET "asked_at" = now() - interval '16 minutes'`);
      expect(await refreshing()).toBe(false);
      await ask();
      await accounts.register('Base');
      await saveHead(10);
      await take(10);
      expect(await refreshing()).toBe(true);
      await save(10);
      expect(await refreshing()).toBe(false);
    });
  });

  it('lets nobody call the functions, goes back and forward again', async () => {
    for (const role of [API_ROLE, SYNC_ROLE]) {
      for (const name of [EVM_HEADS_FUNCTION, EVM_TAKEN_BACK_FUNCTION]) {
        const [{ allowed }] = await source.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS "allowed"`, [
          role,
          `${name}()`,
        ]);
        expect(allowed).toBe(false);
      }
    }
    const triggers = async () =>
      (
        await source.query(`SELECT "tgname" AS "name" FROM "pg_trigger" WHERE "tgname" = ANY($1) ORDER BY 1`, [
          EVM_HEADS_TRIGGERS.map(({ name }) => name),
        ])
      ).map(({ name }: { name: string }) => name);
    const migration = new EvmLiveHeads1799557300000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      expect(await triggers()).toEqual([]);
      await migration.up(runner);
      expect(await triggers()).toEqual(EVM_HEADS_TRIGGERS.map(({ name }) => name).sort());
    } finally {
      await runner.release();
    }
  });
});
