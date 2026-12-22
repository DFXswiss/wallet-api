import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { DataSource } from 'typeorm';
import { BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { MAX_ANCESTOR_COUNT, MempoolAncestor } from '../../src/bitcoin/package-fee';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { API_ROLE } from '../../src/database/database-roles';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

// The 100 ms rule (CONTRIBUTING.md, "Every API call within 100 ms"; docs/100-ms-rule.md) for the reads the feature
// `bitcoinSpeedUp` adds behind calls, at a volume like production's: 300,000 rows in each table they read
// (`btc_transaction`, `btc_utxo`, `btc_outgoing_transaction`; the rule names no number, and production's are not
// known here), over 1,000 accounts. Each read runs `RUNS` times after one warm-up; every run must stay under 100 ms.
// `SPEED_UP_VOLUME=1` prints the figures (statements, the slowest and fastest run, and the plans' execution times).

const REGTEST = 'BitcoinRegtest';
const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const ROWS = 300_000;
const RUNS = 5;
const BOUND_MS = 100;
const SCRIPT = Buffer.from(`0014${'11'.repeat(20)}`, 'hex');

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

type Runner = { query: (sql: string, parameters?: unknown[]) => Promise<any> };

const md5 = (text: string) => createHash('md5').update(text).digest('hex');

/** The txid of the seeded confirmed transaction `index` (`md5('t' || i) || md5('u' || i)` below). */
const seededTxid = (index: number) => md5(`t${index}`) + md5(`u${index}`);

/** The read of `speedUpParents` before it walked all rows at once (the figures "before"): one walk per row. */
async function oneWalkPerRow(runner: Runner, txids: readonly string[], limit: number): Promise<unknown> {
  const read = new SpendTransaction(runner as never, REGTEST);
  const distinct = [...new Set(txids)].sort();
  const ancestors = new Map<string, Map<string, MempoolAncestor>>();
  for (const txid of distinct) {
    ancestors.set(txid, await read.mempoolAncestors([txid], limit));
  }
  return { stale: await read.staleInputs(distinct), ancestors };
}

describe('the reads of the speed-up at a volume like production (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: BitcoinSendStore;
  const figures: Record<string, unknown> = {};

  /** Runs `read` once to warm up and `RUNS` times on a runner that counts statements; answers the figures. */
  async function measure(
    read: (runner: Runner) => Promise<unknown>,
  ): Promise<{ statements: number; slowestMs: number; fastestMs: number }> {
    await read(api);
    const times: number[] = [];
    let statements = 0;
    for (let run = 0; run < RUNS; run++) {
      let count = 0;
      const runner = { query: (sql: string, parameters?: unknown[]) => (count++, api.query(sql, parameters)) };
      const start = performance.now();
      await read(runner);
      times.push(performance.now() - start);
      statements = count;
    }
    const round = (ms: number) => Math.round(ms * 10) / 10;
    return { statements, slowestMs: round(Math.max(...times)), fastestMs: round(Math.min(...times)) };
  }

  /** The plan of the one statement `read` sends: its execution time and the indexes it scans. */
  async function plan(read: (runner: Runner) => Promise<unknown>): Promise<{ executionMs: number; indexes: string[] }> {
    const sent: { sql: string; parameters?: unknown[] }[] = [];
    await read({ query: (sql, parameters) => (sent.push({ sql, parameters }), api.query(sql, parameters)) });
    expect(sent).toHaveLength(1);
    const [
      {
        'QUERY PLAN': [explained],
      },
    ] = await api.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sent[0].sql}`, sent[0].parameters);
    const indexes = new Set<string>();
    const walk = (node: Record<string, unknown>) => {
      if (typeof node['Index Name'] === 'string') {
        indexes.add(node['Index Name']);
      }
      ((node.Plans as Record<string, unknown>[] | undefined) ?? []).forEach(walk);
    };
    walk(explained.Plan);
    return { executionMs: Math.round(explained['Execution Time'] * 10) / 10, indexes: [...indexes].sort() };
  }

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    store = new BitcoinSendStore(api);
    const account = `('00000000-0000-4000-8000-' || lpad(to_hex(1 + i % 1000), 12, '0'))::uuid`;
    await owner.query(
      `INSERT INTO "wallet_account" ("id")
       SELECT ('00000000-0000-4000-8000-' || lpad(to_hex(i), 12, '0'))::uuid FROM generate_series(1, 1000) i`,
    );
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id")
       SELECT $1, 'bcrt1qvolume' || i, ${account} FROM generate_series(1, 1000) i`,
      [REGTEST],
    );
    // Confirmed transactions of every account, each with one output the sync service stores, a third of them spent.
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
         "synced_at", "unconfirmed_parents")
       SELECT $1, md5('t' || i) || md5('u' || i), repeat('00', 120), 100 + i / 1000, 200, 150, 'confirmed', now(), false
       FROM generate_series(1, $2::int) i`,
      [REGTEST, ROWS],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
         "spent_by_txid", "synced_at")
       SELECT $1, md5('t' || i) || md5('u' || i), 0, 'bcrt1qvolume' || (1 + i % 1000), 10000, '0014', 100,
         CASE WHEN i % 3 = 0 THEN md5('s' || i) || md5('v' || i) END, now()
       FROM generate_series(1, $2::int) i`,
      [REGTEST, ROWS],
    );
    // The outbox of every account: payments in blocks, every tenth a speed-up or cancellation of the one before.
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status", "replaces_txid", "replacement_kind", "created_at", "updated_at")
       SELECT $1, md5('o' || i) || md5('p' || i), ${account}, '00', '[]', 1000, 200, 'bcrt1qdestination',
         CASE WHEN i % 10 = 9 THEN 'replaced' ELSE 'confirmed' END,
         CASE WHEN i % 10 = 0 THEN md5('o' || (i - 1000)) || md5('p' || (i - 1000)) END,
         CASE WHEN i % 10 = 0 THEN CASE WHEN i % 20 = 0 THEN 'speedUp' ELSE 'cancel' END END,
         now() - make_interval(mins => i), now() - interval '30 days'
       FROM generate_series(1, $2::int) i`,
      [REGTEST, ROWS],
    );
    // The account's 50 payments in the mempool, each on a stored output (spent onward for a third of them).
    await owner.query(
      `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs", "amount",
         "fee", "destination", "status", "broadcast_at")
       SELECT $1, md5('t' || i) || md5('u' || i), $2, '00', '[]', 1000, 200, 'bcrt1qdestination', 'broadcast', now()
       FROM generate_series(1, 50) i`,
      [REGTEST, ACCOUNT],
    );
    for (const table of [
      'wallet_account',
      'btc_watched_address',
      'btc_transaction',
      'btc_utxo',
      'btc_outgoing_transaction',
    ]) {
      await owner.query(`ANALYZE "${table}"`);
    }
  }, 600_000);

  afterAll(async () => {
    if (process.env.SPEED_UP_VOLUME) {
      console.log(JSON.stringify(figures, null, 1));
    }
    await api?.destroy();
    await owner?.destroy();
  });

  /** `rows` incoming transactions, each the end of a chain of `depth` unconfirmed ones on a stored confirmed output. */
  async function chains(rows: number, depth: number): Promise<string[]> {
    await owner.query(`DELETE FROM "btc_transaction" WHERE "block_height" IS NULL`);
    const columns: string[][] = [[], []];
    const tips: string[] = [];
    for (let row = 0; row < rows; row++) {
      // An output of the seeded confirmed transaction 1,000 + row.
      let spends = seededTxid(1_000 + row);
      for (let level = 0; level < depth; level++) {
        const raw = serializeWithoutWitness(
          [{ txid: spends, vout: 0 }],
          [{ value: 100_000 - level, script: SCRIPT }],
          FINAL_SEQUENCE,
        );
        spends = txidFromSerialization(raw);
        columns[0].push(spends);
        columns[1].push(raw.toString('hex'));
      }
      tips.push(spends);
    }
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
         "synced_at", "unconfirmed_parents")
       SELECT $1, t.txid, t.raw, NULL, 300, 110, 'mempool', now(), true FROM unnest($2::text[], $3::text[]) AS t(txid, raw)`,
      [REGTEST, ...columns],
    );
    await owner.query(`ANALYZE "btc_transaction"`);
    return tips;
  }

  for (const rows of [50, 100]) {
    for (const depth of [1, 5, 24]) {
      it(`reads the speed-up parents of ${rows} history rows of ${depth} unconfirmed transactions each in time`, async () => {
        const tips = await chains(rows, depth);
        const before = await measure((runner) => oneWalkPerRow(runner, tips, MAX_ANCESTOR_COUNT));
        const after = await measure((runner) =>
          store.speedUpParents(REGTEST, tips, MAX_ANCESTOR_COUNT, runner as never),
        );
        figures[`speedUpParents ${rows} rows x ${depth}`] = { before, after };
        // The same answer, in one walk of depth + 1 levels and the read of the out-of-date versions.
        expect(await store.speedUpParents(REGTEST, tips, MAX_ANCESTOR_COUNT)).toEqual(
          await oneWalkPerRow(api, tips, MAX_ANCESTOR_COUNT),
        );
        expect(after.statements).toBe(depth + 2);
        expect(after.slowestMs).toBeLessThan(BOUND_MS);
      }, 600_000);
    }
  }

  /**
   * 100 incoming transactions, each spending `fan` unconfirmed ones of its own (on stored confirmed outputs) of
   * `outputs` outputs each (1: 82 bytes; 9: 330 bytes; 300: 9,353 bytes). A row of 25 inputs has 1,066 bytes.
   */
  async function fans(fan: number, outputs = 1): Promise<string[]> {
    await owner.query(`DELETE FROM "btc_transaction" WHERE "block_height" IS NULL`);
    const columns: string[][] = [[], []];
    const tips: string[] = [];
    const add = (raw: Buffer) => {
      const txid = txidFromSerialization(raw);
      columns[0].push(txid);
      columns[1].push(raw.toString('hex'));
      return txid;
    };
    for (let row = 0; row < 100; row++) {
      const parents = Array.from({ length: fan }, (_, each) =>
        add(
          serializeWithoutWitness(
            [{ txid: seededTxid(2_000 + row * fan + each), vout: 0 }],
            Array.from({ length: outputs }, (_, output) => ({ value: 50_000 + output, script: SCRIPT })),
            FINAL_SEQUENCE,
          ),
        ),
      );
      tips.push(
        add(
          serializeWithoutWitness(
            parents.map((txid) => ({ txid, vout: 0 })),
            [{ value: 1_000_000 + row, script: SCRIPT }],
            FINAL_SEQUENCE,
          ),
        ),
      );
    }
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
         "synced_at", "unconfirmed_parents")
       SELECT $1, t.txid, t.raw, NULL, 300, 110, 'mempool', now(), true FROM unnest($2::text[], $3::text[]) AS t(txid, raw)`,
      [REGTEST, ...columns],
    );
    await owner.query(`ANALYZE "btc_transaction"`);
    return tips;
  }

  it('reads the largest level the bound of one statement allows in time, and cuts off the walks beyond it', async () => {
    // 100 rows of 25 parents each: the second level asks for 2,500 transactions, the bound, and reads them all.
    const largest = await fans(25);
    const read = (runner: Runner) => store.speedUpParents(REGTEST, largest, MAX_ANCESTOR_COUNT, runner as never);
    expect((await read(api)).cutOff).toBeUndefined();
    const level = await measure(read);
    figures['speedUpParents 100 rows x 25 parents (2,500 at one level)'] = level;
    // The rows, their 2,500 parents (26 found each: beyond the limits, the walk ends), the out-of-date versions.
    expect(level.statements).toBe(3);
    expect(level.slowestMs).toBeLessThan(BOUND_MS);
    // 26 parents each: 96 walks fit into 2,500 (2,496), the last 4 are cut off.
    const beyond = await fans(26);
    expect((await store.speedUpParents(REGTEST, beyond, MAX_ANCESTOR_COUNT)).cutOff).toEqual(
      [...beyond].sort().slice(96),
    );
  }, 600_000);

  it('reads at most 1 MB of transactions for all rows in time, and cuts off the walks beyond it', async () => {
    // The 100 rows (213,200 hex characters) and 2,500 parents of 330 bytes (1,650,000): 1,863,200 of the 2,000,000;
    // every walk is read.
    const full = await fans(25, 9);
    const read = (tips: string[]) => (runner: Runner) =>
      store.speedUpParents(REGTEST, tips, MAX_ANCESTOR_COUNT, runner as never);
    expect((await read(full)(api)).cutOff).toBeUndefined();
    const within = await measure(read(full));
    // 2,500 parents of 9,353 bytes (23.4 MB): after the rows, 95 parents in txid order fit (1,786,800 / 18,706);
    // every walk with a parent beyond them stops.
    const large = await fans(25, 300);
    const cutOff = (await read(large)(api)).cutOff ?? [];
    expect(cutOff.length).toBeGreaterThanOrEqual(96);
    const beyond = await measure(read(large));
    figures['speedUpParents 100 rows x 25 parents of 330 bytes'] = within;
    figures['speedUpParents 100 rows x 25 parents of 9,353 bytes'] = { ...beyond, cutOff: cutOff.length };
    expect([within.statements, beyond.statements]).toEqual([3, 3]);
    expect([within.slowestMs, beyond.slowestMs].every((ms) => ms < BOUND_MS)).toBe(true);
  }, 600_000);

  it('reads spentOnward of the 50 payments of the account and of one locked payment in time, on the index', async () => {
    const view = (speedUp: boolean) => (runner: Runner) =>
      store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 50, null, runner as never, speedUp);
    // The account's third payment: its output is spent onward.
    const lock = (speedUp: boolean) => (runner: Runner) =>
      new SpendTransaction(runner as never, REGTEST).lockOutgoing(seededTxid(3), ACCOUNT, null, speedUp);
    expect(await view(true)(api)).toHaveLength(50);
    expect((await view(true)(api)).filter((row: { spentOnward?: boolean }) => row.spentOnward)).toHaveLength(16);
    expect(await lock(true)(api)).toMatchObject({ spentOnward: true });
    const outgoing = { off: await measure(view(false)), on: await measure(view(true)), plan: await plan(view(true)) };
    const locked = { off: await measure(lock(false)), on: await measure(lock(true)), plan: await plan(lock(true)) };
    figures['outgoingOfAccount 50 rows'] = outgoing;
    figures['lockOutgoing'] = locked;
    for (const each of [outgoing, locked]) {
      expect(each.plan.indexes).toContain('PK_btc_utxo');
      expect([each.off.slowestMs, each.on.slowestMs, each.plan.executionMs].every((ms) => ms < BOUND_MS)).toBe(true);
    }
  }, 600_000);

  it('reads the out-of-date versions of 1 and of 100 txids in time', async () => {
    // The first 100 payments of the outbox: every tenth was replaced (9, 19, ..., 99).
    const txids = Array.from({ length: 100 }, (_, index) => md5(`o${index + 1}`) + md5(`p${index + 1}`));
    const stale = (count: number) => (runner: Runner) =>
      new SpendTransaction(runner as never, REGTEST).staleInputs(txids.slice(0, count));
    expect(await stale(100)(api)).toHaveLength(10);
    for (const count of [1, 100]) {
      const figure = { run: await measure(stale(count)), plan: await plan(stale(count)) };
      figures[`staleInputs ${count}`] = figure;
      expect([figure.run.slowestMs, figure.plan.executionMs].every((ms) => ms < BOUND_MS)).toBe(true);
    }
  }, 600_000);
});
