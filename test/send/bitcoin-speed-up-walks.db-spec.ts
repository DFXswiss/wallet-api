import { DataSource } from 'typeorm';
import {
  BitcoinSendStore,
  MAX_WALK_HEX_CHARS,
  MAX_WALK_LOOKUPS,
  MAX_WALK_UNCONFIRMED,
  SpendTransaction,
} from '../../src/bitcoin/bitcoin-send.store';
import { MempoolAncestor } from '../../src/bitcoin/package-fee';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { API_ROLE } from '../../src/database/database-roles';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

// `speedUpParents` of `POST account` (feature `bitcoinSpeedUp`) walks the unconfirmed ancestors of every history row at
// once (`mempoolAncestorsOfEach`). Its answer must be, row by row, what one walk per row answered before (the oracle
// below, kept here and not in src), on random stored graphs, with statements that do not grow with the rows.

const REGTEST = 'BitcoinRegtest';
const SCRIPT = Buffer.from(`0014${'11'.repeat(20)}`, 'hex');
/** The account of the outbox rows that give a transaction without a stored fee its fee. */
const OUTBOX_ACCOUNT = '00000000-0000-4000-8000-0000000000aa';

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Runner = { query: (sql: string, parameters?: unknown[]) => Promise<any> };

/** The read of `speedUpParents` before it walked all rows at once: one `mempoolAncestors` walk per distinct txid. */
async function oneWalkPerRow(
  runner: Runner,
  txids: readonly string[],
  limit: number,
): Promise<{ stale: string[]; ancestors: Map<string, Map<string, MempoolAncestor>> }> {
  const read = new SpendTransaction(runner as never, REGTEST);
  const distinct = [...new Set(txids)].sort();
  const ancestors = new Map<string, Map<string, MempoolAncestor>>();
  for (const txid of distinct) {
    ancestors.set(txid, await read.mempoolAncestors([txid], limit));
  }
  return { stale: distinct.length === 0 ? [] : await read.staleInputs(distinct), ancestors };
}

/** A walk as sorted entries, so two walks compare whatever order the rows arrived in. */
const sorted = (walk: Map<string, MempoolAncestor> | undefined) =>
  [...(walk ?? new Map<string, MempoolAncestor>()).values()].sort((a, b) => (a.txid < b.txid ? -1 : 1));

describe('the unconfirmed ancestors of every history row in one walk (Postgres, role wallet_api)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: BitcoinSendStore;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    store = new BitcoinSendStore(api);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [OUTBOX_ACCOUNT]);
  });

  // The outbox rows `graph` stores for transactions without a stored fee, counted over all graphs.
  let outboxRows = 0;
  let outboxTwice = 0;

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  /**
   * A random graph of stored transactions: chains, fans, diamonds and shared ancestors (inputs of earlier ones, recent
   * ones more often), confirmed ones among them, inputs of transactions that are not stored, unknown fees and every
   * value of `unconfirmed_parents`; and 1 to 100 history rows, mostly unconfirmed stored ones, some named twice, some
   * confirmed, some not stored. Answers the rows.
   */
  async function graph(random: () => number, rows: number): Promise<string[]> {
    await owner.query(`DELETE FROM "btc_transaction"`);
    await owner.query(`DELETE FROM "btc_outgoing_transaction"`);
    const size = 5 + Math.floor(random() * 120);
    const txids: string[] = [];
    const unconfirmed: string[] = [];
    const confirmed: string[] = [];
    const columns: unknown[][] = [[], [], [], [], [], [], []];
    const unknown = () => Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(random() * 16)]).join('');
    // A third of the graphs are mostly long chains (walks of up to `limit` + 1 levels).
    const chains = random() < 0.35;
    for (let index = 0; index < size; index++) {
      // Mostly 1 to 3 inputs; sometimes a fan of up to 40, which takes a walk beyond the limits.
      const count =
        chains && random() < 0.9 ? 1 : random() < 0.08 ? 4 + Math.floor(random() * 37) : 1 + Math.floor(random() * 3);
      const inputs = new Set<string>();
      if (chains && txids.length > 0) {
        inputs.add(txids[txids.length - 1]);
      }
      for (let each = inputs.size; each < count; each++) {
        const pick = random();
        if (txids.length > 0 && pick < 0.55) {
          // Recent ones: chains; any earlier one: diamonds and ancestors shared by several rows.
          const from = random() < 0.6 ? Math.max(0, txids.length - 3) : 0;
          inputs.add(txids[from + Math.floor(random() * (txids.length - from))]);
        } else if (pick < 0.75) {
          inputs.add(unknown());
        } else {
          // A confirmed coin that is not stored, as most are.
          inputs.add(`c${unknown().slice(1)}`);
        }
      }
      const raw = serializeWithoutWitness(
        [...inputs].map((txid) => ({ txid, vout: 0 })),
        [{ value: 1_000 + index, script: SCRIPT }],
        FINAL_SEQUENCE,
      );
      const txid = txidFromSerialization(raw);
      const inBlock = random() < (chains ? 0.01 : 0.2);
      txids.push(txid);
      (inBlock ? confirmed : unconfirmed).push(txid);
      const parents = random();
      columns[0].push(txid);
      columns[1].push(raw.toString('hex'));
      columns[2].push(inBlock ? 100 : null);
      columns[3].push(random() < 0.1 ? null : 100 + Math.floor(random() * 5_000));
      columns[4].push(60 + Math.floor(random() * 400));
      columns[5].push(inBlock ? 'confirmed' : 'mempool');
      columns[6].push(parents < 0.4 ? false : parents < 0.8 ? true : null);
    }
    // One row per transaction: unnest of the seven arrays keeps them aligned.
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
         "synced_at", "unconfirmed_parents")
       SELECT $1, t.txid, t.raw, t.height, t.fee, t.vsize, t.status, now(), t.parents
       FROM unnest($2::text[], $3::text[], $4::int[], $5::bigint[], $6::int[], $7::text[], $8::boolean[])
         AS t(txid, raw, height, fee, vsize, status, parents)`,
      [REGTEST, ...columns],
    );
    // Of the transactions without a stored fee, a third have no outbox row, a third one and a third two with other
    // fees and times: the walk takes the fee of the newest (as `mempoolAncestors` does). Chosen by the txid, so the
    // seeded graph stays as it was.
    const outbox: [string, number, number][] = [];
    columns[0].forEach((txid, index) => {
      if (columns[3][index] !== null) {
        return;
      }
      const choice = parseInt((txid as string).slice(0, 2), 16);
      for (let row = 0; row < choice % 3; row++) {
        outbox.push([txid as string, 7_000 + choice * 10 + row, (choice % 5) + row * 7]);
      }
    });
    if (outbox.length > 0) {
      await owner.query(
        `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
           "amount", "fee", "destination", "status", "created_at")
         SELECT $1, o.txid, $2, '00', '[]', 1000, o.fee, 'bcrt1qdestination', 'broadcast',
           now() - make_interval(mins => o.age)
         FROM unnest($3::text[], $4::bigint[], $5::int[]) AS o(txid, fee, age)`,
        [REGTEST, OUTBOX_ACCOUNT, outbox.map((o) => o[0]), outbox.map((o) => o[1]), outbox.map((o) => o[2])],
      );
    }
    outboxRows += outbox.length;
    outboxTwice += new Set(outbox.map((o) => o[0])).size < outbox.length ? 1 : 0;
    // In a graph of chains the first row is the end of the longest one.
    const history: string[] = chains ? [txids[txids.length - 1]] : [];
    while (history.length < rows) {
      const pick = random();
      const from =
        pick < 0.75 && unconfirmed.length > 0
          ? unconfirmed
          : pick < 0.85 && confirmed.length > 0
            ? confirmed
            : pick < 0.9 && history.length > 0
              ? history
              : null;
      history.push(from ? from[Math.floor(random() * from.length)] : unknown());
    }
    return history;
  }

  type Recorded = { sql: string; parameters?: unknown[]; rows: Record<string, unknown>[] };

  /** A runner that records each statement with its parameters and the rows it answered. */
  function recording(): { runner: Runner; statements: Recorded[] } {
    const statements: Recorded[] = [];
    return {
      statements,
      runner: {
        query: async (sql: string, parameters?: unknown[]) => {
          const rows = await api.query(sql, parameters);
          statements.push({ sql, parameters, rows });
          return rows;
        },
      },
    };
  }

  /** The statements of the walk (they read `raw_hex`). */
  const walkStatements = (statements: Recorded[]) => statements.filter((each) => each.sql.includes('"raw_hex"'));

  /** The transactions the walk statements answered with their bytes: count per statement and hex characters in all. */
  function readOf(statements: Recorded[]): { perStatement: number[]; hexChars: number } {
    const read = walkStatements(statements).map((each) =>
      each.rows.filter((row) => typeof row.rawHex === 'string').map((row) => (row.rawHex as string).length),
    );
    return {
      perStatement: read.map((each) => each.length),
      hexChars: read.flat().reduce((sum, each) => sum + each, 0),
    };
  }

  /** A transaction spending output 0 of each of `inputs`, with `outputs` outputs; `salt` makes its txid another. */
  const transaction = (inputs: string[], salt: number, outputs = 1) =>
    serializeWithoutWitness(
      inputs.map((txid) => ({ txid, vout: 0 })),
      Array.from({ length: outputs }, (_, output) => ({ value: 1_000 + salt * 100_000 + output, script: SCRIPT })),
      FINAL_SEQUENCE,
    );

  /** Stores `raw` (as the sync service does), confirmed or not; answers its txid. */
  async function put(raw: Buffer, confirmed: boolean): Promise<string> {
    const txid = txidFromSerialization(raw);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
         "synced_at", "unconfirmed_parents") VALUES ($1, $2, $3, $4, 100, 100, $5, now(), false)`,
      [REGTEST, txid, raw.toString('hex'), confirmed ? 100 : null, confirmed ? 'confirmed' : 'mempool'],
    );
    return txid;
  }

  /** A made-up txid of a coin that is not stored. */
  const notStored = (index: number) => index.toString(16).padStart(64, 'e');

  it('answers for random graphs and 1 to 100 rows, row by row, what one walk per row answers', async () => {
    const random = seeded(0xa9c3);
    const counts = { cases: 0, rows: 0, beyond: 0, unknownParents: 0, shared: 0, statements: 0 };
    for (let round = 0; round < 120; round++) {
      // Every count of rows from 1 to 100 at least once, then random ones.
      const rows = round < 100 ? round + 1 : 1 + Math.floor(random() * 100);
      const limit = [3, 8, 25, 25][Math.floor(random() * 4)];
      const history = await graph(random, rows);
      const expected = await oneWalkPerRow(api, history, limit);
      const { runner, statements } = recording();
      const actual = await store.speedUpParents(REGTEST, history, limit, runner as never);
      expect([round, actual.cutOff]).toEqual([round, undefined]);
      expect([round, actual.stale]).toEqual([round, expected.stale]);
      expect([round, [...actual.ancestors.keys()]]).toEqual([round, [...expected.ancestors.keys()]]);
      for (const [tip, walk] of expected.ancestors) {
        expect([round, tip, sorted(actual.ancestors.get(tip))]).toEqual([round, tip, sorted(walk)]);
      }
      // At most `limit` + 1 levels of the walk and the read of the out-of-date versions, however many rows.
      expect([round, statements.length <= limit + 2]).toEqual([round, true]);
      counts.cases++;
      counts.rows += expected.ancestors.size;
      counts.statements = Math.max(counts.statements, statements.length);
      const walks = [...expected.ancestors.values()];
      counts.beyond += walks.filter((walk) => walk.size > limit).length;
      counts.unknownParents += walks.filter((walk) => [...walk.values()].some((each) => each.unknownParents)).length;
      const reached = walks.flatMap((walk) => [...walk.keys()]);
      counts.shared += reached.length - new Set(reached).size;
    }
    if (process.env.SPEED_UP_COUNTS) {
      console.log(JSON.stringify(counts));
    }
    // The graphs reach every case the walk distinguishes, walks of the most levels `limit` 25 allows, and fees taken
    // from the outbox, also from the newest of two rows.
    expect([counts.beyond > 50, counts.unknownParents > 50, counts.shared > 50, counts.statements]).toEqual([
      true,
      true,
      true,
      27,
    ]);
    expect([outboxRows > 50, outboxTwice > 20]).toEqual([true, true]);
  }, 600_000);

  it('stops a walk at the bounds all walks share and names it, and answers every other one as one walk', async () => {
    const random = seeded(0x3c07);
    const cuts = [0, 0, 0];
    for (let round = 0; round < 90; round++) {
      const history = await graph(random, 1 + Math.floor(random() * 100));
      // A third of the rounds bound the unconfirmed transactions of all statements, a third the bytes of all (a
      // transaction here: 164 to 3,400 hex characters), a third the lookups of all.
      const [maxUnconfirmed, maxHexChars, maxLookups] = [
        [1 + Math.floor(random() * 12), MAX_WALK_HEX_CHARS, MAX_WALK_LOOKUPS],
        [MAX_WALK_UNCONFIRMED, 500 + Math.floor(random() * 20_000), MAX_WALK_LOOKUPS],
        [MAX_WALK_UNCONFIRMED, MAX_WALK_HEX_CHARS, 1 + Math.floor(random() * 200)],
      ][round % 3];
      const expected = await oneWalkPerRow(api, history, 25);
      const { runner, statements } = recording();
      const actual = await store.speedUpParents(
        REGTEST,
        history,
        25,
        runner as never,
        maxUnconfirmed,
        maxHexChars,
        maxLookups,
      );
      const cutOff = new Set(actual.cutOff ?? []);
      expect([round, [...actual.ancestors.keys()]]).toEqual([round, [...expected.ancestors.keys()]]);
      for (const [tip, walk] of expected.ancestors) {
        const found = actual.ancestors.get(tip) as Map<string, MempoolAncestor>;
        if (cutOff.has(tip)) {
          // An unfinished walk found part of the walk alone, and is within the limits there.
          expect([round, tip, [...found.keys()].every((txid) => walk.has(txid)), found.size <= 25]).toEqual([
            round,
            tip,
            true,
            true,
          ]);
        } else {
          expect([round, tip, sorted(found)]).toEqual([round, tip, sorted(walk)]);
        }
      }
      // What the statements answered with its bytes: within the bound of unconfirmed transactions in all, and of the
      // bytes in all.
      const read = readOf(statements);
      const lookups = walkStatements(statements).reduce(
        (sum, each) => sum + (each.parameters?.[1] as string[]).length,
        0,
      );
      expect([
        round,
        read.perStatement.reduce((sum, count) => sum + count, 0) <= maxUnconfirmed,
        read.hexChars <= maxHexChars,
        lookups <= maxLookups,
      ]).toEqual([round, true, true, true]);
      cuts[round % 3] += cutOff.size;
    }
    // Every bound cuts walks off.
    expect(cuts.every((each) => each > 20)).toBe(true);
  }, 600_000);

  it('reads unconfirmed transactions row by row up to exactly the bytes left, without counting confirmed ones', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // Confirmed coins every row also spends, before its parent: asked at the second level ahead of the parents, never
    // read, never counted (counted, they would push the first parent out).
    const coins: string[] = [];
    for (let index = 0; index < 8; index++) {
      coins.push(await put(transaction([notStored(index)], 10 + index), true));
    }
    // Two rows, each on an unconfirmed parent of its own (both of the same size) and on the coins.
    const parentOf = new Map<string, string>();
    for (const salt of [1, 2]) {
      const parent = await put(transaction([notStored(100 + salt)], salt), false);
      parentOf.set(await put(transaction([...coins, parent], 20 + salt), false), parent);
    }
    const rows = [...parentOf.keys()].sort();
    // The rows are served in their txid order: the parent of the first row first.
    const [first, second] = rows.map((row) => parentOf.get(row) as string);
    const rowOf = (parent: string) => rows.find((row) => parentOf.get(row) === parent) as string;
    const hexOf = async (txid: string) =>
      (
        (await owner.query(`SELECT length("raw_hex") AS "n" FROM "btc_transaction" WHERE "txid" = $1`, [txid])) as {
          n: number;
        }[]
      )[0].n;
    // The first level reads the rows; what is left is exactly the first parent (equal is still read), not the second.
    const budget = (await hexOf(rows[0])) + (await hexOf(rows[1])) + (await hexOf(first));
    expect(await hexOf(second)).toBe(await hexOf(first));
    const { runner, statements } = recording();
    const actual = await store.speedUpParents(REGTEST, rows, 25, runner as never, MAX_WALK_UNCONFIRMED, budget);
    expect(actual.cutOff).toEqual([rowOf(second)]);
    const expected = await oneWalkPerRow(api, rows, 25);
    expect(sorted(actual.ancestors.get(rowOf(first)))).toEqual(sorted(expected.ancestors.get(rowOf(first))));
    expect([...(actual.ancestors.get(rowOf(second)) as Map<string, unknown>).keys()]).toEqual([rowOf(second)]);
    // The rows, the first parent (the coins come without their bytes), the input of the first parent (not stored).
    expect(readOf(statements)).toEqual({ perStatement: [2, 1, 0], hexChars: budget });
  });

  it('reads at most the bound of unconfirmed transactions in all statements, row by row', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // Confirmed coins every row also spends, before its parents: asked ahead of them, never counted.
    const coins: string[] = [];
    for (let index = 0; index < 8; index++) {
      coins.push(await put(transaction([notStored(250 + index)], 50 + index), true));
    }
    // Three rows of two unconfirmed parents each: the second level asks for six; of the bound of seven the rows took
    // three, four are left: the parents of the first two rows in row order.
    const rows: string[] = [];
    for (const row of [0, 1, 2]) {
      const parents = [
        await put(transaction([notStored(200 + row * 2)], 30 + row * 2), false),
        await put(transaction([notStored(201 + row * 2)], 31 + row * 2), false),
      ];
      rows.push(await put(transaction([...coins, ...parents], 40 + row), false));
    }
    const sortedRows = [...rows].sort();
    const { runner, statements } = recording();
    const actual = await store.speedUpParents(REGTEST, rows, 25, runner as never, 7, MAX_WALK_HEX_CHARS);
    expect(actual.cutOff).toEqual([sortedRows[2]]);
    const expected = await oneWalkPerRow(api, rows, 25);
    for (const row of sortedRows.slice(0, 2)) {
      expect(sorted(actual.ancestors.get(row))).toEqual(sorted(expected.ancestors.get(row)));
    }
    // The rows, the four parents, the inputs of those parents (not stored).
    expect(readOf(statements).perStatement).toEqual([3, 4, 0]);
  });

  it('finishes the rows served first when one level does not fit, and none when every level uses the bound up', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // Ten rows of three unconfirmed parents each, one level: with 22 unconfirmed transactions the ten rows leave 12,
    // the parents of the first four rows in row order. Those four are answered in full, the other six not.
    const wide: string[] = [];
    for (let row = 0; row < 10; row++) {
      const parents: string[] = [];
      for (let parent = 0; parent < 3; parent++) {
        parents.push(await put(transaction([notStored(700 + row * 3 + parent)], 700 + row * 3 + parent), false));
      }
      wide.push(await put(transaction(parents, 800 + row), false));
    }
    const sortedWide = [...wide].sort();
    const actual = await store.speedUpParents(REGTEST, wide, 25, undefined, 22, MAX_WALK_HEX_CHARS);
    expect(actual.cutOff).toEqual(sortedWide.slice(4));
    const expected = await oneWalkPerRow(api, wide, 25);
    for (const row of sortedWide.slice(0, 4)) {
      expect(sorted(actual.ancestors.get(row))).toEqual(sorted(expected.ancestors.get(row)));
    }
    // Four rows of a chain of three: with 8, each level serves every row (4, then 4), and the third level has nothing
    // left, so no row finishes, although the bound would hold two of the rows in full.
    await owner.query(`DELETE FROM "btc_transaction"`);
    const deep: string[] = [];
    for (let row = 0; row < 4; row++) {
      let spends = notStored(900 + row);
      for (let level = 0; level < 3; level++) {
        spends = await put(transaction([spends], 900 + row * 3 + level), false);
      }
      deep.push(spends);
    }
    expect((await store.speedUpParents(REGTEST, deep, 25, undefined, 8, MAX_WALK_HEX_CHARS)).cutOff).toEqual(
      [...deep].sort(),
    );
  });

  it('looks up at most the bound of txids in all statements, the rows in row order, up to exactly the bound', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // Three rows of four confirmed coins each: the rows take 3 lookups, the bound leaves exactly 8 for the coins.
    const rows: string[] = [];
    for (const row of [0, 1, 2]) {
      const coins: string[] = [];
      for (let coin = 0; coin < 4; coin++) {
        coins.push(await put(transaction([notStored(500 + row * 4 + coin)], 500 + row * 4 + coin), true));
      }
      rows.push(await put(transaction(coins, 600 + row), false));
    }
    const sortedRows = [...rows].sort();
    const { runner, statements } = recording();
    const actual = await store.speedUpParents(
      REGTEST,
      rows,
      25,
      runner as never,
      MAX_WALK_UNCONFIRMED,
      MAX_WALK_HEX_CHARS,
      11,
    );
    // The first two rows in row order take their 4 coins each (8: equal to what is left is still looked up).
    expect(actual.cutOff).toEqual([sortedRows[2]]);
    expect(walkStatements(statements).map((each) => (each.parameters?.[1] as string[]).length)).toEqual([3, 8]);
    for (const row of sortedRows.slice(0, 2)) {
      expect([...(actual.ancestors.get(row) as Map<string, unknown>).keys()]).toEqual([row]);
    }
  });

  it('counts a txid two rows ask for in one level once against the lookups', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // Two rows on the same three confirmed coins: 2 lookups for the rows, then the 3 coins once, though both rows ask
    // for them in the second level. With exactly 5 lookups both rows finish.
    const coins: string[] = [];
    for (let coin = 0; coin < 3; coin++) {
      coins.push(await put(transaction([notStored(950 + coin)], 950 + coin), true));
    }
    const rows = [await put(transaction(coins, 960), false), await put(transaction(coins, 961), false)];
    const { runner, statements } = recording();
    const actual = await store.speedUpParents(
      REGTEST,
      rows,
      25,
      runner as never,
      MAX_WALK_UNCONFIRMED,
      MAX_WALK_HEX_CHARS,
      5,
    );
    expect(actual.cutOff).toBeUndefined();
    expect(walkStatements(statements).map((each) => (each.parameters?.[1] as string[]).length)).toEqual([2, 3]);
    const expected = await oneWalkPerRow(api, rows, 25);
    for (const row of rows) {
      expect(sorted(actual.ancestors.get(row))).toEqual(sorted(expected.ancestors.get(row)));
    }
  });

  /** A row spending output 0 of `spends`, whose txid is before (`before`) or after `other` in txid order. */
  function rowBeside(spends: string, other: string, before: boolean, salt: number): Buffer {
    for (let each = salt; ; each++) {
      const raw = transaction([spends], each);
      if (txidFromSerialization(raw) < other === before) {
        return raw;
      }
    }
  }

  it('asks no transaction again that a level left unread, also one that would fit at a later level', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // P and Q of 82 bytes (164 hex characters), Q spending P; L of 361 bytes (10 outputs: 722).
    const p = await put(transaction([notStored(1_100)], 1_100), false);
    const l = await put(transaction([notStored(1_101)], 1_101, 10), false);
    const q = await put(transaction([p], 1_102), false);
    // Three rows of 164 each, in row order Z (on Q), X (on L), Y (on P).
    const xRaw = transaction([l], 1_110);
    const x = txidFromSerialization(xRaw);
    const z = await put(rowBeside(q, x, true, 1_120), false);
    const y = await put(rowBeside(p, x, false, 1_200), false);
    await put(xRaw, false);
    expect([z < x, x < y]).toEqual([true, true]);
    // 1,000 hex characters: the rows take 492, 508 are left. The second level asks for Q, L and P in that order: Q
    // fits (164), L does not (886 in all), so P is not read either. The third level would ask for P again (Z's walk
    // through Q), which would fit the 344 left: it is not asked for, and Z does not finish.
    const { runner, statements } = recording();
    const actual = await store.speedUpParents(REGTEST, [x, y, z], 25, runner as never, MAX_WALK_UNCONFIRMED, 1_000);
    expect(actual.cutOff).toEqual([x, y, z].sort());
    expect(walkStatements(statements).map((each) => each.parameters?.[1])).toEqual([
      [z, x, y],
      [q, l, p],
    ]);
    expect(readOf(statements)).toEqual({ perStatement: [3, 1], hexChars: 656 });
    expect([z, x, y].map((row) => [...(actual.ancestors.get(row) as Map<string, unknown>).keys()].sort())).toEqual([
      [z, q].sort(),
      [x],
      [y],
    ]);
  });

  it('reads no transaction of a level after the first one that does not fit, also one that would fit', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // Two rows of 164 hex characters in row order: the first on a parent of 124,983 bytes (4,030 outputs: 249,966),
    // the second on one of 164. The rows leave 249,672 of the 250,000: the large parent does not fit, and the small
    // one, which would fit, comes after it and is not read either. Both rows stop.
    expect(MAX_WALK_HEX_CHARS).toBe(250_000);
    const large = await put(transaction([notStored(1_300)], 1_300, 4_030), false);
    const small = await put(transaction([notStored(1_301)], 1_301), false);
    const firstRaw = transaction([large], 1_310);
    const first = txidFromSerialization(firstRaw);
    await put(firstRaw, false);
    const second = await put(rowBeside(small, first, false, 1_320), false);
    const { runner, statements } = recording();
    const actual = await store.speedUpParents(REGTEST, [first, second], 25, runner as never);
    expect(actual.cutOff).toEqual([first, second]);
    expect(walkStatements(statements).map((each) => each.parameters?.[1])).toEqual([
      [first, second],
      [large, small],
    ]);
    expect(readOf(statements)).toEqual({ perStatement: [2, 0], hexChars: 328 });
  });

  it('lets a later row take its lookups when an earlier one needs more than are left', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // Row 1 on 5 confirmed coins, row 2 on 1, in that row order, with 4 lookups: the rows take 2, row 1 needs 5 of the
    // 2 left and stops, row 2 takes its 1 and finishes.
    const coins: string[] = [];
    for (let coin = 0; coin < 6; coin++) {
      coins.push(await put(transaction([notStored(1_400 + coin)], 1_400 + coin), true));
    }
    const firstRaw = transaction(coins.slice(0, 5), 1_410);
    const first = txidFromSerialization(firstRaw);
    await put(firstRaw, false);
    const second = await put(rowBeside(coins[5], first, false, 1_420), false);
    const { runner, statements } = recording();
    const actual = await store.speedUpParents(
      REGTEST,
      [first, second],
      25,
      runner as never,
      MAX_WALK_UNCONFIRMED,
      MAX_WALK_HEX_CHARS,
      4,
    );
    expect(actual.cutOff).toEqual([first]);
    expect(walkStatements(statements).map((each) => each.parameters?.[1])).toEqual([[first, second], [coins[5]]]);
    expect([...(actual.ancestors.get(second) as Map<string, unknown>).keys()]).toEqual([second]);
  });

  it('cuts off no row of many confirmed inputs: 100 rows of 14 confirmed coins each are all read in full', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // 100 lookups for the rows and 1,400 for their coins: exactly `MAX_WALK_LOOKUPS`.
    expect(MAX_WALK_LOOKUPS).toBe(1_500);
    const rows: string[] = [];
    for (let row = 0; row < 100; row++) {
      const coins: string[] = [];
      for (let coin = 0; coin < 14; coin++) {
        coins.push(await put(transaction([notStored(1_000 + row * 14 + coin)], 1_000 + row * 14 + coin), true));
      }
      rows.push(await put(transaction(coins, 5_000 + row), false));
    }
    const actual = await store.speedUpParents(REGTEST, rows, 25);
    expect(actual.cutOff).toBeUndefined();
    const expected = await oneWalkPerRow(api, rows, 25);
    for (const [row, walk] of expected.ancestors) {
      expect([row, walk.size, sorted(actual.ancestors.get(row))]).toEqual([row, 1, sorted(walk)]);
    }
  }, 600_000);

  it('leaves a row unfinished only for the bytes another row used first, with its own walk within the limits', async () => {
    await owner.query(`DELETE FROM "btc_transaction"`);
    // A parent of 124,828 bytes (4,025 outputs: 249,656 hex characters) and one of 82; the row on the large one is
    // first in row order. The two rows of 82 bytes each take 328 of the 250,000 hex characters (`MAX_WALK_HEX_CHARS`)
    // first, the large parent leaves 16.
    expect(MAX_WALK_HEX_CHARS).toBe(250_000);
    const large = await put(transaction([notStored(300)], 300, 4_025), false);
    const small = await put(transaction([notStored(301)], 301), false);
    const onLarge = await put(transaction([large], 400), false);
    let salt = 401;
    while (txidFromSerialization(transaction([small], salt)) < onLarge) {
      salt++;
    }
    const onSmall = await put(transaction([small], salt), false);
    const actual = await store.speedUpParents(REGTEST, [onLarge, onSmall], 25);
    expect(actual.cutOff).toEqual([onSmall]);
    // Alone, its walk is two transactions: within every limit.
    const alone = await new SpendTransaction(api, REGTEST).mempoolAncestors([onSmall], 25);
    expect([...alone.keys()].sort()).toEqual([onSmall, small].sort());
    expect(sorted(actual.ancestors.get(onLarge))).toEqual(
      sorted(await new SpendTransaction(api, REGTEST).mempoolAncestors([onLarge], 25)),
    );
  }, 600_000);
});
