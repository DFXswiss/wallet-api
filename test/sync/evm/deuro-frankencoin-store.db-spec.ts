import { Client, Pool } from 'pg';
import { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { ContractStateStore } from '../../../src/deuro-frankencoin/contract-state.store';
import { RELOAD_TIME, reloadTimeOf } from '../../../src/deuro-frankencoin/reload-key';
import { ReloadStore } from '../../../src/deuro-frankencoin/reload.store';
import type { Hex } from '../../../src/evm/evm-hex';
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
import {
  DeuroFrankencoinReloadId1799577000000,
  RELOAD_NAMED_CHANNEL,
  RELOAD_NAMED_FUNCTION,
} from '../../../src/migrations/1799577000000-DeuroFrankencoinReloadId';
import {
  CONTRACT_BLOCK_FUNCTION,
  CONTRACT_KNOWN_FUNCTION,
  DeuroFrankencoinShares1799579400000,
} from '../../../src/migrations/1799579400000-DeuroFrankencoinShares';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
import { ContractState, DeuroFrankencoinStore, StoredBlock } from '../../../src/sync/evm/deuro-frankencoin-store';
import { DeuroFrankencoinJob, readContractState } from '../../../src/sync/evm/deuro-frankencoin.job';
import { rollBackAccounts } from '../../../src/sync/evm/evm-ledger-store';
import { EvmBlock, EvmBlockUnknown } from '../../../src/sync/evm/evm-provider';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { startSimulator } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const LARGEST = 2n ** 256n - 1n;
const hashOf = (value: number): Hex => `0x${value.toString(16).padStart(64, '0')}`;

/** A state whose values all tell its height. */
const stateAt = (height: number, value = BigInt(height)): ContractState => {
  const savings = { currentRatePpm: 70_000n, nextRatePpm: 0n, nextChange: 2n ** 40n - 1n, currentTicks: value };
  return {
    block: { height, hash: hashOf(height), time: new Date(height * 12_000) },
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
    store = new StoreOnChain(db);
    reader = new ContractStateStore(source);
  });

  /** Makes the block of each state one of the chain the head job knows before it stores it. */
  class StoreOnChain extends DeuroFrankencoinStore {
    async save(state: ContractState) {
      await source.query(
        `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', $1, $2)
         ON CONFLICT ("network_id", "height") DO UPDATE SET "hash" = EXCLUDED."hash"`,
        [state.block.height, state.block.hash],
      );
      return super.save(state);
    }
  }

  beforeEach(() =>
    source.query(
      'TRUNCATE "frankencoin_state", "deuro_savings_state", "evm_block", "evm_chain_head", "deuro_frankencoin_reorg"',
    ),
  );

  /** How a wallet-sync of before stores a state: of whatever block a node answered, which it does not look up. */
  async function saveBefore(height: number, value = 1, on: Queryable = db): Promise<void> {
    await on.query(
      `INSERT INTO "frankencoin_state" VALUES (1, $1, $1, $1, $2, now())
       ON CONFLICT ("id") DO UPDATE SET "equity" = EXCLUDED."equity", "height" = EXCLUDED."height"
       WHERE "frankencoin_state"."height" <= EXCLUDED."height"`,
      [value, height],
    );
    await on.query(
      `INSERT INTO "deuro_savings_state" SELECT v, 1, 1, 1, false, 1, 1, $1::bigint, now() FROM unnest(ARRAY['v2', 'v3']) v
       ON CONFLICT ("version") DO UPDATE SET "height" = EXCLUDED."height"
       WHERE "deuro_savings_state"."height" <= EXCLUDED."height"`,
      [height],
    );
  }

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

  const storedAt = (height: number): StoredBlock => ({ height, time: stateAt(height).block.time });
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
    expect(await store.save(stateAt(100))).toEqual(storedAt(100));
    expect(await store.save(stateAt(101))).toEqual(storedAt(101));
    expect(await heights()).toEqual([101, 101, 101]);
    // An older block of the chain: the answer is the one that stays stored.
    expect(await store.save(stateAt(99))).toEqual(storedAt(101));
    expect(await heights()).toEqual([101, 101, 101]);
    // Another block of the same height, after a reorg.
    await store.save(stateAt(101, 7n));
    expect((await reader.equity()).state).toEqual({ equity: 7n, totalSupply: 7n });
  });

  it('go with the block a reorg replaced, and take the state of a shorter chain then, but none read before', async () => {
    const own = new DeuroFrankencoinStore(db);
    const head = (block: EvmBlock, forkHeight: number | null = null) =>
      new EvmStore(db).saveHead('Ethereum', 900_000_001n, block, { forkHeight, anchor: null });
    expect(await own.head()).toBeNull();
    expect(await own.save(stateAt(103))).toBeNull();
    await head(stateAt(100).block);
    await head(stateAt(103).block);
    expect(await own.head()).toEqual(stateAt(103).block);
    expect(await own.save(stateAt(103))).toEqual(storedAt(103));
    // A reorg of later blocks, and one of another network, change nothing.
    await rollBackAccounts(db, 'Ethereum', 103);
    await rollBackAccounts(db, 'Base', 100);
    expect(await heights()).toEqual([103, 103, 103]);

    const other = { ...stateAt(101).block, hash: hashOf(7) };
    await head(other, 100);
    expect([await reader.equity(), await reader.savingsRates()]).toEqual([null, []]);
    // A read that began before the reorg ends after it.
    expect(await own.save(stateAt(103))).toBeNull();
    expect([await reader.equity(), await reader.savingsRates()]).toEqual([null, []]);
    expect(await own.save({ ...stateAt(101, 7n), block: other })).toEqual(storedAt(101));
    expect(await heights()).toEqual([101, 101, 101]);
    expect((await reader.equity()).state.equity).toBe(7n);
  });

  /** What is stored and what wallet-api answers of it. */
  const unknownAt = async (height: number) => {
    expect(
      await source.query(`SELECT "height"::integer AS "h", "block_hash" AS "hash" FROM "frankencoin_state"`),
    ).toEqual([{ h: height, hash: null }]);
    expect([await reader.equity(), await reader.savingsRates()]).toEqual([null, []]);
  };

  it.each([
    ['above every block of the chain', 105],
    ['at a block between', 102],
    ['at the same height', 101],
  ])('are no answer once a wallet-sync of before wrote over them %s, until the next read', async (_case, height) => {
    await store.save(stateAt(101));
    await store.save({ ...stateAt(101), block: stateAt(101).block });
    expect(await heights()).toEqual([101, 101, 101]);
    await saveBefore(height);
    await unknownAt(height);
    // Whatever its height, it gives way, also to a lower block of the chain.
    expect(await store.save(stateAt(100))).toEqual(storedAt(100));
    expect(await heights()).toEqual([100, 100, 100]);
  });

  it('are known only by a writer that held the block: no other value of the hash stays', async () => {
    await store.save(stateAt(101));
    for (const given of [`"block_hash"`, `'${hashOf(101)}'`, 'NULL']) {
      await source.query(`UPDATE "frankencoin_state" SET "block_hash" = ${given}`);
      await source.query(`UPDATE "deuro_savings_state" SET "block_hash" = ${given}`);
      await unknownAt(101);
    }
    await store.save(stateAt(101));
    expect(await heights()).toEqual([101, 101, 101]);
    // Its checkpoint decides too, also when a wallet-sync of before replaces it and removes no state.
    await source.query(`UPDATE "evm_block" SET "hash" = $1`, [hashOf(7)]);
    expect([await reader.equity(), await reader.savingsRates()]).toEqual([null, []]);
  });

  it('are read by wallet-api with the rights of its role', async () => {
    await store.save(stateAt(101));
    const api = SyncDatabase.connect(
      testDatabaseUrl(),
      new MemoryLogger(),
      (config) => new Pool({ ...config, options: `-c role=${API_ROLE}` }),
    );
    try {
      const own = new ContractStateStore(api);
      expect((await own.equity()).block.height).toBe(101);
      expect(await own.savingsRates()).toHaveLength(2);
    } finally {
      await api.close();
    }
  });

  /**
   * The provider has many nodes. After the reorg one of them is still on the replaced chain: without a hash it answers
   * the state of its own newest block, and for the new head it says that it has no such block.
   */
  it('are read on the chain of the stored head alone, whichever chain a node is on', async () => {
    const { simulator, provider } = await startSimulator();
    try {
      const [chain, ethereum] = [simulator.chain('Ethereum'), provider('Ethereum')];
      const heads = new EvmStore(db);
      const fork = chain.height();
      await heads.saveHead('Ethereum', 1n, await ethereum.block(fork), { forkHeight: null, anchor: null });
      chain.mine(3);
      const replaced = await ethereum.block('latest');
      const before = await readContractState(ethereum, replaced);
      await heads.saveHead('Ethereum', 1n, replaced, { forkHeight: null, anchor: null });
      let behind = 0;
      const asked: (EvmBlock | undefined)[] = [];
      const own = new DeuroFrankencoinStore(db);
      const save = jest.spyOn(own, 'save');
      const job = new DeuroFrankencoinJob({
        provider: {
          read: async (contract, data, block) => {
            asked.push(block);
            if (behind > 0 && block?.hash !== replaced.hash) {
              behind -= 1;
              throw new EvmBlockUnknown('no such block');
            }
            return ethereum.read(contract, data, block);
          },
        },
        store: own,
        confirmChain: async () => undefined,
        log: new MemoryLogger(),
        wait: async () => undefined,
      });
      await job.run();
      expect(await heights()).toEqual(Array(3).fill(fork + 3));

      chain.reorg(3);
      const canonical = await ethereum.block(fork + 2);
      await heads.saveHead('Ethereum', 1n, canonical, { forkHeight: fork, anchor: null });
      asked.length = 0;
      // No node on the new chain answers: nothing is stored.
      behind = Infinity;
      await expect(job.run()).rejects.toThrow('no such block');
      expect([await reader.equity(), await reader.savingsRates()]).toEqual([null, []]);
      // Nor is what was read before the reorg and ends only now.
      expect(await own.save(before)).toBeNull();
      // A wallet-sync of before takes the answer of that node. The run that reaches the new chain replaces it, though its
      // block is the lower one.
      await saveBefore(fork + 3);
      await unknownAt(fork + 3);
      behind = 2;
      save.mockClear();
      await job.run();
      expect(await heights()).toEqual(Array(3).fill(fork + 2));
      expect(save.mock.calls.map(([{ block }]) => block.hash)).toEqual([canonical.hash]);
      expect(new Set(asked.map((block) => block?.hash))).toEqual(new Set([canonical.hash]));
    } finally {
      await simulator.close();
    }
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
      block: { height, hash: hashOf(height), time: new Date(Date.now() - ageMs) },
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

    /** A wallet-sync of before writes between both parts, and no later run reads anything that would tell of it. */
    it('of a state that a reorg takes back, and again of one that only its second part finds', async () => {
      const heads = new EvmStore(db);
      for (const height of [100, 103]) {
        await heads.saveHead('Ethereum', 1n, aged(height, 0).block, { forkHeight: null, anchor: null });
      }
      await store.save(aged(103, 0));
      let parts = 0;
      const between = Object.assign(Object.create(db) as SyncDatabase, {
        transaction: async <T>(work: (tx: Queryable) => Promise<T>) => {
          parts += 1;
          if (parts === 2) {
            await db.transaction((tx) => saveBefore(103, 1, tx));
            // It is stored and no answer.
            expect(await source.query(`SELECT "height" FROM "frankencoin_state"`)).toEqual([{ height: '103' }]);
            expect([await reader.equity(), await reader.savingsRates()]).toEqual([null, []]);
            // Nor is one at the last valid block: it does not say which block it was read at.
            await source.query('TRUNCATE "frankencoin_state", "deuro_savings_state"');
            await db.transaction((tx) => saveBefore(100, 1, tx));
            await unknownAt(100);
            await db.transaction((tx) => saveBefore(103, 1, tx));
          }
          return db.transaction(work);
        },
      });
      const head = { ...aged(102, 0).block, hash: hashOf(7) };
      const reorg = (on: SyncDatabase) => () =>
        new EvmStore(on).saveHead('Ethereum', 1n, head, { forkHeight: 100, anchor: null });
      const heard = (await during(reorg(between))).filter((event) => event === EVENT);
      // The record of the reorg, the two first writes between, and the removal with the second part.
      expect([heard, await reader.equity()]).toEqual([[EVENT, EVENT, EVENT, EVENT], null]);
      // A reorg that finds no state in its second part tells nobody again.
      expect((await during(reorg(db))).filter((event) => event === EVENT)).toEqual([EVENT]);
    });

    it('of a state a wallet-sync of before wrote over, and of the same values once they are an answer again', async () => {
      await store.save(aged(101, 0));
      const over = () => db.transaction((tx) => saveBefore(101, 5, tx));
      expect(await during(over)).toEqual([EVENT]);
      // It writes again: there was no answer before either.
      expect(await during(over)).toEqual([]);
      expect(await sent(aged(101, 0))).toEqual([EVENT]);
      expect(await sent(aged(102, 0))).toEqual([]);
    });

    /** The store in a transaction that lets the other connection act right before its first row is written. */
    const storeAfter = (before: () => Promise<unknown>) => {
      let isFirst = true;
      const own = Object.assign(Object.create(db) as SyncDatabase, {
        transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
          db.transaction((tx) =>
            work({
              query: async <R>(sql: string, params?: readonly unknown[]) => {
                if (isFirst && sql.startsWith('INSERT INTO "frankencoin_state"')) {
                  isFirst = false;
                  await before();
                }
                return tx.query<R>(sql, params);
              },
            }),
          ),
      });
      return new DeuroFrankencoinStore(own);
    };
    const over = () => db.transaction((tx) => saveBefore(101, 5, tx));
    /** The same write, which commits only once the one of this version waits for it. */
    async function overOnceAwaited(): Promise<void> {
      const runner = source.createQueryRunner();
      await runner.startTransaction();
      await saveBefore(101, 5, { query: (sql: string, params?: unknown[]) => runner.query(sql, params) } as Queryable);
      void pollUntil(async () => {
        const [{ found }] = await source.query(
          `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT "granted" AND "pid" <> pg_backend_pid()) AS "found"`,
        );
        return found;
      })
        .then(() => runner.commitTransaction())
        .finally(() => runner.release());
    }

    it.each([
      ['commits after the write of this version began', over],
      ['is open until that one waits for it', overOnceAwaited],
    ])('of both, unknown and the same values again, when a write of before %s', async (_case, before) => {
      await store.save(aged(101, 0));
      const own = storeAfter(before);
      expect(await during(() => own.save(aged(101, 0)))).toEqual([EVENT, EVENT]);
      expect((await reader.equity()).state.equity).toBe(5n);
      expect(await reader.savingsRates()).toHaveLength(2);
    });

    it('of the same values of a lower block when a wallet-sync of before took the higher one back meanwhile', async () => {
      await store.save(aged(101, 0));
      await store.save(aged(103, 0));
      const own = storeAfter(() => source.query(`DELETE FROM "evm_block" WHERE "height" > 101`));
      expect(await during(() => own.save(aged(101, 0)))).toEqual([EVENT]);
      expect(await heights()).toEqual([101, 101, 101]);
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
      const connectAs = (role: string, max = 5) =>
        SyncDatabase.connect(
          testDatabaseUrl(),
          new MemoryLogger(),
          (config) => new Pool({ ...config, max, options: `-c role=${role}` }),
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

      type Ask = (on: Queryable, account: string) => Promise<unknown>;
      const request: Ask = (on, account) => new ReloadStore(on).request(account);
      /**
       * What runs beside this service during a rollout, before requests had an ID: the statement of that wallet-api, which
       * sends the time of the request, and those of that wallet-sync, which names the requests by it.
       */
      const requestOfBefore: Ask = (on, account) =>
        on.query(
          `WITH "bound" AS MATERIALIZED (
             SELECT set_config('lock_timeout', '200ms', true)
           ), "asked" AS (
             INSERT INTO "deuro_frankencoin_reload" AS "r" ("wallet_account_id", "requested_at")
             SELECT $1::uuid, clock_timestamp() FROM "bound"
             ON CONFLICT ("wallet_account_id") DO UPDATE SET "requested_at" = EXCLUDED."requested_at"
             RETURNING "r"."requested_at", "r"."done_at"
           )
           SELECT "asked".*, pg_notify($2, ${RELOAD_TIME}) IS NULL AS "notified" FROM "asked"`,
          [account, DEURO_FRANKENCOIN_RELOAD_CHANNEL],
        );
      const keysOf = (rows: { key: string }[]) => rows.map(({ key }) => key);
      const pendingOfBefore = async () =>
        keysOf(
          await sync.query(`SELECT ${RELOAD_TIME} AS "key" FROM "deuro_frankencoin_reload" WHERE "done_at" IS NULL`),
        );
      const completeOfBefore = async (keys: readonly string[]) =>
        keysOf(
          await sync.query(
            `UPDATE "deuro_frankencoin_reload" SET "done_at" = clock_timestamp()
             WHERE "done_at" IS NULL AND ${RELOAD_TIME} = ANY($1::text[]) RETURNING ${RELOAD_TIME} AS "key"`,
            [keys],
          ),
        );

      /** Does this work while the test also hears what wakes a wallet-sync, this one and the one before it. */
      async function heardBySync(work: () => Promise<unknown>): Promise<void> {
        const channels = [DEURO_FRANKENCOIN_RELOAD_CHANNEL, RELOAD_NAMED_CHANNEL];
        try {
          for (const channel of channels) {
            await listen.query(`LISTEN "${channel}"`);
          }
          await work();
        } finally {
          for (const channel of channels) {
            await listen.query(`UNLISTEN "${channel}"`);
          }
        }
      }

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
        expect(reloadTimeOf(next[0])).toBeGreaterThan(reloadTimeOf(began[0]));
        const end = async () => expect(await store.completeReloads([...began, ...next])).toEqual(next);
        expect(await during(end)).toEqual(eventOf(PRF));
        expect((await reloads.newest(PRF)).doneAt).not.toBeNull();
      });

      describe('while the clock of the database stands still', () => {
        /** The instant at which it stands, in microseconds: every request asks at it. */
        const INSTANT = 1_798_675_200_000_000;
        const CLOCK = 'pg_catalog.clock_timestamp()';
        /** The function as the migrations leave it. Its path is fixed, so only its text can name another clock. */
        let asked: string;

        beforeAll(async () => {
          await source.query('CREATE SCHEMA "stopped"');
          await source.query('GRANT USAGE ON SCHEMA "stopped" TO PUBLIC');
          await source.query(
            `CREATE FUNCTION "stopped"."clock"() RETURNS timestamptz LANGUAGE sql VOLATILE
             AS $$ SELECT timestamptz '1970-01-01 00:00:00+00' + ${INSTANT} * interval '1 microsecond' $$`,
          );
          const [{ text }] = await source.query('SELECT pg_get_functiondef($1::regproc) AS "text"', [
            RELOAD_ASKED_FUNCTION,
          ]);
          expect(text.split(CLOCK)).toHaveLength(3);
          asked = text;
          await source.query(asked.replaceAll(CLOCK, '"stopped"."clock"()'));
        });

        afterAll(async () => {
          if (asked) {
            await source.query(asked);
          }
          await source.query('DROP SCHEMA IF EXISTS "stopped" CASCADE');
        });

        /** How long after the instant these requests have their times, in microseconds. */
        const after = (keys: readonly string[]) => keys.map((key) => reloadTimeOf(key) - INSTANT).sort((a, b) => a - b);
        const timeOf = async (account: string, from: Queryable = db) => {
          const [{ key }] = await from.query<{ key: string }>(
            `SELECT ${RELOAD_TIME} AS "key" FROM "deuro_frankencoin_reload" WHERE "wallet_account_id" = $1`,
            [account],
          );
          return Number(key) - INSTANT;
        };

        it.each<[string, Ask, Ask]>([
          ['two of this wallet-api', request, request],
          ['one of the wallet-api before it, then one of this', requestOfBefore, request],
          ['one of this wallet-api, then one of the one before', request, requestOfBefore],
        ])('each at a time of its own, without waiting for each other: %s', async (_case, one, two) => {
          await api.transaction(async (tx) => {
            await one(tx, PRF);
            expect(await timeOf(PRF, tx)).toBe(0);
            // The first one has not committed, and the second one is through all the same.
            await two(api, PASSWORD);
            expect(await timeOf(PASSWORD)).toBe(1);
          });
          // Now both have committed, and no lock holds their times: the rows do.
          const began = await store.pendingReloads();
          expect(after(began)).toEqual([0, 1]);
          await one(api, PRF);
          expect(await timeOf(PRF)).toBe(2);
          expect(after(await store.completeReloads(began))).toEqual([1]);
          expect(after(await store.pendingReloads())).toEqual([2]);
        });

        it.each<[string, string, string, Ask, Ask]>([
          ['two accounts of this wallet-api', PRF, PASSWORD, request, request],
          ['the accounts the other way round', PASSWORD, PRF, request, request],
          ['the first one asks again through the wallet-api before it', PRF, PASSWORD, requestOfBefore, request],
          ['the second one asks through the wallet-api before it', PRF, PASSWORD, request, requestOfBefore],
        ])(
          'each by a name no other ever had, also at the time another one had before: %s',
          async (_case, first, second, again, other) => {
            const log = new MemoryLogger();
            const unused = (): Promise<never> => Promise.reject(new Error('this test only ends reloads'));
            const job = new DeuroFrankencoinJob({ provider: { read: unused }, store, confirmChain: unused, log });
            job.listening('0');
            // A run finds the request of the first account, whose notification arrived.
            await request(api, first);
            const began = await store.pendingReloads();
            expect(after(began)).toEqual([0]);
            job.reloadRequested(began[0]);
            // That account asks again, which frees its time, and the second one asks at it.
            await again(api, first);
            await other(api, second);
            expect([await timeOf(first), await timeOf(second)]).toEqual([1, 0]);
            // The run began before both, so it ends neither.
            await job.endReloads(began);
            const pending = await store.pendingReloads();
            expect(after(pending)).toEqual([0, 1]);
            expect(pending).not.toContain(began[0]);
            // The notification of the second account was lost, and those of the first one do not hide that.
            job.reloadRequested(pending.find((key) => reloadTimeOf(key) === INSTANT + 1));
            await job.endReloads(pending);
            expect(await store.pendingReloads()).toEqual([]);
            const fields = { job: job.name, reloads: 1 };
            expect(log.entries).toEqual([{ level: 'warn', message: 'evm reload event missed', fields }]);
          },
        );

        it('from many connections at once', async () => {
          const accounts = Array.from({ length: 50 }, (_, n) => `00000000-0000-4000-8000-0000000001${n + 10}`);
          await source.query(`INSERT INTO "wallet_account" ("id") SELECT unnest($1::uuid[])`, [accounts]);
          const other = connectAs(API_ROLE);
          try {
            await Promise.all(accounts.map((account, n) => request(n % 2 === 0 ? api : other, account)));
          } finally {
            await other.close();
          }
          expect(after(await store.pendingReloads())).toEqual(accounts.map((_, n) => n));
        });

        it('or not at all when no time is free, and then it answers that it is busy', async () => {
          const taken = `SELECT pg_advisory_xact_lock(${INSTANT} + n) FROM generate_series(0, ${RELOAD_TIME_TRIES - 1}) n`;
          await db.transaction(async (tx) => {
            await tx.query(taken);
            await expect(request(api, PRF)).rejects.toMatchObject(BUSY);
          });
          expect(await reloads.newest(PRF)).toBeNull();
          expect(await request(api, PRF)).not.toBeNull();
        });
      });

      it('at the time of the database, whatever path a connection searches', async () => {
        await source.query('CREATE SCHEMA "shadow"');
        await source.query('GRANT USAGE ON SCHEMA "shadow" TO PUBLIC');
        await source.query(
          `CREATE FUNCTION "shadow"."clock_timestamp"() RETURNS timestamptz LANGUAGE sql
           AS $$ SELECT timestamptz '2000-01-01' $$`,
        );
        try {
          await api.transaction(async (tx) => {
            await tx.query('SET LOCAL search_path = "shadow", "public", "pg_catalog"');
            await request(tx, PRF);
          });
          expect((await reloads.newest(PRF)).requestedAt.getUTCFullYear()).toBeGreaterThan(2000);
        } finally {
          await source.query('DROP SCHEMA "shadow" CASCADE');
        }
      });

      it('and waits for a lock of its own account alone, for a bounded time', async () => {
        const single = connectAs(API_ROLE, 1);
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

      it.each<[string, Ask]>([
        ['this wallet-api', request],
        ['the wallet-api before it', requestOfBefore],
      ])('and tell each wallet-sync of every request by the name it finds it pending with: %s', async (_case, ask) => {
        // The time zone of a connection changes nothing.
        const elsewhere = new SyncDatabase(
          new Pool({ connectionString: testDatabaseUrl(), options: '-c TimeZone=Asia/Tokyo' }),
        );
        try {
          await heardBySync(async () => {
            for (const end of [
              async () => store.completeReloads(await store.pendingReloads()),
              // The wallet-sync before this one, which runs beside it during a rollout.
              async () => completeOfBefore(await pendingOfBefore()),
            ]) {
              const heard = await during(() => ask(api, PRF));
              const [pending, before] = [await store.pendingReloads(), await pendingOfBefore()];
              expect(pending).toEqual([expect.stringMatching(/^[0-9a-f-]{36}:\d{16}$/)]);
              expect(before).toEqual([pending[0].split(':')[1]]);
              expect(await new DeuroFrankencoinStore(elsewhere).pendingReloads()).toEqual(pending);
              expect(heard.sort()).toEqual([...pending, ...before, ...eventOf(PRF)].sort());
              // Its end wakes no wallet-sync.
              expect(await during(async () => expect(await end()).toHaveLength(1))).toEqual(eventOf(PRF));
              expect(await store.pendingReloads()).toEqual([]);
            }
          });
        } finally {
          await elsewhere.close();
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
            const answers: unknown[] = [];
            // One instance sends one request of an account at a time.
            for (let count = 0; count < RELOADS_PER_MINUTE; count += 1) {
              answers.push(...(await Promise.all(instances.map((instance) => instance.request(PRF)))));
            }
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
          await heardBySync(async () => {
            expect(await during(async () => expect(await reloads.request(PRF)).toBeNull())).toEqual([]);
          });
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

        it('which neither side can write, nor the time or the ID of a request', async () => {
          await spend(PRF);
          const before = await rowOf(PRF);
          const insert = `INSERT INTO ${table} ("wallet_account_id", "requested_at", "accepted_at")`;
          for (const sql of [
            `UPDATE ${table} SET "accepted_at" = '{}'`,
            `UPDATE ${table} SET "requested_at" = now(), "accepted_at" = '{}'`,
            `${insert} VALUES ('${PASSWORD}', now(), '{}')`,
            `UPDATE ${table} SET "request_id" = gen_random_uuid()`,
            `UPDATE ${table} SET "requested_at" = now(), "request_id" = gen_random_uuid()`,
            `INSERT INTO ${table} ("wallet_account_id", "requested_at", "request_id")
             VALUES ('${PASSWORD}', now(), gen_random_uuid())`,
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
          ...[RELOAD_ASKED_FUNCTION, RELOAD_CHANGED_FUNCTION, RELOAD_NAMED_FUNCTION].flatMap((name) =>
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
        const id = new DeuroFrankencoinReloadId1799577000000();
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
          await id.down(runner);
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
          await applied(id, runner);
        } finally {
          await runner.release();
        }
      });

      it('and get an ID from the migration, each row one of its own, and nobody is told', async () => {
        const id = new DeuroFrankencoinReloadId1799577000000();
        const runner = source.createQueryRunner();
        try {
          await reloads.request(PRF);
          await complete();
          await reloads.request(PASSWORD);
          const before = await pendingOfBefore();
          await id.down(runner);
          // Without the migration a request works as before it, and only the wallet-sync of before hears of it.
          expect(await during(() => reloads.request(PASSWORD))).toEqual(eventOf(PASSWORD));
          const joined = await pendingOfBefore();
          expect(joined).not.toEqual(before);
          await heardBySync(async () => expect(await during(() => applied(id, runner))).toEqual([]));
          const count = 'SELECT count(DISTINCT "request_id")::int AS "ids" FROM "deuro_frankencoin_reload"';
          expect(await runner.query(count)).toEqual([{ ids: 2 }]);
          // The pending one is still the same request, and the next run ends it.
          expect(await pendingOfBefore()).toEqual(joined);
          expect(await during(complete)).toEqual(eventOf(PASSWORD));
          // From then on only the trigger gives an ID.
          await runner.query(`ALTER TABLE "deuro_frankencoin_reload" DISABLE TRIGGER "${RELOAD_ASKED_FUNCTION}"`);
          await source.query('DELETE FROM "deuro_frankencoin_reload"');
          const without = `INSERT INTO "deuro_frankencoin_reload" VALUES ('${PRF}', now(), NULL, '{}')`;
          await expect(runner.query(without)).rejects.toThrow('"request_id"');
        } finally {
          await runner.query(`ALTER TABLE "deuro_frankencoin_reload" ENABLE TRIGGER "${RELOAD_ASKED_FUNCTION}"`);
          await runner.release();
        }
      });

      it.each<[string, Ask]>([
        ['this wallet-api', request],
        ['the wallet-api before it', requestOfBefore],
      ])('and are served before the migration of their ID, and by the run after it: %s', async (_case, ask) => {
        const id = new DeuroFrankencoinReloadId1799577000000();
        const runner = source.createQueryRunner();
        const { simulator, provider } = await startSimulator();
        const [chain, ethereum] = [simulator.chain('Ethereum'), provider('Ethereum')];
        const log = new MemoryLogger();
        let duringRead = async (): Promise<void> => undefined;
        const job = new DeuroFrankencoinJob({
          provider: {
            read: async (contract, data, block) => {
              await duringRead();
              return ethereum.read(contract, data, block);
            },
          },
          store,
          confirmChain: async () => undefined,
          log,
        });
        /** The run of a new head, which stores the state of its block. */
        const runForHead = async () => {
          chain.mine();
          const head = await ethereum.block('latest');
          await new EvmStore(sync).saveHead('Ethereum', 1n, head, { forkHeight: null, anchor: null });
          job.headStored(chain.height());
          await job.run();
          expect((await reader.equity()).block.height).toBe(chain.height());
        };
        try {
          await id.down(runner);
          job.listening('0');
          await heardBySync(async () => {
            for (const account of [PRF, PASSWORD]) {
              const heard = await during(() => ask(api, account));
              const began = await store.pendingReloads();
              expect(began).toEqual([expect.stringMatching(/^\d{16}$/)]);
              expect(heard.sort()).toEqual([...began, ...eventOf(account)].sort());
              job.reloadRequestedAt(began[0]);
              await runForHead();
              expect((await reloads.newest(account)).doneAt).not.toBeNull();
            }
          });
          // Both ask again, and the migration commits while the run is in flight that found them by their times.
          await ask(api, PRF);
          await ask(api, PASSWORD);
          (await store.pendingReloads()).forEach((time) => job.reloadRequestedAt(time));
          duringRead = () => applied(id, runner);
          await runForHead();
          const named = expect.stringMatching(/^[0-9a-f-]{36}:\d{16}$/);
          expect(await store.pendingReloads()).toEqual([named, named]);
          // The run of the next head ends both, and only the two accounts are told.
          duringRead = async () => undefined;
          const told = (await during(runForHead)).filter((event) => !event.startsWith('*:'));
          expect(told.sort()).toEqual([...eventOf(PRF), ...eventOf(PASSWORD)].sort());
          expect(await store.pendingReloads()).toEqual([]);
          expect(log.entries).toEqual([]);
        } finally {
          await runner.release();
          await simulator.close();
        }
      });

      it('and go with their migrations and come back', async () => {
        const migration = new DeuroFrankencoinReload1799555000000();
        const later = [new DeuroFrankencoinReloadTime1799562000000(), new DeuroFrankencoinReloadId1799577000000()];
        const runner = source.createQueryRunner();
        try {
          for (const each of [...later].reverse()) {
            await each.down(runner);
          }
          await migration.down(runner);
          const gone = `SELECT to_regclass('deuro_frankencoin_reload') AS "table", to_regproc($1) AS "fn"`;
          for (const name of [RELOAD_ASKED_FUNCTION, RELOAD_CHANGED_FUNCTION, RELOAD_NAMED_FUNCTION]) {
            expect(await runner.query(gone, [name])).toEqual([{ table: null, fn: null }]);
          }
          await migration.up(runner);
          for (const each of later) {
            await applied(each, runner);
          }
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
        expect(await asRole(role, `SELECT "${CONTRACT_BLOCK_FUNCTION}"()`)).toContain('permission denied');
        expect(await asRole(role, `SELECT "${CONTRACT_KNOWN_FUNCTION}"()`)).toContain('permission denied');
      }
      // The trigger itself needs no right of the writer.
      const write = `INSERT INTO "frankencoin_state" VALUES (1, 1, 1, 1, 1, now())`;
      expect(await asRole(SYNC_ROLE, write)).toBe('ok');
    });
  });

  it('go with the migration and come back', async () => {
    const migration = new DeuroFrankencoinState1799553700000();
    // It adds a column and triggers to these tables: it goes before them and comes back after them.
    const shares = new DeuroFrankencoinShares1799579400000();
    const runner = source.createQueryRunner();
    try {
      await shares.down(runner);
      // Without the column the same service stores on, and nothing of it is known once the column is there.
      await store.save(stateAt(3));
      await store.save(stateAt(2));
      expect(await runner.query('SELECT "height" FROM "frankencoin_state"')).toEqual([{ height: '3' }]);
      await shares.up(runner);
      await unknownAt(3);
      await store.save(stateAt(2));
      expect(await heights()).toEqual([2, 2, 2]);
      await shares.down(runner);
      await migration.down(runner);
      for (const table of DEURO_FRANKENCOIN_TABLES) {
        expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
      }
      const functions = await runner.query('SELECT to_regproc($1) AS "fn"', [CONTRACT_STATE_FUNCTION]);
      expect(functions).toEqual([{ fn: null }]);
      await migration.up(runner);
      await shares.up(runner);
      await store.save(stateAt(1));
      expect(await heights()).toEqual([1, 1, 1]);
    } finally {
      await runner.release();
    }
  });
});
