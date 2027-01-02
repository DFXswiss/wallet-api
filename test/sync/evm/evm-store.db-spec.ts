import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { ContractStateStore } from '../../../src/deuro-frankencoin/contract-state.store';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS, EVM_NETWORK_IDS } from '../../../src/evm/evm-networks';
import {
  EVM_CHAIN_API_READS,
  EVM_CHAIN_TABLES,
  EVM_SYNC_REGISTRY_READS,
  EvmChain1799531400000,
} from '../../../src/migrations/1799531400000-EvmChain';
import { EvmLiveHeads1799557300000 } from '../../../src/migrations/1799557300000-EvmLiveHeads';
import type { SyncDatabase } from '../../../src/sync/database';
import { DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { EvmHeadJob } from '../../../src/sync/evm/evm-head.job';
import type { EvmProvider } from '../../../src/sync/evm/evm-provider';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { freshSchema, syncDatabase } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const hash = (height: number, fork = 0): Hex => `0x${fork}${height.toString(16).padStart(63, '0')}`;
const block = (height: number, fork = 0) => ({ height, hash: hash(height, fork), time: new Date(height * 1000) });

describe('the EVM chain tables', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let store: EvmStore;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
    store = new EvmStore(db);
  });

  beforeEach(() => source.query('TRUNCATE "evm_chain_head", "evm_block", "evm_fee"'));

  afterAll(async () => {
    await db?.close();
    await source?.destroy();
  });

  const heights = async (network: 'Base' | 'Polygon' = 'Base') =>
    (await store.checkpoints(network)).map((checkpoint) => checkpoint.height);

  const databaseTime = async (): Promise<number> =>
    (await source.query('SELECT clock_timestamp() AS "time"'))[0].time.getTime();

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

  it('stores a head, the next one, and a reorg, each network for itself', async () => {
    expect(await store.syncedAt('Base')).toBeNull();
    await store.saveHead('Polygon', 137n, block(500), { forkHeight: null, anchor: null });
    await store.saveHead('Base', 8453n, block(100), { forkHeight: null, anchor: block(70) });
    await store.saveHead('Base', 8453n, block(108), { forkHeight: null, anchor: null });
    // The same head again only confirms it: `synced_at` is the time of that write, on the clock of the database.
    const before = await databaseTime();
    await store.saveHead('Base', 8453n, block(108), { forkHeight: null, anchor: null });
    const after = await databaseTime();
    expect(await heights()).toEqual([108, 100, 70]);
    expect(await store.newestCheckpoint('Base')).toEqual({ height: 108, hash: hash(108) });
    const syncedAt = (await store.syncedAt('Base')).getTime();
    expect(syncedAt).toBeGreaterThanOrEqual(before);
    expect(syncedAt).toBeLessThanOrEqual(after);

    await store.saveHead('Base', 8453n, block(107, 1), { forkHeight: 100, anchor: null });
    expect(await store.checkpoints('Base')).toEqual([
      { height: 107, hash: hash(107, 1) },
      { height: 100, hash: hash(100) },
      { height: 70, hash: hash(70) },
    ]);
    const heads = await source.query('SELECT * FROM "evm_chain_head" ORDER BY "network_id"');
    expect(heads).toMatchObject([
      { network_id: 'Base', chain_id: '8453', height: '107', hash: hash(107, 1), block_time: new Date(107_000) },
      { network_id: 'Polygon', chain_id: '137', height: '500' },
    ]);
    expect(await heights('Polygon')).toEqual([500]);
  });

  it('keeps when the provider was last asked for its newest block, also with one it only told of', async () => {
    const save = (height: number, checkedAt?: string | null) =>
      store.saveHead('Base', 8453n, block(height), { forkHeight: null, anchor: null, checkedAt });
    const checked = async () =>
      (await source.query(`SELECT "checked_at" AS "at" FROM "evm_chain_head" WHERE "network_id" = 'Base'`))[0].at;
    await save(100);
    expect(await checked()).toBeNull();
    const { now } = await store.waitingRequests('Base');
    await save(101, now);
    const at = await checked();
    expect(at).toBeInstanceOf(Date);
    await save(102, null);
    expect(await checked()).toEqual(at);
    await save(102, '2020-01-01 00:00:00+00');
    expect(await checked()).toEqual(at);
  });

  it('stores nothing of a head that fails half way', async () => {
    await store.saveHead('Base', 8453n, block(100), { forkHeight: null, anchor: null });
    await expect(store.saveHead('Base', 0n, block(99, 1), { forkHeight: 90, anchor: null })).rejects.toThrow();
    expect(await heights()).toEqual([100]);
  });

  it('keeps the checkpoints of a day, always the newest one of confirmed depth, and one below it', async () => {
    const old = (height: number, hours: number) =>
      source.query(
        `INSERT INTO "evm_block" ("network_id", "height", "hash", "created_at")
         VALUES ('Base', $1, $2, now() - make_interval(hours => $3))`,
        [height, hash(height), hours],
      );
    for (const height of [10, 20, 30]) {
      await old(height, 48);
    }
    // After a stop of two days only the new head is young.
    await old(1000, 0);
    await store.pruneCheckpoints('Base', 30);
    // None is of confirmed depth below 30, so the lowest one stays beside it.
    expect(await heights()).toEqual([1000, 30, 10]);
    // Not deep enough yet: 30 has to stay.
    await old(1029, 0);
    await store.pruneCheckpoints('Base', 30);
    expect(await heights()).toEqual([1029, 1000, 30, 10]);
    await old(1030, 0);
    await store.pruneCheckpoints('Base', 30);
    expect(await heights()).toEqual([1030, 1029, 1000, 30]);
    await store.pruneCheckpoints('Polygon', 30);
  });

  it('keeps the checkpoint of the stored contract state of Ethereum, however old, and no other one for it', async () => {
    await source.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash", "created_at")
       SELECT network, n, '0x' || lpad(to_hex(n), 64, '0'), now() - interval '2 days' + n * interval '1 second'
       FROM unnest(ARRAY['Ethereum', 'Base']) network, generate_series(1, 200) n`,
    );
    const savings = { currentRatePpm: 1n, nextRatePpm: 1n, nextChange: 1n, applyChangeFails: false };
    await new DeuroFrankencoinStore(db).save({
      block: { ...block(77), time: new Date(Date.now() - 48 * 3_600_000) },
      frankencoin: { equity: 1n, totalSupply: 1n, price: 1n },
      savings: (['v2', 'v3'] as const).map((version) => ({ version, ...savings, currentTicks: 1n, deuroEquity: 1n })),
    });
    const answered = new ContractStateStore(source);
    const isKnown = async () => [
      (await answered.equity())?.block.height,
      (await answered.savingsRates()).map((rate) => rate.block.height),
    ];
    expect(await isKnown()).toEqual([77, [77, 77]]);
    const left = async (network: string) =>
      (
        await source.query(
          `SELECT "height"::integer AS "h" FROM "evm_block" WHERE "network_id" = $1 AND "height" < 130`,
          [network],
        )
      )
        .map(({ h }: { h: number }) => h)
        .sort((a: number, b: number) => a - b);
    try {
      await store.pruneCheckpoints('Ethereum', 64);
      await store.pruneCheckpoints('Base', 64);
      expect(await left('Ethereum')).toEqual([72, 77]);
      expect(await left('Base')).toEqual([72]);
      // It is still known, so it is answered with its age.
      expect(await isKnown()).toEqual([77, [77, 77]]);
    } finally {
      await source.query('TRUNCATE "frankencoin_state", "deuro_savings_state", "evm_block"');
    }
  });

  it('keeps from which checkpoint on they are not compared with the chain yet', async () => {
    const change = { forkHeight: null as null, anchor: null as null };
    await store.saveHead('Base', 8453n, block(1_000), { ...change, unlinkedTo: 30 });
    expect(await store.unlinkedHeight('Base')).toBe(30);
    expect(await store.unlinkedHeight('Polygon')).toBeNull();
    await store.saveHead('Base', 8453n, block(1_000), { ...change, unlinkedTo: null });
    expect(await store.unlinkedHeight('Base')).toBeNull();
  });

  it('ends a reorg below a long outage, though a node that is behind still named the replaced head', async () => {
    let head = 1000;
    let isReplaced = false;
    let isBehind = false;
    let tip = 1;
    let now = 0;
    const onChain = (height: number) => block(height, height > 2300 ? tip : height >= 1000 && isReplaced ? 1 : 0);
    const provider = {
      block: async (at: 'latest' | number) => {
        const height = at === 'latest' ? head : at;
        return height === 1001 && isBehind ? block(height) : onChain(height);
      },
      header: async (height: number) => ({ hash: onChain(height).hash, parentHash: onChain(height - 1).hash }),
      ancestor: async (_hash: Hex, height: number) => onChain(height).hash,
      fees: async () => ({ baseFee: 1n, slow: 1n, normal: 1n, fast: 1n, height: null }),
      l1DataFee: async () => 0n,
    };
    const log = new MemoryLogger();
    const job = new EvmHeadJob({
      network: EVM_NETWORKS.Base,
      chainId: 8453n,
      provider: provider as unknown as EvmProvider,
      store,
      confirmChain: async () => undefined,
      metrics: new SyncMetrics(),
      log,
      now: () => now,
    });
    await job.run();
    head = 1001;
    await job.run();
    expect(await heights()).toEqual([1001, 1000, 970]);
    const transaction = hash(77);
    await source.query(
      `INSERT INTO "evm_transaction" ("network_id", "hash", "height", "block_time", "from", "success", "fee", "l1_fee")
       VALUES ('Base', $1, 1001, now(), '0x' || repeat('a', 40), true, 1, 0)`,
      [transaction],
    );
    try {
      // 1,300 blocks without a connection. The three checkpoints were stored within the same 15 seconds.
      await source.query(
        `UPDATE "evm_block" SET "created_at" = to_timestamp(floor(extract(epoch FROM now()) / 15) * 15 - 2700)
           + CASE WHEN "height" = 1001 THEN interval '2 s' ELSE interval '0 s' END`,
      );
      now += 2_700_000;
      head = 2301;
      isReplaced = true;
      isBehind = true;
      await job.run();
      // 1001 is of confirmed depth and gone from the chain; 970 is the only block both chains have. None is pruned while
      // the hashes do not lead to all of them yet.
      expect(await store.unlinkedHeight('Base')).toBe(1001);
      expect(await heights()).toEqual([2301, 1001, 1000, 970]);

      // The newest block is replaced, and now every node knows the chain.
      isBehind = false;
      tip = 2;
      await job.run();
      expect(await store.checkpoints('Base')).toEqual([
        { height: 2301, hash: hash(2301, 2) },
        { height: 970, hash: hash(970) },
      ]);
      expect(log.entries).toEqual([
        { level: 'warn', message: 'evm reorg', fields: { network: 'Base', from: 2301, fork: 970 } },
      ]);
      const stored = await source.query('SELECT "height" FROM "evm_transaction" WHERE "hash" = $1', [transaction]);
      expect(stored).toEqual([{ height: null }]);
    } finally {
      await source.query('DELETE FROM "evm_transaction" WHERE "hash" = $1', [transaction]);
    }
  });

  it('keeps every checkpoint of ten minutes and one per 15 s of the older ones', async () => {
    // Four blocks a second: ten seconds that are 5 minutes old, and a minute that is 20 minutes old and begins with
    // one of the 15 seconds.
    await source.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash", "created_at")
       SELECT 'Base', n, '0x' || lpad(to_hex(n), 64, '0'),
         CASE WHEN n <= 240 THEN to_timestamp(floor(extract(epoch FROM now()) / 15) * 15 - 1200) + n * interval '0.25 s'
           - interval '0.25 s' ELSE now() - interval '5 min' + (n - 240) * interval '0.25 s' END
       FROM generate_series(1, 280) n`,
    );
    await store.pruneCheckpoints('Base', 30);
    const young = Array.from({ length: 40 }, (_, at) => 280 - at);
    // 250 is the newest one of confirmed depth, and 220 the newest one of confirmed depth below it.
    expect(await heights()).toEqual([...young, 240, 220, 180, 120, 60]);
    await store.pruneCheckpoints('Base', 30);
    expect(await heights()).toHaveLength(45);
  });

  it('stores fees of any size', async () => {
    const large = 2n ** 256n - 1n;
    await store.saveFees('Base', { baseFee: 5n, slow: 1n, normal: 2n, fast: 3n }, 4n);
    await store.saveFees('Base', { baseFee: large, slow: 0n, normal: 2n, fast: 3n }, 0n);
    expect(await source.query('SELECT * FROM "evm_fee"')).toMatchObject([
      { network_id: 'Base', base_fee: large.toString(), priority_slow: '0', priority_fast: '3', transfer_l1_fee: '0' },
    ]);
  });

  it('refuses rows that are no block of a chain', async () => {
    const insert = (values: string) =>
      source.query(`INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES (${values})`);
    await expect(insert(`'Base', -1, '${hash(1)}'`)).rejects.toThrow('check constraint');
    await expect(insert(`'Base', 1, '0xAB'`)).rejects.toThrow('check constraint');
    await expect(insert(`'', 1, '${hash(1)}'`)).rejects.toThrow('check constraint');
  });

  it('lets the sync service write, and wallet-api only read the head, the checkpoints and the fees', async () => {
    for (const table of EVM_CHAIN_TABLES) {
      expect(await asRole(SYNC_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(SYNC_ROLE, `DELETE FROM "${table}"`)).toBe('ok');
      expect(await asRole(API_ROLE, `DELETE FROM "${table}"`)).toContain('permission denied');
      // The checkpoints since `1799579400000-DeuroFrankencoinShares`: by them wallet-api knows the contract state.
      const readable = ['evm_block', ...EVM_CHAIN_API_READS].includes(table);
      expect(await asRole(API_ROLE, `SELECT * FROM "${table}"`)).toContain(readable ? 'ok' : 'permission denied');
    }
    for (const table of EVM_SYNC_REGISTRY_READS) {
      expect(await asRole(SYNC_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
      expect(await asRole(SYNC_ROLE, `DELETE FROM "${table}"`)).toContain('permission denied');
    }
  });

  it('finds the head among more than a day of checkpoints on every network, prints its times, and prunes to a day', async () => {
    for (const network of EVM_NETWORK_IDS) {
      await source.query(
        `INSERT INTO "evm_block" ("network_id", "height", "hash", "created_at")
         SELECT $1, n * 8, '0x' || lpad(to_hex(n), 64, '0'), now() - make_interval(secs => (12000 - n) * 15)
         FROM generate_series(1, 12000) n`,
        [network],
      );
    }
    await source.query('ANALYZE "evm_block"');
    // A measurement and no check: a test never fails for a time (REVIEW.md).
    const times: Record<string, string> = {};
    const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const start = performance.now();
      const result = await work();
      times[name] = `${(performance.now() - start).toFixed(1)} ms`;
      return result;
    };
    expect(await timed('newestCheckpoint', () => store.newestCheckpoint('Base'))).toMatchObject({ height: 96_000 });
    expect(await timed('checkpoints', () => store.checkpoints('Base'))).toHaveLength(12_000);
    await timed('syncedAt', () => store.syncedAt('Base'));
    await timed('saveHead', () =>
      store.saveHead('Base', 8453n, block(96_001, 1), { forkHeight: 90_000, anchor: null }),
    );
    expect(await store.newestCheckpoint('Base')).toEqual({ height: 96_001, hash: hash(96_001, 1) });
    await timed('pruneCheckpoints', () => store.pruneCheckpoints('Base', 30));
    await timed('saveFees', () => store.saveFees('Base', { baseFee: 1n, slow: 1n, normal: 1n, fast: 1n }, 1n));
    console.log(`evm store times ${JSON.stringify(times)}`);
    // About a day of runs every 15 s is left.
    expect((await heights()).length).toBeLessThan(5_800);
  });

  it('goes back without the tables and the right on the registry, and forward again', async () => {
    const migration = new EvmChain1799531400000();
    // It adds a column and triggers to these tables: it goes before them and comes back after them.
    const later = new EvmLiveHeads1799557300000();
    const runner = source.createQueryRunner();
    try {
      await later.down(runner);
      await migration.down(runner);
      for (const table of EVM_CHAIN_TABLES) {
        expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
      }
      for (const table of EVM_SYNC_REGISTRY_READS) {
        expect(await asRole(SYNC_ROLE, `SELECT * FROM "${table}"`)).toContain('permission denied');
      }
      await migration.up(runner);
      await later.up(runner);
      expect(await asRole(SYNC_ROLE, 'SELECT * FROM "wallet_asset"')).toBe('ok');
    } finally {
      await runner.release();
    }
  });
});
