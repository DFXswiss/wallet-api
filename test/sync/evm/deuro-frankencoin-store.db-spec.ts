import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { microsecondsOf } from '../../../src/database/microseconds';
import { ContractStateStore } from '../../../src/deuro-frankencoin/contract-state.store';
import { RELOAD_KEY } from '../../../src/deuro-frankencoin/reload-key';
import { RELOAD_ADVISORY_LOCK, ReloadStore } from '../../../src/deuro-frankencoin/reload.store';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import {
  CONTRACT_STATE_FUNCTION,
  DEURO_FRANKENCOIN_TABLES,
  DeuroFrankencoinState1799553700000,
} from '../../../src/migrations/1799553700000-DeuroFrankencoinState';
import {
  DEURO_FRANKENCOIN_RELOAD_CHANNEL,
  DeuroFrankencoinReload1799555000000,
  RELOADS_PER_MINUTE,
  RELOAD_ASKED_FUNCTION,
  RELOAD_CHANGED_FUNCTION,
} from '../../../src/migrations/1799555000000-DeuroFrankencoinReload';
import { SyncDatabase } from '../../../src/sync/database';
import { ContractState, DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { pollUntil } from '../../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const LARGEST = 2n ** 256n - 1n;

/** A state whose values all tell its height. */
const stateAt = (height: number, value = BigInt(height)): ContractState => {
  const savings = { currentRatePpm: 70_000n, nextRatePpm: 0n, nextChange: 2n ** 40n - 1n, currentTicks: value };
  return {
    block: { height, time: new Date(height * 12_000) },
    frankencoin: { equity: value, totalSupply: value, price: value },
    savings: [
      { version: 'v2', ...savings, applyChangeFails: true, deuroEquity: value },
      { version: 'v3', ...savings, applyChangeFails: false, deuroEquity: value },
    ],
  };
};

describe('the tables of dEUROFrankencoin', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let store: DeuroFrankencoinStore;
  let reader: ContractStateStore;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
    store = new DeuroFrankencoinStore(db);
    reader = new ContractStateStore(source);
  });

  beforeEach(() => source.query('TRUNCATE "frankencoin_state", "deuro_savings_state"'));

  afterAll(async () => {
    await db?.close();
    await source?.destroy();
  });

  async function asRole(role: string, sql: string): Promise<string> {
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

  const heights = async () => {
    const [{ block }, rates] = [await reader.equity(), await reader.savingsRates()];
    return [block.height, ...rates.map((rate) => rate.block.height)];
  };

  it('give the endpoints what the sync service stored, amounts of any size included', async () => {
    expect(await reader.equity()).toBeNull();
    expect(await reader.savingsRates()).toEqual([]);
    await store.save(stateAt(100, LARGEST));
    const block = { height: 100, time: new Date(1_200_000) };
    expect(await reader.equity()).toEqual({ state: { equity: LARGEST, totalSupply: LARGEST }, block });
    const rate = { currentRatePpm: 70_000, nextRatePpm: 0, nextChange: 2 ** 40 - 1, readAt: 1_200 };
    expect(await reader.savingsRates()).toEqual([
      { version: 'v2', rate: { ...rate, applyChangeFails: true }, block },
      { version: 'v3', rate: { ...rate, applyChangeFails: false }, block },
    ]);
    const rows = await source.query('SELECT "price" FROM "frankencoin_state"');
    expect(rows).toEqual([{ price: LARGEST.toString() }]);
  });

  it('take a newer state and the same block again, and keep theirs against an older one', async () => {
    expect(await store.save(stateAt(100))).toEqual(stateAt(100).block);
    expect(await store.save(stateAt(101))).toEqual(stateAt(101).block);
    expect(await heights()).toEqual([101, 101, 101]);
    // A node that is behind: the answer is the block that stays stored.
    expect(await store.save(stateAt(99))).toEqual(stateAt(101).block);
    expect(await heights()).toEqual([101, 101, 101]);
    // Another block of the same height, after a reorg.
    await store.save(stateAt(101, 7n));
    expect((await reader.equity()).state).toEqual({ equity: 7n, totalSupply: 7n });
  });

  it('keep the whole state when a part of the next one is refused', async () => {
    await store.save(stateAt(100));
    const next = stateAt(101);
    const broken = { ...next, savings: [next.savings[0], { ...next.savings[1], currentTicks: -1n }] };
    await expect(store.save(broken)).rejects.toThrow('check constraint');
    expect(await heights()).toEqual([100, 100, 100]);
  });

  it('hold one state of Frankencoin and the two savings contracts only', async () => {
    const other = `INSERT INTO "frankencoin_state" VALUES (2, 1, 1, 1, 1, now())`;
    await expect(source.query(other)).rejects.toThrow('check constraint');
    const v4 = `INSERT INTO "deuro_savings_state" VALUES ('v4', 1, 1, 1, false, 1, 1, 1, now())`;
    await expect(source.query(v4)).rejects.toThrow('check constraint');
  });

  it('are written by the sync service and only read by wallet-api', async () => {
    for (const table of DEURO_FRANKENCOIN_TABLES) {
      expect(await asRole(SYNC_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(SYNC_ROLE, `DELETE FROM "${table}"`)).toBe('ok');
      expect(await asRole(API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(API_ROLE, `DELETE FROM "${table}"`)).toContain('permission denied');
      expect(await asRole(API_ROLE, `UPDATE "${table}" SET "height" = 0`)).toContain('permission denied');
    }
  });

  describe('tell every open app', () => {
    const EVENT = '*:deuroFrankencoin';
    let listen: Client;
    let received: string[];
    let markers = 0;

    beforeAll(async () => {
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ payload }) => received.push(payload));
      await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    });

    afterAll(() => listen?.end());

    /** Notifications arrive in the order of the commits: they are all there once a marker sent after them is. */
    async function settle(): Promise<void> {
      const marker = `marker-${(markers += 1)}`;
      await listen.query('SELECT pg_notify($1, $2)', [LIVE_EVENTS_CHANNEL, marker]);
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

    /** What storing these states sent. */
    const sent = (...states: ContractState[]) =>
      during(async () => {
        for (const state of states) {
          await store.save(state);
        }
      });

    /** The state of a block of `ageMs` ago; its values are the same at every height. */
    const aged = (height: number, ageMs: number): ContractState => ({
      ...stateAt(height, 5n),
      block: { height, time: new Date(Date.now() - ageMs) },
    });
    const withSavings = (state: ContractState, changes: Partial<ContractState['savings'][number]>): ContractState => ({
      ...state,
      savings: [state.savings[0], { ...state.savings[1], ...changes }],
    });

    it('once of the first state, and not of a new block, ticks or the equity of dEURO', async () => {
      expect(await sent(aged(1, 0))).toEqual([EVENT]);
      expect(await sent(aged(2, 0), withSavings(aged(3, 0), { currentTicks: 9n, deuroEquity: 9n }))).toEqual([]);
    });

    it.each<[string, (state: ContractState) => ContractState]>([
      ['the equity', (state) => ({ ...state, frankencoin: { ...state.frankencoin, equity: 6n } })],
      ['the supply', (state) => ({ ...state, frankencoin: { ...state.frankencoin, totalSupply: 6n } })],
      ['the price', (state) => ({ ...state, frankencoin: { ...state.frankencoin, price: 6n } })],
      ['a rate', (state) => withSavings(state, { currentRatePpm: 1n })],
      ['the next rate', (state) => withSavings(state, { nextRatePpm: 1n })],
      ['the time of a change', (state) => withSavings(state, { nextChange: 1n })],
      ['whether a due change is refused', (state) => withSavings(state, { applyChangeFails: true })],
    ])('of a change of %s, once', async (_case, change) => {
      await store.save(aged(1, 0));
      expect(await sent(change(aged(2, 0)))).toEqual([EVENT]);
      // The same values again, and an older block with others.
      expect(await sent(change(aged(3, 0)), aged(1, 0))).toEqual([]);
    });

    it('of the same values once they are fresh again, because no quote was answered until then', async () => {
      await store.save(aged(1, 90_000));
      // Still too old for a quote, then fresh, then nothing new.
      expect(await sent(aged(2, 80_000))).toEqual([]);
      expect(await sent(aged(3, 0))).toEqual([EVENT]);
      expect(await sent(aged(4, 0))).toEqual([]);
    });

    it('of nothing when the write is rolled back', async () => {
      const broken = withSavings(aged(1, 0), { currentTicks: -1n });
      const refused = () => expect(store.save(broken)).rejects.toThrow('check constraint');
      expect(await during(refused)).toEqual([]);
    });

    describe('or the account that asked for a reload', () => {
      const PRF = '00000000-0000-4000-8000-0000000000e1';
      const PASSWORD = '00000000-0000-4000-8000-0000000000e2';
      /** The one event of an account, of an accepted request as of the end of a reload: its row tells which. */
      const eventOf = (account: string) => [`${account}:deuroFrankencoin`];
      // Each side acts with the rights of its own role, as the deployed processes do.
      const connectAs = (role: string) =>
        SyncDatabase.connect(
          testDatabaseUrl(),
          new MemoryLogger(),
          (config) => new Pool({ ...config, options: `-c role=${role}` }),
        );
      let api: SyncDatabase;
      let sync: SyncDatabase;
      let reloads: ReloadStore;
      let store: DeuroFrankencoinStore;

      beforeAll(() => {
        api = connectAs(API_ROLE);
        sync = connectAs(SYNC_ROLE);
        reloads = new ReloadStore(api);
        store = new DeuroFrankencoinStore(sync);
      });

      afterAll(async () => {
        await api?.close();
        await sync?.close();
      });

      beforeEach(async () => {
        await source.query('DELETE FROM "wallet_account"');
        await source.query(
          `INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`,
          [PRF, PASSWORD],
        );
      });

      /** What a run of the job does with the reloads. */
      const complete = async () => store.completeReloads(await store.pendingReloads());

      it('when it is done, although no value changed', async () => {
        expect(await reloads.newest(PRF)).toBeNull();
        expect(await store.pendingReloads()).toEqual([]);
        expect(await during(() => reloads.request(PRF))).toEqual(eventOf(PRF));
        expect(await reloads.newest(PRF)).toEqual({ requestedAt: expect.any(Date), doneAt: null });
        expect(await during(complete)).toEqual(eventOf(PRF));
        const done = await reloads.newest(PRF);
        expect(done.doneAt.getTime()).toBeGreaterThanOrEqual(done.requestedAt.getTime());
        expect(await store.pendingReloads()).toEqual([]);
        // The next request starts a new one, which has an end of its own.
        const next = await reloads.request(PRF);
        expect(next.doneAt).toBeNull();
        expect(next.requestedAt.getTime()).toBeGreaterThanOrEqual(done.doneAt.getTime());
        expect(await during(complete)).toEqual(eventOf(PRF));
      });

      it.each([
        ['PRF', PRF],
        ['password', PASSWORD],
      ])('with every accepted request, the first one and one that joins, for a %s account', async (_kind, account) => {
        for (let count = 0; count < RELOADS_PER_MINUTE; count += 1) {
          expect(await during(() => reloads.request(account))).toEqual(eventOf(account));
          // The event is no end: the reload still runs.
          expect((await reloads.newest(account)).doneAt).toBeNull();
        }
        expect(await during(() => reloads.request(account))).toEqual([]);
      });

      it('and not one whose request came after the run began', async () => {
        await reloads.request(PRF);
        const began = await store.pendingReloads();
        await reloads.request(PASSWORD);
        expect(await during(() => store.completeReloads(began))).toEqual(eventOf(PRF));
        expect((await reloads.newest(PASSWORD)).doneAt).toBeNull();
        expect(await during(complete)).toEqual(eventOf(PASSWORD));
      });

      it('and not when the account asked again after the run began: the last request counts', async () => {
        const first = await reloads.request(PRF);
        const began = await store.pendingReloads();
        // It joins the reload that runs, so there is one reload still, asked for later.
        const joined = await reloads.request(PRF);
        expect(joined.requestedAt.getTime()).toBeGreaterThanOrEqual(first.requestedAt.getTime());
        // The run ended nothing, and the answer says so: the request it found is replaced.
        expect(await during(async () => expect(await store.completeReloads(began)).toEqual([]))).toEqual([]);
        expect(await reloads.newest(PRF)).toEqual(joined);
        const next = await store.pendingReloads();
        expect(next).toHaveLength(1);
        expect(BigInt(next[0])).toBeGreaterThan(BigInt(began[0]));
        const end = async () => expect(await store.completeReloads([...began, ...next])).toEqual(next);
        expect(await during(end)).toEqual(eventOf(PRF));
        expect((await reloads.newest(PRF)).doneAt).not.toBeNull();
      });

      it('each of two that asked at the same time by a name of its own, also when one of them asks again', async () => {
        const nameOf = async (account: string) => {
          const [{ key }] = await source.query(
            `SELECT ${RELOAD_KEY} AS "key" FROM "deuro_frankencoin_reload" WHERE "wallet_account_id" = $1`,
            [account],
          );
          return key as string;
        };
        const holder = source.createQueryRunner();
        await holder.startTransaction();
        let asked: Promise<unknown>;
        let released: string;
        try {
          await holder.query(`SELECT pg_advisory_xact_lock(${RELOAD_ADVISORY_LOCK}::bigint)`);
          asked = Promise.all([reloads.request(PRF), reloads.request(PASSWORD)]);
          // Both wait for the request before them, which has not committed yet.
          const waiting = `SELECT 1 FROM pg_locks WHERE "locktype" = 'advisory' AND "objid" = $1 AND NOT "granted"`;
          await pollUntil(async () => (await source.query(waiting, [RELOAD_ADVISORY_LOCK])).length === 2);
          [{ released }] = await holder.query(`SELECT ${microsecondsOf('clock_timestamp()')} AS "released"`);
        } finally {
          await holder.commitTransaction();
          await holder.release();
        }
        await asked;
        const began = await store.pendingReloads();
        const [first, second] = [await nameOf(PRF), await nameOf(PASSWORD)];
        expect([...began].sort()).toEqual([first, second].sort());
        expect(first).not.toBe(second);
        // Each took its time only once it was its turn.
        began.forEach((key) => expect(BigInt(key)).toBeGreaterThan(BigInt(released)));
        // The name a request had before it was replaced is not that of the other one, which the run ends.
        await reloads.request(PRF);
        expect(await store.completeReloads(began)).toEqual([second]);
        expect(await store.pendingReloads()).toEqual([await nameOf(PRF)]);
      });

      it('and tell the sync service of every request by the name it finds it pending with', async () => {
        await listen.query(`LISTEN "${DEURO_FRANKENCOIN_RELOAD_CHANNEL}"`);
        // The time zone of a connection changes nothing.
        const elsewhere = new SyncDatabase(
          new Pool({ connectionString: testDatabaseUrl(), options: '-c TimeZone=Asia/Tokyo' }),
        );
        try {
          for (let count = 0; count < 2; count += 1) {
            const heard = await during(() => reloads.request(PRF));
            const pending = await store.pendingReloads();
            expect(pending).toEqual([expect.stringMatching(/^\d{16}$/)]);
            expect(await new DeuroFrankencoinStore(elsewhere).pendingReloads()).toEqual(pending);
            expect(heard.sort()).toEqual([...pending, ...eventOf(PRF)].sort());
          }
        } finally {
          await elsewhere.close();
          await listen.query(`UNLISTEN "${DEURO_FRANKENCOIN_RELOAD_CHANNEL}"`);
        }
      });

      it('and of an end never by a write of wallet-api, which may not touch it', async () => {
        const table = '"deuro_frankencoin_reload"';
        const refused = [
          `UPDATE ${table} SET "done_at" = now()`,
          `UPDATE ${table} SET "done_at" = NULL`,
          `UPDATE ${table} SET "requested_at" = now(), "done_at" = now()`,
          `INSERT INTO ${table} ("wallet_account_id", "requested_at", "done_at") VALUES ('${PASSWORD}', now(), now())`,
        ];
        const tryAll = async () => {
          for (const sql of refused) {
            await expect(api.query(sql)).rejects.toThrow('permission denied');
          }
        };
        await reloads.request(PRF);
        expect(await during(tryAll)).toEqual([]);
        expect((await reloads.newest(PRF)).doneAt).toBeNull();
        expect(await during(complete)).toEqual(eventOf(PRF));
        const done = await reloads.newest(PRF);
        expect(await during(tryAll)).toEqual([]);
        expect(await reloads.newest(PRF)).toEqual(done);
        // Its only write of the row is a request: the event of that one, and the database clears the end.
        expect(await during(() => api.query(`UPDATE ${table} SET "requested_at" = now()`))).toEqual(eventOf(PRF));
        expect((await reloads.newest(PRF)).doneAt).toBeNull();
        expect(await during(complete)).toEqual(eventOf(PRF));
      });

      describe('within the budget of the account', () => {
        const table = '"deuro_frankencoin_reload"';
        const rowOf = (account: string) =>
          source.query(`SELECT * FROM ${table} WHERE "wallet_account_id" = $1`, [account]);
        const spend = async (account: string) => {
          for (let count = 0; count < RELOADS_PER_MINUTE; count += 1) {
            expect(await reloads.request(account)).not.toBeNull();
          }
        };

        it('which two instances share, whatever reaches the database first', async () => {
          const other = connectAs(API_ROLE);
          try {
            const instances = [reloads, new ReloadStore(other)];
            const answers = await Promise.all(
              Array.from({ length: 2 * RELOADS_PER_MINUTE }, (_, index) => instances[index % 2].request(PRF)),
            );
            expect(answers.filter((answer) => answer !== null)).toHaveLength(RELOADS_PER_MINUTE);
            for (const instance of instances) {
              expect(await instance.request(PRF)).toBeNull();
            }
            // Another account has a budget of its own, and an instance that starts now finds the one spent as it is.
            expect(await reloads.request(PASSWORD)).not.toBeNull();
            const restarted = connectAs(API_ROLE);
            try {
              expect(await new ReloadStore(restarted).request(PRF)).toBeNull();
            } finally {
              await restarted.close();
            }
          } finally {
            await other.close();
          }
        });

        it.each([
          ['runs', false],
          ['is done', true],
        ])('and one more changes nothing and wakes nobody while the last reload %s', async (_case, isDone) => {
          await spend(PRF);
          if (isDone) {
            await complete();
          }
          const before = await rowOf(PRF);
          expect(before[0].done_at === null).toBe(!isDone);
          await listen.query(`LISTEN "${DEURO_FRANKENCOIN_RELOAD_CHANNEL}"`);
          try {
            expect(await during(async () => expect(await reloads.request(PRF)).toBeNull())).toEqual([]);
          } finally {
            await listen.query(`UNLISTEN "${DEURO_FRANKENCOIN_RELOAD_CHANNEL}"`);
          }
          expect(await rowOf(PRF)).toEqual(before);
        });

        it('which frees again for each request that is 60 seconds old', async () => {
          await spend(PRF);
          // The time passes by making the stored ones older: first of one request, then of all.
          await source.query(`UPDATE ${table} SET "accepted_at"[1] = "accepted_at"[1] - interval '60 seconds'`);
          expect(await reloads.request(PRF)).not.toBeNull();
          expect(await reloads.request(PRF)).toBeNull();
          await source.query(
            `UPDATE ${table} SET "accepted_at" =
               ARRAY(SELECT "at" - interval '60 seconds' FROM unnest("accepted_at") AS "at")`,
          );
          await spend(PRF);
          expect(await reloads.request(PRF)).toBeNull();
          expect((await rowOf(PRF))[0].accepted_at).toHaveLength(RELOADS_PER_MINUTE);
        });

        it('which neither side can write, nor the time of a request', async () => {
          await spend(PRF);
          const before = await rowOf(PRF);
          const insert = `INSERT INTO ${table} ("wallet_account_id", "requested_at", "accepted_at")`;
          for (const sql of [
            `UPDATE ${table} SET "accepted_at" = '{}'`,
            `UPDATE ${table} SET "requested_at" = now(), "accepted_at" = '{}'`,
            `${insert} VALUES ('${PASSWORD}', now(), '{}')`,
          ]) {
            for (const side of [api, sync]) {
              await expect(side.query(sql)).rejects.toThrow('permission denied');
            }
          }
          // A write past the statement of the route meets the same budget.
          await api.query(`UPDATE ${table} SET "requested_at" = now()`);
          expect(await rowOf(PRF)).toEqual(before);
          const ahead = `INSERT INTO ${table} ("wallet_account_id", "requested_at") VALUES ('${PASSWORD}', 'infinity')`;
          await api.query(ahead);
          const [{ requested_at, accepted_at }] = await rowOf(PASSWORD);
          expect(accepted_at).toEqual([requested_at]);
        });
      });

      it('each side with its own columns, and gone with the account', async () => {
        const insert = (columns: string, values: string) =>
          `INSERT INTO "deuro_frankencoin_reload" (${columns}) VALUES (${values})`;
        const asked = insert('"wallet_account_id", "requested_at"', `'${PASSWORD}', now()`);
        await reloads.request(PRF);
        for (const [role, sql, answer] of [
          [API_ROLE, asked, 'ok'],
          [API_ROLE, 'UPDATE "deuro_frankencoin_reload" SET "requested_at" = now()', 'ok'],
          [API_ROLE, 'DELETE FROM "deuro_frankencoin_reload"', 'permission denied'],
          [SYNC_ROLE, 'SELECT * FROM "deuro_frankencoin_reload"', 'ok'],
          [SYNC_ROLE, 'UPDATE "deuro_frankencoin_reload" SET "done_at" = now()', 'ok'],
          [SYNC_ROLE, 'UPDATE "deuro_frankencoin_reload" SET "requested_at" = now()', 'permission denied'],
          [SYNC_ROLE, asked, 'permission denied'],
          ...[RELOAD_ASKED_FUNCTION, RELOAD_CHANGED_FUNCTION].flatMap((name) =>
            [API_ROLE, SYNC_ROLE].map((role) => [role, `SELECT "${name}"()`, 'permission denied']),
          ),
        ]) {
          expect([sql, await asRole(role, sql)]).toEqual([sql, expect.stringContaining(answer)]);
        }
        await source.query('DELETE FROM "wallet_account" WHERE "id" = $1', [PRF]);
        expect(await reloads.newest(PRF)).toBeNull();
      });

      it('and go with their migration and come back', async () => {
        const migration = new DeuroFrankencoinReload1799555000000();
        const runner = source.createQueryRunner();
        try {
          await migration.down(runner);
          const gone = `SELECT to_regclass('deuro_frankencoin_reload') AS "table", to_regproc($1) AS "fn"`;
          for (const name of [RELOAD_ASKED_FUNCTION, RELOAD_CHANGED_FUNCTION]) {
            expect(await runner.query(gone, [name])).toEqual([{ table: null, fn: null }]);
          }
          await migration.up(runner);
          expect(await during(() => reloads.request(PRF))).toEqual(eventOf(PRF));
          expect(await during(complete)).toEqual(eventOf(PRF));
        } finally {
          await runner.release();
        }
      });
    });

    it('through a function neither role may call', async () => {
      for (const role of [API_ROLE, SYNC_ROLE]) {
        expect(await asRole(role, `SELECT "${CONTRACT_STATE_FUNCTION}"()`)).toContain('permission denied');
      }
      // The trigger itself needs no right of the writer.
      const write = `INSERT INTO "frankencoin_state" VALUES (1, 1, 1, 1, 1, now())`;
      expect(await asRole(SYNC_ROLE, write)).toBe('ok');
    });
  });

  it('go with the migration and come back', async () => {
    const migration = new DeuroFrankencoinState1799553700000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      for (const table of DEURO_FRANKENCOIN_TABLES) {
        expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
      }
      const functions = await runner.query('SELECT to_regproc($1) AS "fn"', [CONTRACT_STATE_FUNCTION]);
      expect(functions).toEqual([{ fn: null }]);
      await migration.up(runner);
      await store.save(stateAt(1));
      expect(await heights()).toEqual([1, 1, 1]);
    } finally {
      await runner.release();
    }
  });
});
