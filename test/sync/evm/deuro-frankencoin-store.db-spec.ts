import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { ContractStateStore } from '../../../src/deuro-frankencoin/contract-state.store';
import {
  DEURO_FRANKENCOIN_TABLES,
  DeuroFrankencoinState1799553700000,
} from '../../../src/migrations/1799553700000-DeuroFrankencoinState';
import type { SyncDatabase } from '../../../src/sync/database';
import { ContractState, DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { freshSchema, syncDatabase } from '../support/database';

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
    await store.save(stateAt(100));
    await store.save(stateAt(101));
    expect(await heights()).toEqual([101, 101, 101]);
    // A node that is behind.
    await store.save(stateAt(99));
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

  it('go with the migration and come back', async () => {
    const migration = new DeuroFrankencoinState1799553700000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      for (const table of DEURO_FRANKENCOIN_TABLES) {
        expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
      }
      await migration.up(runner);
      await store.save(stateAt(1));
      expect(await heights()).toEqual([1, 1, 1]);
    } finally {
      await runner.release();
    }
  });
});
