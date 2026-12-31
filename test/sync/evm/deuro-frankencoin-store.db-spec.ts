import { Client, Pool } from 'pg';
import { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { ContractStateStore } from '../../../src/deuro-frankencoin/contract-state.store';
import { RELOAD_KEY } from '../../../src/deuro-frankencoin/reload-key';
import { ReloadStore } from '../../../src/deuro-frankencoin/reload.store';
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
import {
  DeuroFrankencoinReloadTime1799562000000,
  RELOAD_TIME_INDEX,
  RELOAD_TIME_TRIES,
} from '../../../src/migrations/1799562000000-DeuroFrankencoinReloadTime';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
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
      const connectAs = (role: string, options = '', max = 5) =>
        SyncDatabase.connect(
          testDatabaseUrl(),
          new MemoryLogger(),
          (config) => new Pool({ ...config, max, options: `-c role=${role} ${options}` }),
        );
      const BUSY = { status: 503, response: { code: 'ContractReloadBusy', retryAfter: 1 } };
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

      describe('by a name of its own', () => {
        /** The instant at which the clock of these connections stands, in microseconds: every request asks at it. */
        const INSTANT = 1_798_675_200_000_000n;
        const later = (microseconds: number) => String(INSTANT + BigInt(microseconds));
        type Ask = (on: Queryable, account: string) => Promise<unknown>;
        let stopped: SyncDatabase;

        beforeAll(async () => {
          // An unqualified function is looked up along the search path, which these connections begin with this schema.
          await source.query('CREATE SCHEMA "stopped"');
          await source.query('GRANT USAGE ON SCHEMA "stopped" TO PUBLIC');
          await source.query(
            `CREATE FUNCTION "stopped"."clock_timestamp"() RETURNS timestamptz LANGUAGE sql VOLATILE
             AS $$ SELECT timestamptz '1970-01-01 00:00:00+00' + ${INSTANT} * interval '1 microsecond' $$`,
          );
          stopped = connectAs(API_ROLE, '-c search_path=stopped,public,pg_catalog');
        });

        afterAll(async () => {
          await stopped?.close();
          await source.query('DROP SCHEMA IF EXISTS "stopped" CASCADE');
        });

        const nameOf = async (account: string, from: Queryable = db) => {
          const [{ key }] = await from.query<{ key: string }>(
            `SELECT ${RELOAD_KEY} AS "key" FROM "deuro_frankencoin_reload" WHERE "wallet_account_id" = $1`,
            [account],
          );
          return key;
        };
        /** The statement of the wallet-api before this one, which runs beside the new one during a rollout. */
        const requestOfBefore: Ask = (on, account) =>
          on.query(
            `WITH "turn" AS MATERIALIZED (
               SELECT pg_advisory_xact_lock(481201050::bigint)
             ), "asked" AS (
               INSERT INTO "deuro_frankencoin_reload" AS "r" ("wallet_account_id", "requested_at")
               SELECT $1::uuid, clock_timestamp() FROM "turn"
               ON CONFLICT ("wallet_account_id") DO UPDATE SET "requested_at" = EXCLUDED."requested_at"
               RETURNING "r"."requested_at", "r"."done_at"
             )
             SELECT "asked".*, pg_notify($2, ${RELOAD_KEY}) IS NULL AS "notified" FROM "asked"`,
            [account, DEURO_FRANKENCOIN_RELOAD_CHANNEL],
          );
        const request: Ask = (on, account) => new ReloadStore(on).request(account);

        it.each<[string, Ask, Ask]>([
          ['two of this wallet-api', request, request],
          ['one of the wallet-api before it, then one of this', requestOfBefore, request],
          ['one of this wallet-api, then one of the one before', request, requestOfBefore],
        ])('at the same instant, without waiting for each other: %s', async (_case, one, two) => {
          await stopped.transaction(async (tx) => {
            await one(tx, PRF);
            expect(await nameOf(PRF, tx)).toBe(later(0));
            // The first one has not committed, and the second one is through all the same.
            await two(stopped, PASSWORD);
            expect(await nameOf(PASSWORD)).toBe(later(1));
          });
          // Now both have committed, and no lock holds their times: the rows do.
          expect((await store.pendingReloads()).sort()).toEqual([later(0), later(1)]);
          const began = await store.pendingReloads();
          await one(stopped, PRF);
          expect(await nameOf(PRF)).toBe(later(2));
          // The name a request had before it was replaced is not that of the other one, which the run ends.
          expect(await store.completeReloads(began)).toEqual([later(1)]);
          expect(await store.pendingReloads()).toEqual([later(2)]);
        });

        it('at the same instant from many connections at once', async () => {
          const accounts = Array.from({ length: 50 }, (_, n) => `00000000-0000-4000-8000-0000000001${n + 10}`);
          await source.query(`INSERT INTO "wallet_account" ("id") SELECT unnest($1::uuid[])`, [accounts]);
          const other = connectAs(API_ROLE, '-c search_path=stopped,public,pg_catalog');
          try {
            await Promise.all(accounts.map((account, n) => request(n % 2 === 0 ? stopped : other, account)));
          } finally {
            await other.close();
          }
          expect((await store.pendingReloads()).sort()).toEqual(accounts.map((_, n) => later(n)));
        });

        it('or not at all when none is free, and then it answers that it is busy', async () => {
          const taken = `SELECT pg_advisory_xact_lock(${INSTANT} + n) FROM generate_series(0, ${RELOAD_TIME_TRIES - 1}) n`;
          await db.transaction(async (tx) => {
            await tx.query(taken);
            await expect(request(stopped, PRF)).rejects.toMatchObject(BUSY);
          });
          expect(await reloads.newest(PRF)).toBeNull();
          expect(await request(stopped, PRF)).not.toBeNull();
        });
      });

      it('and waits for a lock of its own account alone, for a bounded time', async () => {
        const single = connectAs(API_ROLE, '', 1);
        const one = new ReloadStore(single);
        try {
          for (const [account, other] of [
            [PRF, PASSWORD],
            [PASSWORD, PRF],
          ]) {
            await db.transaction(async (tx) => {
              // The end of the reload of the account has not committed, as when the sync service stalls.
              await one.request(account);
              await tx.query(`UPDATE "deuro_frankencoin_reload" SET "done_at" = now() WHERE "wallet_account_id" = $1`, [
                account,
              ]);
              await expect(one.request(account)).rejects.toMatchObject(BUSY);
              expect(await one.request(other)).not.toBeNull();
            });
            expect((await reloads.newest(account)).doneAt).not.toBeNull();
            expect(await one.request(account)).not.toBeNull();
          }
          // The bound ends with the statement: the connection keeps none for what it runs next.
          expect(await single.query('SHOW lock_timeout')).toEqual([{ lock_timeout: '0' }]);
        } finally {
          await single.close();
        }
      });

      it('and is refused for its budget although the request of another account has not committed', async () => {
        for (let count = 0; count < RELOADS_PER_MINUTE; count += 1) {
          await reloads.request(PRF);
        }
        await api.transaction(async (tx) => {
          expect(await new ReloadStore(tx).request(PASSWORD)).not.toBeNull();
          expect(await reloads.request(PRF)).toBeNull();
        });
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

      /** Applies the migration in one transaction, as TypeORM does. */
      async function applied(migration: MigrationInterface, runner: QueryRunner): Promise<void> {
        await runner.startTransaction();
        await migration.up(runner);
        await runner.commitTransaction();
      }

      it('and get times of their own from the migration, where the clock had given some the same', async () => {
        const table = '"deuro_frankencoin_reload"';
        const [THIRD, FOURTH] = ['00000000-0000-4000-8000-0000000000e3', '00000000-0000-4000-8000-0000000000e4'];
        await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [THIRD, FOURTH]);
        const migration = new DeuroFrankencoinReloadTime1799562000000();
        const runner = source.createQueryRunner();
        const same = `timestamptz '2026-01-01 00:00:00.000001+00'`;
        const pastTheTrigger = (sql: string) =>
          runner.query(
            `ALTER TABLE ${table} DISABLE TRIGGER "${RELOAD_ASKED_FUNCTION}"; ${sql};
             ALTER TABLE ${table} ENABLE TRIGGER "${RELOAD_ASKED_FUNCTION}"`,
          );
        const rows = () =>
          runner.query(
            `SELECT "wallet_account_id" AS "account", "done_at" IS NULL AS "pending", cardinality("accepted_at") AS "used",
               (extract(epoch FROM "requested_at" - ${same}) * 1000000)::int AS "after"
             FROM ${table} ORDER BY 1`,
          );
        try {
          await migration.down(runner);
          await pastTheTrigger(
            `INSERT INTO ${table} VALUES ('${PRF}', ${same}, now(), ARRAY[${same}]),
               ('${PASSWORD}', ${same}, NULL, ARRAY[${same}]), ('${THIRD}', ${same}, now(), ARRAY[${same}]),
               ('${FOURTH}', ${same} + interval '1 microsecond', NULL, ARRAY[${same}])`,
          );
          expect(await during(() => applied(migration, runner))).toEqual([]);
          // The pending one keeps the time the sync service may know, and no other row takes that of the fourth.
          expect(await rows()).toEqual([
            { account: PRF, pending: false, used: 1, after: 2 },
            { account: PASSWORD, pending: true, used: 1, after: 0 },
            { account: THIRD, pending: false, used: 1, after: 3 },
            { account: FOURTH, pending: true, used: 1, after: 1 },
          ]);
          // The trigger works again, and the index refuses what would get past it.
          expect(await during(() => reloads.request(PRF))).toEqual(eventOf(PRF));
          await runner.startTransaction();
          const twice = pastTheTrigger(`UPDATE ${table} SET "requested_at" = ${same}`);
          await expect(twice).rejects.toThrow(RELOAD_TIME_INDEX);
          await runner.rollbackTransaction();
          // Without the migration the budget of before still holds.
          await migration.down(runner);
          for (let count = 1; count < RELOADS_PER_MINUTE; count += 1) {
            expect(await reloads.request(PRF)).not.toBeNull();
          }
          expect(await reloads.request(PRF)).toBeNull();
          await applied(migration, runner);
        } finally {
          await runner.release();
        }
      });

      it('and go with their migrations and come back', async () => {
        const migration = new DeuroFrankencoinReload1799555000000();
        const time = new DeuroFrankencoinReloadTime1799562000000();
        const runner = source.createQueryRunner();
        try {
          await time.down(runner);
          await migration.down(runner);
          const gone = `SELECT to_regclass('deuro_frankencoin_reload') AS "table", to_regproc($1) AS "fn"`;
          for (const name of [RELOAD_ASKED_FUNCTION, RELOAD_CHANGED_FUNCTION]) {
            expect(await runner.query(gone, [name])).toEqual([{ table: null, fn: null }]);
          }
          await migration.up(runner);
          await applied(time, runner);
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
