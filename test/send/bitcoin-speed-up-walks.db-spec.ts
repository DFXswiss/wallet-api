import { DataSource } from 'typeorm';
import { BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { MempoolAncestor } from '../../src/bitcoin/package-fee';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { API_ROLE } from '../../src/database/database-roles';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

// `speedUpParents` of `POST account` (feature `bitcoinSpeedUp`) walks the unconfirmed ancestors of every history row at
// once (`mempoolAncestorsOfEach`). Its answer must be, row by row, what one walk per row answered before (the oracle
// below, kept here and not in src), on random stored graphs, with statements that do not grow with the rows.

const REGTEST = 'BitcoinRegtest';
const SCRIPT = Buffer.from(`0014${'11'.repeat(20)}`, 'hex');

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
  });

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

  /** A runner that records each statement with its parameters. */
  function recording(): { runner: Runner; statements: { sql: string; parameters?: unknown[] }[] } {
    const statements: { sql: string; parameters?: unknown[] }[] = [];
    return {
      statements,
      runner: {
        query: (sql: string, parameters?: unknown[]) => {
          statements.push({ sql, parameters });
          return api.query(sql, parameters);
        },
      },
    };
  }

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
    // The graphs reach every case the walk distinguishes, and walks of the most levels `limit` 25 allows.
    expect([counts.beyond > 50, counts.unknownParents > 50, counts.shared > 50, counts.statements]).toEqual([
      true,
      true,
      true,
      27,
    ]);
  }, 600_000);

  it('stops a walk at the bounds of a statement and of the bytes and names it, and answers every other one as one walk', async () => {
    const random = seeded(0x3c07);
    const cuts = [0, 0];
    for (let round = 0; round < 60; round++) {
      const history = await graph(random, 1 + Math.floor(random() * 100));
      // Half the rounds bound the transactions of a statement, half the bytes of all (a transaction here: 120 to 3,400
      // hex characters).
      const [maxTxids, maxHexChars] =
        round % 2 === 0 ? [1 + Math.floor(random() * 12), 2_000_000] : [2_500, 500 + Math.floor(random() * 20_000)];
      const expected = await oneWalkPerRow(api, history, 25);
      const { runner, statements } = recording();
      const actual = await store.speedUpParents(REGTEST, history, 25, runner as never, maxTxids, maxHexChars);
      const cutOff = new Set(actual.cutOff ?? []);
      expect([round, [...actual.ancestors.keys()]]).toEqual([round, [...expected.ancestors.keys()]]);
      for (const [tip, walk] of expected.ancestors) {
        if (!cutOff.has(tip)) {
          expect([round, tip, sorted(actual.ancestors.get(tip))]).toEqual([round, tip, sorted(walk)]);
        }
      }
      // No statement of the walk asks for more than the bound of a statement.
      for (const { parameters } of statements.filter((each) => each.sql.includes('"raw_hex"'))) {
        expect([round, (parameters?.[1] as string[]).length <= maxTxids]).toEqual([round, true]);
      }
      cuts[round % 2] += cutOff.size;
    }
    // Both bounds cut walks off.
    expect(cuts.every((each) => each > 20)).toBe(true);
  }, 600_000);
});
