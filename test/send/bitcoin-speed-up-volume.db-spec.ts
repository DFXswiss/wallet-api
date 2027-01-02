import { ChildProcess, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import {
  MAX_ENDED_PREPARES_PER_TRANSACTION,
  MAX_LIVE_PREPARES,
  PREPARE_EXPIRES_AT,
  PREPARE_SWEEP_BATCH,
} from '../../src/bitcoin/bitcoin-limits';
import { bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import {
  BitcoinSendStore,
  MAX_WALK_HEX_CHARS,
  MAX_WALK_LOOKUPS,
  MAX_WALK_UNCONFIRMED,
  SpendTransaction,
} from '../../src/bitcoin/bitcoin-send.store';
import { LOCK_ACCOUNT_REQUESTS } from '../../src/bitcoin/chain/address-request';
import { MAX_INPUTS } from '../../src/bitcoin/coin-selection';
import { MAX_ANCESTOR_COUNT, MempoolAncestor } from '../../src/bitcoin/package-fee';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { API_ROLE } from '../../src/database/database-roles';
import { TestAuthenticator } from '../architecture/test-authenticator';
import { CHANGE, DESTINATION, RECEIVE, signedHex } from '../bitcoin-service.fixtures';
import { storeRelayFee } from '../support/relay-fee';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import {
  cosign,
  cosigners,
  previousTransactionTo,
  ultraAccountKey,
  ultraAddress,
  ultraDescriptor,
} from '../ultra.fixtures';

// What the feature `bitcoinSpeedUp` adds behind calls, at a volume like production's: 300,000 rows in each table these
// calls read (`btc_transaction`, `btc_utxo`, `btc_outgoing_transaction`, `btc_address_transaction`; production's
// numbers are not known here), over 1,000 accounts. The app runs in a process of its own
// (test/send/speed-up-volume-app.ts, started with the repository's ts-node), as the service runs in production: not in
// this one, whose heap holds jest and its TypeScript compiler. The test checks what the software does at this volume:
// the answers, the statements each read sends, the rows the walk leaves unfinished within its bounds, and the indexes
// the plans use. It fails on no time (A38, "Tests, result lists and coverage": a test never judges the rule;
// the measurement of the response times does, CONTRIBUTING.md, "Affected tests and response times"). It still times
// the whole requests as docs/response-time-rule.md, section 2, says and the reads alone, each `RUNS` times after one warm-up,
// and every run prints these figures (statements, the slowest and fastest run, the slowest statement, the split of the
// slowest run, the plans' execution times, the app's heap) as information for a pull request that changes these
// calls. `SPEED_UP_BASELINE=1` with `-t 'answers POST account'` times the same `POST account` cases with
// `bitcoinSpeedUp` off in the app's process (develop's answer for the same history rows), the share of the time that is
// not this feature's. The submits of an ordinary payment and of the DFX Ultra route are timed here too, with 1 input and
// with the most inputs a payment has: they are no part of the feature, but they queue their payments in the same
// outbox. A CPU profile of one more of each request says where its time goes.
//
// The last requests are those of a prepared payment without a time limit (docs/payment-lifecycle.md), beside 300,000
// prepared payments of the 1,000 accounts and an account that submitted 20,000 and ended 14,400 within a day (the most
// its prepare budget of 10 a minute allows): the check of a prepared payment, a prepare at the cap of live ones, and
// the statements behind them, with their plans and the rows each plan reads per table; the background sweep and a prepare
// beside 5,000 ended payments of one transaction of the account; then, beside 300,000 watched
// addresses with their requests, the check of a payment whose addresses are not synced.

const REGTEST = 'BitcoinRegtest';
const BITCOIN = `/v1/wallet/bitcoin/${REGTEST}`;
const ULTRA = `/v1/wallet/ultra/${REGTEST}`;
const ORIGIN = 'http://localhost:3000';
const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const ROWS = 300_000;
const RUNS = Number(process.env.SPEED_UP_RUNS ?? 5);
/** `bitcoinSpeedUp` off in the app's process: the baseline of `POST account` (see above). */
const BASELINE = process.env.SPEED_UP_BASELINE === '1';
/**
 * The longest wait for an answer of the app's process or for an HTTP answer of it: the timeout of each test, so it only
 * ends a process that hangs and fails no test for slow work (A38: a test never judges a time). The HTTP requests go
 * through `node:http`, which has no limit of its own on the wait for an answer; Node's `fetch` (undici) would give up
 * after 300 s without the answer's headers or between two parts of its body, shorter than this.
 */
const ASK_TIMEOUT_MS = 600_000;
/**
 * The time of the seeded chain tip, fee estimates and lowest fee rate: a day ahead, longer than any run of this test, so the
 * service, which refuses them one and two minutes after they were synced, never finds them stale however slowly the
 * test runs (as test/portfolio/portfolio-http.db-spec.ts seeds a sync state in the future).
 */
const SYNCED_AHEAD = `now() + interval '1 day'`;
const SCRIPT = Buffer.from(`0014${'11'.repeat(20)}`, 'hex');

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

type Runner = { query: (sql: string, parameters?: unknown[]) => Promise<any> };
type Answer = { status: number; body: any };
type Figure = { statements?: number; slowestMs: number; fastestMs: number };
/** The split of one timed request or read, as test/send/speed-up-volume-app.ts records it (its comment says each figure). */
type Split = { wallMs: number; [figure: string]: unknown };

/** The round trip of the slowest statement of a split (0 when it has none). */
const statementMsOf = (split: Split): number => (split.slowestStatement as { ms?: number } | null | undefined)?.ms ?? 0;

/** The split of the slowest of `splits`. */
const slowestOf = (splits: Split[]): Split =>
  splits.reduce((slowest, each) => (each.wallMs > slowest.wallMs ? each : slowest));

const md5 = (text: string) => createHash('md5').update(text).digest('hex');

/** The txid of the seeded confirmed transaction `index` (`md5('t' || i) || md5('u' || i)` below). */
const seededTxid = (index: number) => md5(`t${index}`) + md5(`u${index}`);

const round = (ms: number) => Math.round(ms * 10) / 10;

/**
 * The previous implementation of this branch's `speedUpParents` (the figures "before"): one walk per row, each with
 * develop's single-row `mempoolAncestors`. Not develop's account read: develop has no `speedUpParents`; develop's
 * answer of `POST account` is the HTTP baseline (`SPEED_UP_BASELINE=1`), named separately.
 */
async function oneWalkPerRow(runner: Runner, txids: readonly string[], limit: number): Promise<unknown> {
  const read = new SpendTransaction(runner as never, REGTEST);
  const distinct = [...new Set(txids)].sort();
  const ancestors = new Map<string, Map<string, MempoolAncestor>>();
  for (const txid of distinct) {
    ancestors.set(txid, await read.mempoolAncestors([txid], limit));
  }
  return { stale: await read.staleInputs(distinct), ancestors };
}

describe('the reads and requests of the speed-up at a volume like production (Postgres, HTTP)', () => {
  let owner: DataSource;
  let api: DataSource;
  let store: BitcoinSendStore;
  let app: ChildProcess;
  let baseUrl: string;
  let token: string;
  let accountId: string;
  const figures: Record<string, unknown> = {};
  /** The cases of `speedUpParents` whose previous one-walk-per-row read the last test times: their rows, by case. */
  const beforeOf = new Map<string, { rows: number; depth: number; tips: string[] }>();

  // The app's process: each message carries an id, its answer the same id. An answer that does not come within
  // `timeoutMs` fails the test with that message and ends the process (SIGKILL), so every later question fails at once
  // instead of waiting; when the process ends, every open question fails (the `exit` handler below).
  const pending = new Map<number, (answer: Record<string, any>) => void>();
  let nextId = 1;
  function ask(
    type: string,
    body: Record<string, unknown> = {},
    timeoutMs = ASK_TIMEOUT_MS,
  ): Promise<Record<string, any>> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (!app.connected) {
        reject(new Error(`app process not connected (asked ${type})`));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`app process did not answer ${type} within ${timeoutMs} ms`));
        app.kill('SIGKILL');
      }, timeoutMs);
      pending.set(id, (answer) => {
        clearTimeout(timer);
        if (answer.error) {
          reject(new Error(answer.error));
        } else {
          resolve(answer);
        }
      });
      app.send({ id, type, ...body });
    });
  }

  /** A read of the store the app's process times: `read` names it there. */
  type Read = { read: string; args: Record<string, unknown> };
  const parentsOf = (tips: string[]): Read => ({ read: 'speedUpParents', args: { tips, limit: MAX_ANCESTOR_COUNT } });

  /**
   * Runs `read` in the app's process once to warm up and `RUNS` times, counting statements and timing each of them as
   * the service runs it; answers the figures.
   */
  async function measure({
    read,
    args,
  }: Read): Promise<Required<Figure> & { runsMs: number[]; slowestStatementMs: number; slowestSplit: Split }> {
    const { statements, times, statementTimes, splits } = (await ask('measure', { read, args, runs: RUNS })) as {
      statements: number;
      times: number[];
      statementTimes: number[];
      splits: Split[];
    };
    return {
      statements,
      slowestMs: Math.max(...times),
      fastestMs: Math.min(...times),
      runsMs: times,
      slowestStatementMs: Math.max(...statementTimes),
      slowestSplit: slowestOf(splits),
    };
  }

  /**
   * The plan of a statement: its execution time, the indexes it scans, whether it read the heap for them, and the rows
   * its scans read per table, those a filter then left out included.
   */
  async function explain(
    sql: string,
    parameters?: unknown[],
  ): Promise<{ executionMs: number; indexes: string[]; nodes: string[]; rowsRead: Record<string, number> }> {
    const [
      {
        'QUERY PLAN': [explained],
      },
    ] = await api.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, parameters);
    const indexes = new Set<string>();
    const nodes = new Set<string>();
    const rowsRead: Record<string, number> = {};
    const walk = (node: Record<string, unknown>) => {
      if (typeof node['Relation Name'] === 'string' && String(node['Node Type']).endsWith('Scan')) {
        const each = ['Actual Rows', 'Rows Removed by Filter', 'Rows Removed by Index Recheck'].reduce(
          (sum, field) => sum + Number(node[field] ?? 0),
          0,
        );
        const table = node['Relation Name'];
        rowsRead[table] = (rowsRead[table] ?? 0) + each * Number(node['Actual Loops']);
      }
      if (typeof node['Index Name'] === 'string') {
        indexes.add(node['Index Name']);
        nodes.add(String(node['Node Type']));
      }
      ((node.Plans as Record<string, unknown>[] | undefined) ?? []).forEach(walk);
    };
    walk(explained.Plan);
    return {
      executionMs: explained['Execution Time'],
      indexes: [...indexes].sort(),
      nodes: [...nodes].sort(),
      rowsRead,
    };
  }

  /** The plan of the one statement `read` sends. */
  async function plan(read: (runner: Runner) => Promise<unknown>) {
    const sent: { sql: string; parameters?: unknown[] }[] = [];
    await read({ query: (sql, parameters) => (sent.push({ sql, parameters }), api.query(sql, parameters)) });
    expect(sent).toHaveLength(1);
    return explain(sent[0].sql, sent[0].parameters);
  }

  /** {@link plan} of each of the statements `write` sends, whose answers it does not use: only the explained runs write. */
  async function writePlans(write: (runner: Runner) => Promise<unknown>) {
    const sent: { sql: string; parameters?: unknown[] }[] = [];
    await write({ query: async (sql, parameters) => (sent.push({ sql, parameters }), [{ read: 0 }]) });
    const plans: Awaited<ReturnType<typeof explain>>[] = [];
    for (const { sql, parameters } of sent) {
      plans.push(await explain(sql, parameters));
    }
    return plans;
  }

  /** {@link writePlans} of a write that is one statement. */
  async function writePlan(write: (runner: Runner) => Promise<unknown>) {
    const plans = await writePlans(write);
    expect(plans).toHaveLength(1);
    return plans[0];
  }

  /**
   * An HTTP request to the app's process. One that is not answered within `ASK_TIMEOUT_MS` fails with a message that
   * names it and ends the process (SIGKILL), so every later request and question fails at once instead of waiting.
   * It is sent with `node:http`, so no shorter limit of the client ends it (see `ASK_TIMEOUT_MS`), and on a connection
   * of its own (`agent: false`): a kept-alive connection that the app's server closes after its idle limit (about 5 s)
   * would fail the next request with ECONNRESET when the process is slow between two answers.
   */
  async function call(method: string, path: string, json?: unknown): Promise<Answer> {
    if (app.exitCode !== null || app.signalCode !== null) {
      throw new Error(`app process ended (${app.exitCode ?? app.signalCode}): ${method} ${path} not sent`);
    }
    const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const sent = request(
        `${baseUrl}${path}`,
        {
          method,
          agent: false,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': body.length }),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            clearTimeout(timer);
            resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') });
          });
          response.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
        },
      );
      const timer = setTimeout(() => {
        app.kill('SIGKILL');
        sent.destroy(new Error(`app process did not answer ${method} ${path} within ${ASK_TIMEOUT_MS} ms`));
      }, ASK_TIMEOUT_MS);
      sent.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      sent.end(body);
    });
    return { status, body: text ? JSON.parse(text) : undefined };
  }

  /**
   * The whole request as docs/response-time-rule.md, section 2, measures it: the app's process times it from the moment it has
   * received the request line and the headers (the HTTP server's `request` event) to the moment it has handed the last
   * byte of the answer to the transport (the response's `finish` event). Once to warm up, then `RUNS` times, each after
   * `before` (not timed); every answer must have `status`. Also the slowest statement of every timed request (the
   * longest round trip of a statement the app's process sent that ended inside the request; statements of the app's own
   * background work in that time are counted too, so the figure can only be larger than the request's own) and the split
   * of the request it was in.
   */
  async function timed(
    send: () => Promise<Answer>,
    status: number,
    before: () => Promise<unknown> = async () => undefined,
  ): Promise<
    Figure & {
      answer: Answer;
      runsMs: number[];
      slowestSplit: Split;
      slowestStatementMs: number;
      slowestStatementSplit: Split;
    }
  > {
    await before();
    let answer = await send();
    expect([answer.status, answer.body?.code]).toEqual([status, answer.body?.code]);
    const times: number[] = [];
    const splits: Split[] = [];
    for (let run = 0; run < RUNS; run++) {
      await before();
      await ask('durations');
      answer = await send();
      const { durations, splits: served } = (await ask('durations')) as { durations: number[]; splits: Split[] };
      expect([answer.status, durations.length]).toEqual([status, 1]);
      times.push(durations[0]);
      splits.push(served[0]);
    }
    const byStatement = splits.reduce((most, each) => (statementMsOf(each) > statementMsOf(most) ? each : most));
    return {
      slowestMs: Math.max(...times),
      fastestMs: Math.min(...times),
      answer,
      runsMs: times,
      slowestSplit: slowestOf(splits),
      slowestStatementMs: statementMsOf(byStatement),
      slowestStatementSplit: byStatement,
    };
  }

  /**
   * Where the main thread of the app's process spends its time in one more request, sent after `before` and not timed
   * (its figures: test/send/speed-up-volume-app.ts, `profileFigures`).
   */
  async function profiled(send: () => Promise<Answer>, status: number, before: () => Promise<unknown>) {
    await before();
    await ask('profile start');
    const answer = await send();
    const { profile } = await ask('profile stop');
    expect(answer.status).toBe(status);
    return profile;
  }

  const network = bitcoinNetwork(REGTEST) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
  const scriptOf = (address: string) => Buffer.from(decodeWalletAddress(network, address).script);

  beforeAll(async () => {
    owner = await freshSchema();
    // No sync service runs here. Every check and submit judges by the stored lowest fee rate of the node; the payments
    // of this file pay more.
    await storeRelayFee(owner, 0.1, SYNCED_AHEAD);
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
    // Confirmed transactions of every account, each with one output the sync service stores, a third of them spent,
    // and their history rows.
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
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       SELECT $1, 'bcrt1qvolume' || (1 + i % 1000), md5('t' || i) || md5('u' || i), 10000, 0, 100 + i / 1000, now()
       FROM generate_series(1, $2::int) i`,
      [REGTEST, ROWS],
    );
    // The outbox of every account, a synthetic distribution (row i of 300,000, account 1 + i % 1000): status `replaced`
    // where i % 10 = 9, else `confirmed`; where i % 10 = 0 a replacement row (`replacement_kind` `speedUp` where
    // i % 20 = 0, else `cancel`) whose `replaces_txid` names row i - 1000 (the same account; a `confirmed` row, or no
    // stored row for i <= 1000). So the rows that name a replaced payment and the `replaced` rows are not the same
    // pairs: the volume of the joins on `replaces_txid` is there, a coherent pair is not. The linking with a coherent
    // pair (a payment `replaced` by its confirmed speed-up and by a later cancellation) is verified by "reads a payment
    // with its live speed-up, the version that replaced it, and a speed-up as such" in
    // test/send/bitcoin-speed-up.store.db-spec.ts.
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
      'btc_address_transaction',
      'btc_outgoing_transaction',
    ]) {
      await owner.query(`VACUUM (ANALYZE) "${table}"`);
    }
    // The tables as production has them, settled: the bulk load above (1.2 million rows in seconds) is written back
    // now, not by a checkpoint that runs while the requests are timed (runs of this test without it had one running
    // then), and vacuumed, so no autovacuum of the load runs while they are timed either.
    await owner.query('CHECKPOINT');

    // The app in its own process (test/send/speed-up-volume-app.ts), with bitcoinSpeedUp on and the budgets of prepare
    // and submit replaced; it answers with its address once it listens.
    app = fork(join(__dirname, 'speed-up-volume-app.ts'), [], {
      execArgv: ['-r', 'ts-node/register/transpile-only'],
      env: {
        ...process.env,
        ENVIRONMENT: 'loc',
        DATABASE_URL: testDatabaseUrl(),
        WALLET_SESSION_SECRET: 'speed-up-volume-test-session-secret-0032',
        PASSKEY_RP_ID: 'localhost',
        PASSKEY_ORIGIN: ORIGIN,
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    // The process ends (stopped, killed, crashed): every open question fails with its exit code or signal. The process
    // ends itself when this one goes away (its `disconnect` handler).
    app.on('exit', (code, signal) => {
      for (const [id, settle] of pending) {
        pending.delete(id);
        settle({ error: `app process ended (${code ?? signal})` });
      }
    });
    const listening = new Promise<Record<string, any>>((resolve) => pending.set(0, resolve));
    app.on('message', (answer: Record<string, any>) => {
      const settle = pending.get(answer.id);
      pending.delete(answer.id);
      settle?.(answer);
    });
    const started = await listening;
    if (started.error) {
      throw new Error(started.error);
    }
    baseUrl = started.url;
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const begin = await call('POST', '/v1/wallet/register/begin', {});
    // The challenge expires 300 s after the begin (`CHALLENGE_TTL_SECONDS`); a day ahead, no slowness between the two
    // calls expires it. The finish still checks the challenge, its purpose and the authenticator's answer.
    await owner.query(`UPDATE "passkey_challenge" SET "expires_at" = now() + interval '1 day' WHERE "id" = $1`, [
      begin.body.challengeId,
    ]);
    const finish = await call('POST', '/v1/wallet/register/finish', {
      challengeId: begin.body.challengeId,
      response: passkey.register(begin.body.challenge),
    });
    expect(finish.status).toBe(200);
    token = finish.body.token;
    accountId = finish.body.accountId;
    await owner.query(
      `INSERT INTO btc_chain_tip (blockchain, height, hash, node_height, synced_at) VALUES ($1, 200, $2, 200, ${SYNCED_AHEAD})`,
      [REGTEST, '00'.repeat(32)],
    );
    // `fast` 200 sat/vB: the highest custom rate is 1,000 sat/vB (five times `fast`, at most 1,000).
    await owner.query(
      `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at") VALUES ($1, $2, ${SYNCED_AHEAD})`,
      [REGTEST, JSON.stringify({ '1': 200, '6': 2, '144': 1 })],
    );
    for (const sql of [
      `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
       SELECT $1, address, $2, 'synced', now(), 200 FROM unnest($3::text[]) AS address`,
      `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
       SELECT $1, $2, address, now() - interval '1 hour' FROM unnest($3::text[]) AS address`,
      `INSERT INTO btc_address_owner (blockchain, address, wallet_account_id)
       SELECT $1, address, $2 FROM unnest($3::text[]) AS address`,
    ]) {
      await owner.query(sql, [REGTEST, accountId, [RECEIVE, CHANGE]]);
    }
  }, 600_000);

  afterAll(async () => {
    if (app?.connected) {
      // The heap of the app's process: its largest use after any timed request or read, in MB.
      const heap = await ask('heap', {}, 10_000).catch((error: Error) => ({ error: error.message }));
      figures['heap of the app process (MB, peak used)'] =
        'peakHeapUsed' in heap ? Math.round(heap.peakHeapUsed / 1_048_576) : heap.error;
      // At most 10 s for the process to stop; then it is killed.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        ask('stop', {}, 10_000).catch(() => undefined),
        new Promise((resolve) => (timer = setTimeout(resolve, 10_000))),
      ]);
      clearTimeout(timer);
    }
    if (app && app.exitCode === null && app.signalCode === null) {
      app.kill('SIGKILL');
    }
    // Every run prints its figures, a failed one too, rounded to 0.1 ms. No assertion compares a time.
    console.log(JSON.stringify(figures, (_key, value) => (typeof value === 'number' ? round(value) : value), 1));
    await api?.destroy();
    await owner?.destroy();
    // The timeout of the tests: the two caught 10 s waits and closing the database connections fail nothing however
    // slowly they run.
  }, 600_000);

  /** Stores the unconfirmed transactions `raws` (fee 300, vsize 110 unless given) and answers their txids. */
  async function unconfirmed(raws: Buffer[], fee = 300, vsize = 110): Promise<string[]> {
    const txids = raws.map((raw) => txidFromSerialization(raw));
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
         "synced_at", "unconfirmed_parents")
       SELECT $1, t.txid, t.raw, NULL, $4, $5, 'mempool', now(), true FROM unnest($2::text[], $3::text[]) AS t(txid, raw)`,
      [REGTEST, txids, raws.map((raw) => raw.toString('hex')), fee, vsize],
    );
    return txids;
  }

  /** Removes every unconfirmed transaction and what the account built on them. */
  async function clean(): Promise<void> {
    await owner.query(`DELETE FROM "btc_transaction" WHERE "block_height" IS NULL`);
    await owner.query(`DELETE FROM "btc_address_transaction" WHERE "address" = ANY($1::text[])`, [[RECEIVE, CHANGE]]);
    await owner.query(`DELETE FROM "btc_utxo" WHERE "address" = ANY($1::text[])`, [[RECEIVE, CHANGE]]);
    await owner.query(`DELETE FROM "btc_outgoing_transaction" WHERE "wallet_account_id" = $1`, [accountId]);
    await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1`, [accountId]);
  }

  /** `rows` incoming transactions, each the end of a chain of `depth` unconfirmed ones on a stored confirmed output. */
  async function chains(rows: number, depth: number): Promise<string[]> {
    await clean();
    const raws: Buffer[] = [];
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
        raws.push(raw);
      }
      tips.push(spends);
    }
    await unconfirmed(raws);
    await owner.query(`ANALYZE "btc_transaction"`);
    return tips;
  }

  /**
   * 100 incoming transactions, each spending `fan` unconfirmed ones of its own (on stored confirmed outputs) of
   * `outputs` outputs each (1: 82 bytes; 35: 1,136 bytes; 300: 9,353 bytes). A row of 1 input has 82 bytes.
   */
  async function fans(fan: number, outputs = 1): Promise<string[]> {
    await clean();
    const raws: Buffer[] = [];
    for (let row = 0; row < 100; row++) {
      const parents = Array.from({ length: fan }, (_, each) => {
        const raw = serializeWithoutWitness(
          [{ txid: seededTxid(2_000 + row * fan + each), vout: 0 }],
          Array.from({ length: outputs }, (_, output) => ({ value: 50_000 + output, script: SCRIPT })),
          FINAL_SEQUENCE,
        );
        raws.push(raw);
        return txidFromSerialization(raw);
      });
      raws.push(
        serializeWithoutWitness(
          parents.map((txid) => ({ txid, vout: 0 })),
          [{ value: 1_000_000 + row, script: SCRIPT }],
          FINAL_SEQUENCE,
        ),
      );
    }
    await unconfirmed(raws);
    await owner.query(`ANALYZE "btc_transaction"`);
    return raws.filter((_, index) => index % (fan + 1) === fan).map((raw) => txidFromSerialization(raw));
  }

  /** 100 incoming transactions, each spending `inputs` stored confirmed coins of its own. */
  async function onConfirmed(inputs: number): Promise<string[]> {
    await clean();
    const raws = Array.from({ length: 100 }, (_, row) =>
      serializeWithoutWitness(
        Array.from({ length: inputs }, (_, each) => ({ txid: seededTxid(10_000 + row * inputs + each), vout: 0 })),
        [{ value: 1_000_000 + row, script: SCRIPT }],
        FINAL_SEQUENCE,
      ),
    );
    const tips = await unconfirmed(raws);
    await owner.query(`ANALYZE "btc_transaction"`);
    return tips;
  }

  /** The unconfirmed incoming history of the account: each of `txids` pays 10,000 sat to RECEIVE (output 0). */
  async function inHistory(txids: string[]): Promise<void> {
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time") SELECT $1, $2, txid, 10000, 0, NULL, NULL FROM unnest($3::text[]) AS txid`,
      [REGTEST, RECEIVE, txids],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       SELECT $1, txid, 0, $2, 10000, $3, NULL, now() FROM unnest($4::text[]) AS txid`,
      [REGTEST, RECEIVE, scriptOf(RECEIVE).toString('hex'), txids],
    );
  }

  const account = () => call('POST', `${BITCOIN}/account`, { addresses: [RECEIVE, CHANGE], historyLimit: 100 });

  /** The figures of a timed request, without its answer: the split of its slowest run among them. */
  const only = (figure: Figure & { runsMs?: number[]; slowestSplit?: Split; slowestStatementMs?: number }) => ({
    slowestMs: figure.slowestMs,
    fastestMs: figure.fastestMs,
    runsMs: figure.runsMs,
    slowestSplit: figure.slowestSplit,
    slowestStatementMs: figure.slowestStatementMs,
  });

  /** The reasons of the history rows of an account answer, counted. */
  const reasons = (answer: Answer) =>
    (answer.body.history as { speedUp?: { possible: boolean; reason?: string } }[]).reduce(
      (counts, row) => {
        const key = row.speedUp?.reason ?? (row.speedUp?.possible ? 'possible' : 'none');
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      },
      {} as Record<string, number>,
    );

  describe('the reads', () => {
    for (const rows of [50, 100]) {
      for (const depth of [1, 5, 24]) {
        it(`reads the speed-up parents of ${rows} history rows of ${depth} unconfirmed transactions each`, async () => {
          const tips = await chains(rows, depth);
          const after = await measure(parentsOf(tips));
          // This branch's previous one-walk-per-row read (no request of this head runs it) is timed on the same rows by
          // the last test, after every timed read and request: what it allocates in the app's process (about 400 MB
          // over the six cases, sampled with V8's heap profiler, near a third of all the app allocates in a run) is timed
          // last so that this allocation does not fall into the windows of later timed reads and requests.
          beforeOf.set(`speedUpParents ${rows} rows x ${depth}`, { rows, depth, tips });
          // The same answer, in one walk of depth + 1 levels and the read of the out-of-date versions, while the rows
          // hold at most `MAX_WALK_UNCONFIRMED` unconfirmed transactions (250); beyond, the rows that do not fit are
          // not finished, every other one is the same.
          const batched = (await store.speedUpParents(REGTEST, tips, MAX_ANCESTOR_COUNT)) as {
            ancestors: Map<string, Map<string, MempoolAncestor>>;
            cutOff?: string[];
          };
          const alone = (await oneWalkPerRow(api, tips, MAX_ANCESTOR_COUNT)) as {
            ancestors: Map<string, Map<string, MempoolAncestor>>;
          };
          const unfinished = new Set(batched.cutOff ?? []);
          expect(unfinished.size > 0).toBe(rows * depth > MAX_WALK_UNCONFIRMED);
          for (const [tip, walk] of alone.ancestors) {
            if (!unfinished.has(tip)) {
              expect(batched.ancestors.get(tip)).toEqual(walk);
            }
          }
          figures[`speedUpParents ${rows} rows x ${depth}`] = { after, unfinished: unfinished.size };
          expect(after.statements).toBeLessThanOrEqual(depth + 2);
        }, 600_000);
      }
    }

    it('reads at most 250 unconfirmed transactions for all rows, and leaves the rows beyond unfinished', async () => {
      expect(MAX_WALK_UNCONFIRMED).toBe(250);
      const read = (tips: string[]) => (runner: Runner) =>
        store.speedUpParents(REGTEST, tips, MAX_ANCESTOR_COUNT, runner as never);
      // 100 rows of 1 unconfirmed parent each: 100 + 100, all read.
      const full = await fans(1);
      expect((await read(full)(api)).cutOff).toBeUndefined();
      const within = await measure(parentsOf(full));
      // 2 parents each: 100 + 200; the rows are served in row order, the 150 left take the parents of the first 75
      // rows, the last 25 rows are not finished.
      const beyond = await fans(2);
      const cutOff = (await read(beyond)(api)).cutOff ?? [];
      expect(cutOff).toEqual([...beyond].sort().slice(75));
      const over = await measure(parentsOf(beyond));
      figures['speedUpParents 100 rows x 1 unconfirmed parent (200)'] = within;
      figures['speedUpParents 100 rows x 2 unconfirmed parents (beyond 250)'] = {
        ...over,
        unfinished: cutOff.length,
      };
      // The rows, their parents, the parents' inputs (in blocks), the out-of-date versions.
      expect([within.statements, over.statements]).toEqual([4, 4]);
    }, 600_000);

    it('reads at most 125 kB of transactions for all rows, and leaves the rows beyond unfinished', async () => {
      expect(MAX_WALK_HEX_CHARS).toBe(250_000);
      const read = (tips: string[]) => (runner: Runner) =>
        store.speedUpParents(REGTEST, tips, MAX_ANCESTOR_COUNT, runner as never);
      // The 100 rows of 1 input (82 bytes, 16,400 hex characters) and 100 parents of 1,136 bytes (35 outputs: 227,200):
      // 243,600 of the 250,000; every walk is read.
      const full = await fans(1, 35);
      expect((await read(full)(api)).cutOff).toBeUndefined();
      const within = await measure(parentsOf(full));
      // 100 parents of 9,353 bytes (300 outputs): after the rows, 12 parents fit (233,600 / 18,706), those of the first
      // 12 rows in row order; the last 88 rows stop.
      const large = await fans(1, 300);
      const cutOff = (await read(large)(api)).cutOff ?? [];
      expect(cutOff).toEqual([...large].sort().slice(12));
      const beyond = await measure(parentsOf(large));
      figures['speedUpParents 100 rows x 1 parent of 1,136 bytes (243,600 hex characters)'] = within;
      figures['speedUpParents 100 rows x 1 parent of 9,353 bytes (beyond 125 kB)'] = {
        ...beyond,
        unfinished: cutOff.length,
      };
    }, 600_000);

    it('reads rows of many confirmed inputs: 100 x 14 in full, 100 x 26, 49 and 200 up to the lookups', async () => {
      // The rows take 100 lookups, their inputs 100 x `inputs`: 1,500 fit exactly into the 1,500 of `MAX_WALK_LOOKUPS`;
      // of the 1,400 left after the rows, 100 x 26 take the first 53 rows in row order (1,378), 100 x 49 the first 28
      // (1,372), 100 x 200 the first 7 (1,400); the other 47, 72 and 93 are not finished.
      expect(MAX_WALK_LOOKUPS).toBe(1_500);
      for (const [inputs, unfinished] of [
        [14, 0],
        [26, 47],
        [49, 72],
        [200, 93],
      ]) {
        const tips = await onConfirmed(inputs);
        const sent: { sql: string; parameters?: unknown[] }[] = [];
        const read = await store.speedUpParents(REGTEST, tips, MAX_ANCESTOR_COUNT, {
          query: (sql: string, parameters?: unknown[]) => (sent.push({ sql, parameters }), api.query(sql, parameters)),
        } as never);
        // Every finished walk is the row alone, its inputs in blocks.
        const cutOff = new Set(read.cutOff ?? []);
        expect([cutOff.size, [...read.ancestors].every(([tip, walk]) => cutOff.has(tip) || walk.size === 1)]).toEqual([
          unfinished,
          true,
        ]);
        const figure = await measure(parentsOf(tips));
        // The second level asks for the inputs of the rows at once, none of them read (all in blocks).
        const level = await explain(sent[1].sql, sent[1].parameters);
        figures[`speedUpParents 100 rows x ${inputs} confirmed inputs`] = {
          ...figure,
          lookedUp: (sent[1].parameters?.[1] as string[]).length,
          unfinished,
          level,
        };
        expect(figure.statements).toBe(3);
      }
    }, 600_000);

    it('reads spentOnward of the 50 payments of the account and of one locked payment on the index', async () => {
      const view = (speedUp: boolean) => (runner: Runner) =>
        store.outgoingOfAccount(ACCOUNT, REGTEST, 7 * 24 * 3_600_000, 50, null, runner as never, speedUp);
      // The account's third payment: its output is spent onward.
      const lock = (speedUp: boolean) => (runner: Runner) =>
        new SpendTransaction(runner as never, REGTEST).lockOutgoing(seededTxid(3), ACCOUNT, null, speedUp);
      expect(await view(true)(api)).toHaveLength(50);
      expect((await view(true)(api)).filter((row: { spentOnward?: boolean }) => row.spentOnward)).toHaveLength(16);
      expect(await lock(true)(api)).toMatchObject({ spentOnward: true });
      const viewIn = (speedUp: boolean): Read => ({ read: 'outgoingOfAccount', args: { account: ACCOUNT, speedUp } });
      const lockIn = (speedUp: boolean): Read => ({
        read: 'lockOutgoing',
        args: { txid: seededTxid(3), account: ACCOUNT, speedUp },
      });
      const outgoing = {
        off: await measure(viewIn(false)),
        on: await measure(viewIn(true)),
        plan: await plan(view(true)),
      };
      const locked = {
        off: await measure(lockIn(false)),
        on: await measure(lockIn(true)),
        plan: await plan(lock(true)),
      };
      figures['outgoingOfAccount 50 rows'] = outgoing;
      figures['lockOutgoing'] = locked;
      for (const each of [outgoing, locked]) {
        expect(each.plan.indexes).toContain('PK_btc_utxo');
      }
    }, 600_000);

    it('reads the out-of-date versions of 1 and of 100 txids', async () => {
      // The first 100 payments of the outbox: every tenth was replaced (9, 19, ..., 99).
      const txids = Array.from({ length: 100 }, (_, index) => md5(`o${index + 1}`) + md5(`p${index + 1}`));
      const stale = (count: number) => (runner: Runner) =>
        new SpendTransaction(runner as never, REGTEST).staleInputs(txids.slice(0, count));
      expect(await stale(100)(api)).toHaveLength(10);
      for (const count of [1, 100]) {
        const figure = {
          run: await measure({ read: 'staleInputs', args: { txids: txids.slice(0, count) } }),
          plan: await plan(stale(count)),
        };
        figures[`staleInputs ${count}`] = figure;
      }
    }, 600_000);
  });

  describe('the whole requests over HTTP', () => {
    it('answers POST account with 100 unconfirmed incoming rows: chains of 24, both bounds, many inputs', async () => {
      const cases: [string, () => Promise<string[]>][] = [
        ['100 rows x 24 unconfirmed (beyond 250)', () => chains(100, 24)],
        ['100 rows x 1 unconfirmed parent (200)', () => fans(1)],
        ['100 rows x 2 unconfirmed parents (beyond 250)', () => fans(2)],
        ['100 rows x 1 parent of 1,136 bytes (243,600 hex characters)', () => fans(1, 35)],
        ['100 rows x 1 parent of 9,353 bytes (beyond 125 kB)', () => fans(1, 300)],
        ['100 rows x 14 confirmed inputs (1,500 lookups)', () => onConfirmed(14)],
        ['100 rows x 49 confirmed inputs (beyond 1,500 lookups)', () => onConfirmed(49)],
        ['100 rows x 200 confirmed inputs (beyond 1,500 lookups)', () => onConfirmed(200)],
      ];
      // The rows the walk leaves unfinished within the bounds (`AncestryUnknown`), as the reads above count them.
      const unknownRows: Record<string, number> = {
        '100 rows x 24 unconfirmed (beyond 250)': 100,
        '100 rows x 1 unconfirmed parent (200)': 0,
        '100 rows x 2 unconfirmed parents (beyond 250)': 25,
        '100 rows x 1 parent of 1,136 bytes (243,600 hex characters)': 0,
        '100 rows x 1 parent of 9,353 bytes (beyond 125 kB)': 88,
        '100 rows x 14 confirmed inputs (1,500 lookups)': 0,
        '100 rows x 49 confirmed inputs (beyond 1,500 lookups)': 72,
        '100 rows x 200 confirmed inputs (beyond 1,500 lookups)': 93,
      };
      for (const [name, build] of cases) {
        await inHistory(await build());
        const figure = await timed(account, 200);
        const counted = reasons(figure.answer);
        figures[`POST account: ${name}`] = {
          slowestMs: figure.slowestMs,
          fastestMs: figure.fastestMs,
          runsMs: figure.runsMs,
          slowestSplit: figure.slowestSplit,
          slowestStatementMs: figure.slowestStatementMs,
          reasons: counted,
        };
        // With `bitcoinSpeedUp` off (SPEED_UP_BASELINE) no row carries `speedUp`.
        expect([name, counted.AncestryUnknown ?? 0]).toEqual([name, BASELINE ? 0 : unknownRows[name]]);
      }
    }, 600_000);

    it('answers a row left unfinished by another row with AncestryUnknown, and its child is still prepared', async () => {
      await clean();
      // The parent of one row is 124,828 bytes, and that row is first in row order; the other row's parent is 82 bytes.
      // The two rows (82 bytes each) and the large parent take 249,984 of the 250,000 hex characters.
      const [large, small] = await unconfirmed([
        serializeWithoutWitness(
          [{ txid: seededTxid(50_000), vout: 0 }],
          Array.from({ length: 4_025 }, (_, output) => ({ value: 1_000 + output, script: SCRIPT })),
          FINAL_SEQUENCE,
        ),
        serializeWithoutWitness(
          [{ txid: seededTxid(50_001), vout: 0 }],
          [{ value: 200_000, script: SCRIPT }],
          FINAL_SEQUENCE,
        ),
      ]);
      const pay = (spends: string, value: number) =>
        serializeWithoutWitness([{ txid: spends, vout: 0 }], [{ value, script: scriptOf(RECEIVE) }], FINAL_SEQUENCE);
      let value = 150_000;
      while (txidFromSerialization(pay(small, value)) < txidFromSerialization(pay(large, 10_000))) {
        value++;
      }
      const [onLarge, onSmall] = await unconfirmed([pay(large, 10_000), pay(small, value)]);
      await inHistory([onLarge, onSmall]);
      await owner.query(`UPDATE "btc_utxo" SET "value" = $2 WHERE "txid" = $1`, [onSmall, value]);
      const answer = await account();
      expect(answer.status).toBe(200);
      const rowOf = (txid: string) =>
        (answer.body.history as { txid: string; speedUp?: unknown }[]).find((row) => row.txid === txid)?.speedUp;
      expect(rowOf(onSmall)).toEqual({ possible: false, reason: 'AncestryUnknown' });
      expect(rowOf(onLarge)).toEqual({ possible: true });
      // The route walks the row's ancestors alone and prepares its child.
      const child = await call('POST', `${BITCOIN}/incoming/${onSmall}/speed-up`, {
        addresses: [RECEIVE],
        feeRateSatPerVb: 10,
      });
      expect(child).toMatchObject({ status: 201, body: { kind: 'childPaysForParent', parentTxid: onSmall } });
    }, 600_000);

    it('prepares and submits a child of a parent with the largest ancestor set', async () => {
      await clean();
      // 24 ancestors, the parent included (the most a child may have: Core's 25 with the child), of 15,987 bytes each
      // (514 outputs): the vsize of each is stored as 4,000 vB (96,000 vB in all, within Core's 101,000 vB), as for a
      // transaction whose witness takes three quarters of its bytes.
      const raws: Buffer[] = [];
      let spends = seededTxid(60_000);
      for (let level = 0; level < 24; level++) {
        const outputs = Array.from({ length: 514 }, (_, output) => ({ value: 1_000 + output, script: SCRIPT }));
        if (level === 23) {
          outputs[0] = { value: 10_000_000, script: scriptOf(RECEIVE) };
        }
        const raw = serializeWithoutWitness([{ txid: spends, vout: 0 }], outputs, FINAL_SEQUENCE);
        raws.push(raw);
        spends = txidFromSerialization(raw);
      }
      expect(raws.every((raw) => raw.length === 15_987)).toBe(true);
      await unconfirmed(raws, 4_000, 4_000);
      const parent = spends;
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
         VALUES ($1, $2, 0, $3, 10000000, $4, NULL, now())`,
        [REGTEST, parent, RECEIVE, scriptOf(RECEIVE).toString('hex')],
      );
      await owner.query(`ANALYZE "btc_transaction"`);
      const dropPrepared = () =>
        owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1`, [accountId]);
      const prepare = () =>
        call('POST', `${BITCOIN}/incoming/${parent}/speed-up`, { addresses: [RECEIVE], feeRateSatPerVb: 10 });
      const prepared = await timed(prepare, 201, dropPrepared);
      // Submit: each run a new child, prepared before (not timed); the one before is taken out of the outbox.
      let child: Answer | undefined;
      const submitted = await timed(
        () =>
          call('POST', `${BITCOIN}/submit`, {
            prepareId: (child as Answer).body.prepareId,
            transactionHex: signedHex((child as Answer).body),
          }),
        202,
        async () => {
          await owner.query(`DELETE FROM "btc_outgoing_transaction" WHERE "wallet_account_id" = $1`, [accountId]);
          await dropPrepared();
          child = await prepare();
          expect(child.status).toBe(201);
        },
      );
      figures['POST incoming/:txid/speed-up, 24 ancestors of 15,987 bytes'] = only(prepared);
      figures['POST submit of the child'] = only(submitted);
    }, 600_000);

    it('prepares and submits a speed-up of a payment with 1,000 spendable outputs, up to 1,000 sat/vB', async () => {
      await clean();
      // 1,000 confirmed outputs of 1,000,000 sat at RECEIVE, with their stored transactions.
      const raws = Array.from({ length: 1_000 }, (_, index) =>
        serializeWithoutWitness(
          [{ txid: seededTxid(70_000 + index), vout: 0 }],
          [{ value: 1_000_000, script: scriptOf(RECEIVE) }],
          FINAL_SEQUENCE,
        ),
      );
      const coins = raws.map((raw) => txidFromSerialization(raw));
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
           "synced_at", "unconfirmed_parents")
         SELECT $1, t.txid, t.raw, 150, 200, 110, 'confirmed', now(), false FROM unnest($2::text[], $3::text[]) AS t(txid, raw)`,
        [REGTEST, coins, raws.map((raw) => raw.toString('hex'))],
      );
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
         SELECT $1, txid, 0, $2, 1000000, $3, 150, now() FROM unnest($4::text[]) AS txid`,
        [REGTEST, RECEIVE, scriptOf(RECEIVE).toString('hex'), coins],
      );
      await owner.query(`ANALYZE "btc_utxo"`);
      const payment = await call('POST', `${BITCOIN}/prepare`, {
        addresses: [RECEIVE, CHANGE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '1500000',
        feeRateSatPerVb: 2,
      });
      expect(payment.status).toBe(201);
      const submit = (prepared: Answer) =>
        call('POST', `${BITCOIN}/submit`, {
          prepareId: prepared.body.prepareId,
          transactionHex: signedHex(prepared.body),
        });
      expect((await submit(payment)).status).toBe(202);
      await owner.query(`UPDATE btc_outgoing_transaction SET status = 'broadcast', attempts = 1 WHERE txid = $1`, [
        payment.body.txid,
      ]);
      // Every prepared payment of the account but the payment's own, a submitted one too: without its outbox row it says
      // that its transaction was sent, and the next run prepares exactly that transaction.
      const dropPrepared = () =>
        owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1 AND "txid" <> $2`, [
          accountId,
          payment.body.txid,
        ]);
      // Every outbox row of the account but the payment: a submitted row stays queued (no broadcaster runs here), and an
      // unresolved payment would refuse the next prepare.
      const dropOthers = () =>
        owner.query(`DELETE FROM "btc_outgoing_transaction" WHERE "wallet_account_id" = $1 AND "txid" <> $2`, [
          accountId,
          payment.body.txid,
        ]);
      const speedUp = (rate: number) => () =>
        call('POST', `${BITCOIN}/outgoing/${payment.body.txid}/speed-up`, { feeRateSatPerVb: rate });
      // At the highest rate, 1,000 sat/vB: the plan adds coins from the 1,000.
      const highest = await timed(speedUp(1000), 201, dropPrepared);
      // Below the floor: the search for the lowest rate it accepts, from the floor up to 1,000 sat/vB.
      const below = await timed(speedUp(0.1), 422, dropPrepared);
      expect(below.answer.body.code).toBe('FeeRateTooLow');
      // The live version paying 1,100 sat/vB (its stored fee raised): its floor is above 1,000 sat/vB, so no step up to
      // 1,000 sat/vB is accepted (SpeedUpNotPossible).
      const [{ vsize }] = await owner.query(
        `SELECT octet_length(raw_hex) / 2 AS vsize FROM btc_outgoing_transaction WHERE txid = $1`,
        [payment.body.txid],
      );
      const [{ fee }] = await owner.query(`SELECT fee FROM btc_outgoing_transaction WHERE txid = $1`, [
        payment.body.txid,
      ]);
      await owner.query(`UPDATE btc_outgoing_transaction SET fee = $2 WHERE txid = $1`, [
        payment.body.txid,
        Number(vsize) * 1_100,
      ]);
      const nothing = await timed(speedUp(1000), 409, dropPrepared);
      expect(nothing.answer.body.code).toBe('SpeedUpNotPossible');
      await owner.query(`UPDATE btc_outgoing_transaction SET fee = $2 WHERE txid = $1`, [payment.body.txid, fee]);
      // Submit: each run a new speed-up at 1,000 sat/vB, prepared before (not timed); the one before is taken out.
      let prepared: Answer | undefined;
      const submittedSpeedUp = await timed(
        () => submit(prepared as Answer),
        202,
        async () => {
          await dropOthers();
          await dropPrepared();
          prepared = await speedUp(1000)();
          expect(prepared.status).toBe(201);
        },
      );
      // An ordinary payment's submit, for comparison: each run a new payment of 40,000 sat.
      const submittedPayment = await timed(
        () => submit(prepared as Answer),
        202,
        async () => {
          await dropOthers();
          await dropPrepared();
          prepared = await call('POST', `${BITCOIN}/prepare`, {
            addresses: [RECEIVE, CHANGE],
            changeAddress: CHANGE,
            destination: DESTINATION,
            amount: '40000',
            feeRateSatPerVb: 2,
          });
          expect(prepared.status).toBe(201);
        },
      );
      for (const [name, figure] of [
        ['POST outgoing/:txid/speed-up at 1,000 sat/vB, 1,000 outputs', highest],
        ['POST outgoing/:txid/speed-up below the floor (FeeRateTooLow), 1,000 outputs', below],
        ['POST outgoing/:txid/speed-up, floor above 1,000 sat/vB (SpeedUpNotPossible), 1,000 outputs', nothing],
        ['POST submit of the speed-up', submittedSpeedUp],
        ['POST submit of an ordinary payment', submittedPayment],
      ] as const) {
        figures[name] = only(figure);
      }
    }, 600_000);

    /**
     * Stores one confirmed output of 1,000,000 sat per input, each of a previous transaction of its own. The previous
     * transactions are the same ones at each call, and `clean` leaves them (they are confirmed): stored ones are kept.
     */
    async function coinsOf(address: string, script: Uint8Array): Promise<void> {
      const coins = Array.from({ length: MAX_INPUTS }, (_, index) =>
        previousTransactionTo(script, 1_000_000, index + 1),
      );
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
           "synced_at", "unconfirmed_parents")
         SELECT $1, t.txid, t.raw, 150, 200, 110, 'confirmed', now(), false FROM unnest($2::text[], $3::text[]) AS t(txid, raw)
         ON CONFLICT ("blockchain", "txid") DO NOTHING`,
        [REGTEST, coins.map(({ txid }) => txid), coins.map(({ hex }) => hex)],
      );
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
         SELECT $1, txid, 0, $2, 1000000, $3, 150, now() FROM unnest($4::text[]) AS txid`,
        [REGTEST, address, Buffer.from(script).toString('hex'), coins.map(({ txid }) => txid)],
      );
      await owner.query(`ANALYZE "btc_utxo"`);
    }

    const dropPayments = async () => {
      await owner.query(`DELETE FROM "btc_outgoing_transaction" WHERE "wallet_account_id" = $1`, [accountId]);
      await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1`, [accountId]);
    };

    it('submits Bitcoin payments of 1 input and of the most inputs a payment has', async () => {
      await clean();
      await coinsOf(RECEIVE, scriptOf(RECEIVE));
      for (const [inputs, amount] of [
        [1, '40000'],
        [MAX_INPUTS, 'max'],
      ] as const) {
        // Each run a new payment, prepared and signed before (not timed); the one before is taken out.
        let body: { prepareId: string; transactionHex: string } | undefined;
        const submit = () => call('POST', `${BITCOIN}/submit`, body);
        const next = async () => {
          await dropPayments();
          const prepared = await call('POST', `${BITCOIN}/prepare`, {
            addresses: [RECEIVE, CHANGE],
            changeAddress: CHANGE,
            destination: DESTINATION,
            amount,
            feeRateSatPerVb: 2,
          });
          expect([prepared.status, prepared.body.inputs?.length]).toEqual([201, inputs]);
          body = { prepareId: prepared.body.prepareId, transactionHex: signedHex(prepared.body) };
        };
        const name = `POST submit of a Bitcoin payment, inputs: ${inputs}`;
        figures[name] = only(await timed(submit, 202, next));
        figures[`${name}, CPU profile of one more`] = await profiled(submit, 202, next);
      }
    }, 600_000);

    it('submits DFX Ultra payments of 1 input and of the most inputs a payment has', async () => {
      await clean();
      const descriptor = ultraDescriptor();
      const receive = ultraAddress(0, 0);
      const [{ id }] = await owner.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
         VALUES ($1, $2, $3, $4, now()) RETURNING "id"`,
        [REGTEST, accountId, descriptor, ultraAccountKey(descriptor)],
      );
      for (const chain of [0, 1] as const) {
        await owner.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
             "derivation_index", "status", "synced_at", "synced_tip_height")
           VALUES ($1, $2, $3, $4, $5, 0, 'synced', now(), 200)`,
          [REGTEST, ultraAddress(chain, 0).address, accountId, id, chain],
        );
      }
      await coinsOf(receive.address, receive.script);
      const [a, b] = cosigners();
      for (const [inputs, amount] of [
        [1, { amount: '40000' }],
        [MAX_INPUTS, { sendAll: true }],
      ] as const) {
        // Each run a new payment, prepared and signed by two keys before (not timed); the one before is taken out.
        let body: { preparedId: string; psbt: string } | undefined;
        const submit = () => call('POST', `${ULTRA}/submit`, body);
        const next = async () => {
          await dropPayments();
          const prepared = await call('POST', `${ULTRA}/prepare`, {
            id,
            destination: DESTINATION,
            feeRate: 2,
            ...amount,
          });
          expect([prepared.status, prepared.body.inputs?.length]).toEqual([201, inputs]);
          body = { preparedId: prepared.body.preparedId, psbt: cosign(cosign(prepared.body.psbt, a), b) };
        };
        const name = `POST ultra submit, inputs: ${inputs}`;
        figures[name] = only(await timed(submit, 202, next));
        figures[`${name}, CPU profile of one more`] = await profiled(submit, 202, next);
      }
    }, 600_000);

    describe('a prepared payment without a time limit', () => {
      /** What the account submitted, and what it ended within the 24 hours an ended one is kept. */
      const SUBMITTED = 20_000;
      const ENDED = 14_400;
      /** The payments of the other accounts that wait for a block, each with a coin of its own. */
      const IN_FLIGHT = 3_000;
      /**
       * The most prepared payments one batch of the sweep reads: for each of its payments itself, the live ones of the
       * account, a submitted one of its transaction three times (of its kin, any, one without an outbox row), and the write.
       */
      const SWEEP_ROWS = PREPARE_SWEEP_BATCH * (MAX_LIVE_PREPARES + 5);

      /**
       * Stores `count` prepared payments (row `i` from 1) of the account `account`, each spending a coin at `address`:
       * ended where `ended` holds, submitted where `submitted` holds, live otherwise (SQL expressions over `i`).
       */
      const storePrepares = (count: number, account: string, address: string, submitted: string, ended: string) =>
        owner.query(
          `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
             "amount", "fee", "fee_rate", "expires_at", "end_reason", "submitted_at", "created_at")
           SELECT ${account}, $1, md5('q' || i) || md5('r' || i), repeat('cHNidP8B', 40),
             jsonb_build_array(jsonb_build_object('txid', md5('x' || i) || md5('y' || i), 'vout', 0, 'value', 10000,
               'address', ${address})),
             '[{"address": "bcrt1qdestination", "value": 9800, "kind": "destination"}]'::jsonb, 9800, 200, 1,
             CASE WHEN ${ended} THEN now() - make_interval(mins => i % 1200) ELSE $3::timestamptz END,
             CASE WHEN ${ended} THEN 'superseded' END,
             CASE WHEN ${submitted} THEN now() - make_interval(mins => i) END, now() - make_interval(mins => i)
           FROM generate_series(1, $2::int) i`,
          [REGTEST, count, PREPARE_EXPIRES_AT],
        );

      /** Leaves the account exactly `count` live prepared payments, none from an address of its prepares below. */
      const live = async (count: number) => {
        await owner.query(
          `DELETE FROM "bitcoin_prepared_payment"
           WHERE "wallet_account_id" = $1 AND "submitted_at" IS NULL AND "expires_at" > now()`,
          [accountId],
        );
        await storePrepares(count, `'${accountId}'::uuid`, `'bcrt1qotherwallet'`, 'false', 'false');
      };

      const countLive = async (): Promise<number> => {
        const [{ count }] = await owner.query(
          `SELECT count(*)::int AS "count" FROM "bitcoin_prepared_payment"
           WHERE "wallet_account_id" = $1 AND "submitted_at" IS NULL AND "expires_at" > now()`,
          [accountId],
        );
        return count;
      };

      const prepare = (amount: string) =>
        call('POST', `${BITCOIN}/prepare`, {
          addresses: [RECEIVE, CHANGE],
          changeAddress: CHANGE,
          destination: DESTINATION,
          amount,
          feeRateSatPerVb: 2,
        });

      beforeAll(async () => {
        await clean();
        await coinsOf(RECEIVE, scriptOf(RECEIVE));
        // 300 of each of the 1,000 accounts: 3 live, 6 ended, the others submitted.
        await storePrepares(
          ROWS,
          `('00000000-0000-4000-8000-' || lpad(to_hex(1 + i % 1000), 12, '0'))::uuid`,
          `'bcrt1qvolume' || (1 + i % 1000)`,
          `(i / 1000) % 100 < 97`,
          `(i / 1000) % 100 IN (97, 98)`,
        );
        await storePrepares(
          SUBMITTED + ENDED,
          `'${accountId}'::uuid`,
          `'${RECEIVE}'`,
          `i <= ${SUBMITTED}`,
          `i > ${SUBMITTED}`,
        );
        await owner.query(
          `INSERT INTO "btc_outgoing_transaction" ("blockchain", "txid", "wallet_account_id", "raw_hex", "inputs",
             "amount", "fee", "destination", "status", "broadcast_at")
           SELECT $1, md5('f' || i) || md5('g' || i),
             ('00000000-0000-4000-8000-' || lpad(to_hex(1 + i % 200), 12, '0'))::uuid, '00',
             jsonb_build_array(jsonb_build_object('txid', md5('h' || i) || md5('j' || i), 'vout', 0, 'value', 10000,
               'address', 'bcrt1qvolume' || (1 + i % 200))),
             1000, 200, 'bcrt1qdestination', 'broadcast', now()
           FROM generate_series(1, $2::int) i`,
          [REGTEST, IN_FLIGHT],
        );
        for (const table of ['bitcoin_prepared_payment', 'btc_outgoing_transaction', 'btc_utxo']) {
          await owner.query(`VACUUM (ANALYZE) "${table}"`);
        }
        await owner.query('CHECKPOINT');
      }, 600_000);

      it('reads what each new statement needs on an index, however much the account and the others stored', async () => {
        await live(MAX_LIVE_PREPARES - 1);
        const all = await prepare('max');
        expect([all.status, all.body.inputs?.length]).toEqual([201, MAX_INPUTS]);
        expect(await countLive()).toBe(MAX_LIVE_PREPARES);
        const [stored] = await owner.query(`SELECT "txid", "inputs" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [
          all.body.prepareId,
        ]);
        const payment = { walletAccountId: accountId, ...stored, replacesTxid: null };
        const onApi = (runner: Runner) => new SpendTransaction(runner as never, REGTEST);

        const coins = (runner: Runner) => onApi(runner).inputsState(payment);
        expect(await coins(api)).toBe('unspent');
        const inputsState = {
          run: await measure({ read: 'inputsState', args: { payment } }),
          plan: await plan(coins),
        };
        figures[`inputsState, ${MAX_INPUTS} inputs`] = inputsState;

        const out = (runner: Runner) => onApi(runner).outState(stored.txid);
        expect(await out(api)).toBeNull();
        const outState = {
          run: await measure({ read: 'outState', args: { txid: stored.txid } }),
          plan: await plan(out),
        };
        figures['outState'] = outState;

        // Every coin of the account is reserved by the payment above.
        const args = { account: accountId, addresses: [RECEIVE, CHANGE], limit: 1_000 };
        const spendable = (runner: Runner) =>
          onApi(runner).spendableOutputs(args.account, args.addresses, true, args.limit);
        expect(await spendable(api)).toEqual([]);
        const spendableOutputs = {
          run: await measure({ read: 'spendableOutputs', args }),
          plan: await plan(spendable),
        };
        figures['spendableOutputs, the reservations by account'] = spendableOutputs;

        // The plan is of a run that ends one; the timed runs come after the warm-up, which ended one: they read 19 live
        // ones and end none (a prepare at the cap, below, ends one each time).
        // First it locks the live ones, in the order of their ids.
        const endOldestPlans = await writePlans((runner) => onApi(runner).endOldestPrepares(accountId));
        expect(endOldestPlans).toHaveLength(2);
        const [lockPlan, endOldestPlan] = endOldestPlans;
        expect(await countLive()).toBe(MAX_LIVE_PREPARES - 1);
        await live(MAX_LIVE_PREPARES);
        const endOldestPrepares = {
          run: await measure({ read: 'endOldestPrepares', args: { account: accountId } }),
          plan: endOldestPlan,
        };
        expect(await countLive()).toBe(MAX_LIVE_PREPARES - 1);
        const lockLivePrepares = { plan: lockPlan };
        figures['endOldestPrepares at the cap'] = { ...endOldestPrepares, lockPlan };

        // One batch of the background sweep, of 1,000 payments that ended more than a day ago.
        const past = 1_000;
        await owner.query(
          `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - interval '2 days'
           WHERE "id" IN (SELECT "id" FROM "bitcoin_prepared_payment"
                          WHERE "wallet_account_id" = $1 AND "submitted_at" IS NULL AND "expires_at" <= now() LIMIT $2)`,
          [accountId, past],
        );
        const sweepEnded = { plan: await writePlan((runner) => onApi(runner).sweepEnded()) };
        figures[`sweepEnded, ${past} payments past their day`] = sweepEnded;

        // The rows read are bounded by the inputs, the account's live payments and what waits for a block, never by what
        // was stored before.
        const inFlight = IN_FLIGHT + 50;
        const read = ({ plan: each }: { plan: Awaited<ReturnType<typeof plan>> }, table: string) =>
          each.rowsRead[table] ?? 0;
        expect(read(inputsState, 'btc_utxo')).toBeLessThanOrEqual(MAX_INPUTS);
        expect(read(inputsState, 'btc_outgoing_transaction')).toBeLessThanOrEqual(inFlight);
        expect(read(outState, 'btc_transaction')).toBeLessThanOrEqual(1);
        expect(read(outState, 'btc_outgoing_transaction')).toBeLessThanOrEqual(1);
        expect(read(spendableOutputs, 'bitcoin_prepared_payment')).toBeLessThanOrEqual(MAX_LIVE_PREPARES);
        expect(read(spendableOutputs, 'btc_outgoing_transaction')).toBeLessThanOrEqual(inFlight);
        // The live ones, and the one it ends twice again by its id: to lock it in order, and to write it.
        expect(read(endOldestPrepares, 'bitcoin_prepared_payment')).toBeLessThanOrEqual(MAX_LIVE_PREPARES + 2);
        expect(read(lockLivePrepares, 'bitcoin_prepared_payment')).toBeLessThanOrEqual(MAX_LIVE_PREPARES);
        for (const table of ['btc_transaction', 'btc_outgoing_transaction']) {
          expect(read(sweepEnded, table)).toBeLessThanOrEqual(2 * PREPARE_SWEEP_BATCH);
        }
        expect(read(sweepEnded, 'bitcoin_prepared_payment')).toBeLessThanOrEqual(SWEEP_ROWS);
        expect(read(outState, 'bitcoin_prepared_payment')).toBeLessThanOrEqual(1);
        for (const each of [outState, sweepEnded]) {
          expect(each.plan.indexes).toContain('IDX_bitcoin_prepared_payment_txid');
        }
        for (const each of [spendableOutputs, endOldestPrepares, lockLivePrepares]) {
          expect(each.plan.indexes).toContain('IDX_bitcoin_prepared_payment_unsubmitted_account');
        }
      }, 600_000);

      it('does bounded work however many ended prepares one transaction of the account has', async () => {
        const SAME = 5_000;
        await live(0);
        const all = await prepare('max');
        expect(all.status).toBe(201);
        const [{ txid }] = await owner.query(`SELECT "txid" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [
          all.body.prepareId,
        ]);
        // Ended two days ago, each with an id without kin, as the image before stored them: the sweep has to keep every
        // one of them while the live one can still pay the transaction.
        await owner.query(
          `INSERT INTO "bitcoin_prepared_payment"
           SELECT (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid(),
             'expires_at', now() - interval '2 days', 'end_reason', 'superseded'))).*
           FROM "bitcoin_prepared_payment" p, generate_series(1, $2::int) WHERE p."id" = $1`,
          [all.body.prepareId, SAME],
        );
        await owner.query(`VACUUM (ANALYZE) "bitcoin_prepared_payment"`);
        const onApi = (runner: Runner) => new SpendTransaction(runner as never, REGTEST);
        const rows = (each: Awaited<ReturnType<typeof explain>>) => each.rowsRead.bitcoin_prepared_payment ?? 0;

        // A batch reads its own rows, never the others of the transaction for each of them.
        const batch = await writePlan((runner) => onApi(runner).sweepEnded());
        expect(rows(batch)).toBeLessThanOrEqual(SWEEP_ROWS);
        expect(batch.rowsRead.btc_transaction ?? 0).toBeLessThanOrEqual(2 * PREPARE_SWEEP_BATCH);
        expect(batch.rowsRead.btc_outgoing_transaction ?? 0).toBeLessThanOrEqual(2 * PREPARE_SWEEP_BATCH);
        for (const index of ['unsubmitted_expires', 'unsubmitted_account', 'txid']) {
          expect(batch.indexes).toContain(`IDX_bitcoin_prepared_payment_${index}`);
        }
        // All of them were kept, and the next sweep reads none of them again.
        await store.sweepEnded();
        const count = async () =>
          (
            await owner.query(
              `SELECT count(*)::int AS "count" FROM "bitcoin_prepared_payment"
               WHERE "wallet_account_id" = $1 AND "txid" = $2`,
              [accountId, txid],
            )
          )[0].count;
        expect(await count()).toBe(SAME + 1);
        await owner.query(`VACUUM (ANALYZE) "bitcoin_prepared_payment"`);
        const next = await writePlan((runner) => onApi(runner).sweepEnded());
        expect(rows(next)).toBe(0);

        // What a prepare does for the ids: the insert finds the kin, the delete reads its own kin alone.
        const statements: { sql: string; parameters?: unknown[] }[] = [];
        const [stored] = await owner.query(
          `SELECT "id", "txid", "psbt", "inputs", "outputs", "amount"::int, "fee"::int, "fee_rate" AS "feeRate"
           FROM "bitcoin_prepared_payment" WHERE "id" = $1`,
          [all.body.prepareId],
        );
        await onApi({
          query: async (sql, parameters) => (statements.push({ sql, parameters }), [{ id: stored.id }]),
        }).insertPrepared({ ...stored, walletAccountId: accountId, blockchain: REGTEST });
        // First whether a proof bound an input to another account, which reads no prepared payment.
        expect(statements).toHaveLength(3);
        const [foreign, inserted, deleted] = [
          await explain(statements[0].sql, statements[0].parameters),
          await explain(statements[1].sql, statements[1].parameters),
          await explain(statements[2].sql, statements[2].parameters),
        ];
        expect(rows(foreign)).toBe(0);
        expect(rows(inserted)).toBeLessThanOrEqual(1);
        expect(rows(deleted)).toBeLessThanOrEqual(MAX_ENDED_PREPARES_PER_TRANSACTION + 2);
        // An id whose row was deleted is answered from one row of its kin.
        const reads: { sql: string; parameters?: unknown[] }[] = [];
        const forgotten = `${stored.id.slice(0, 24)}${'0'.repeat(12)}`;
        const answer = await onApi({
          query: (sql, parameters) => (reads.push({ sql, parameters }), api.query(sql, parameters)),
        }).readPrepared(forgotten, accountId);
        expect(answer).toMatchObject({ id: forgotten, txid, live: false, forgotten: true });
        expect(reads).toHaveLength(2);
        const found = await explain(reads[1].sql, reads[1].parameters);
        expect(rows(found)).toBeLessThanOrEqual(1);
        expect(found.indexes).toContain('PK_bitcoin_prepared_payment');

        figures[`${SAME} ended prepares of one transaction`] = {
          batch,
          next,
          inserted,
          deleted,
          found,
          prepare: only(await timed(() => prepare('max'), 201)),
        };
        await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1 AND "txid" = $2`, [
          accountId,
          txid,
        ]);
      }, 600_000);

      it('answers the check of a payment of 1 input and of the most inputs, sendable and with a spent coin', async () => {
        for (const [inputs, amount] of [
          [1, '40000'],
          [MAX_INPUTS, 'max'],
        ] as const) {
          await live(0);
          const prepared = await prepare(amount);
          expect([prepared.status, prepared.body.inputs?.length]).toEqual([201, inputs]);
          const check = () => call('POST', `${BITCOIN}/prepare/${prepared.body.prepareId}/check`);
          figures[`POST prepare/:prepareId/check, inputs: ${inputs}`] = only(await timed(check, 204));
          // A refusal is repeated under the spend lock, reads whether the payment itself is out, and ends it: so each run
          // finds it live again.
          const again = () =>
            owner.query(
              `UPDATE "bitcoin_prepared_payment" SET "expires_at" = $1, "end_reason" = NULL WHERE "id" = $2`,
              [prepared.body.expiresAt, prepared.body.prepareId],
            );
          const coin = prepared.body.inputs[0];
          const spentBy = (txid: string | null) =>
            owner.query(`UPDATE "btc_utxo" SET "spent_by_txid" = $1 WHERE "txid" = $2 AND "vout" = $3`, [
              txid,
              coin.txid,
              coin.vout,
            ]);
          await spentBy('ee'.repeat(32));
          const refused = await timed(check, 410, again);
          expect(refused.answer.body).toMatchObject({ code: 'PrepareExpired', reason: 'inputsSpent' });
          figures[`POST prepare/:prepareId/check, a coin spent, inputs: ${inputs}`] = only(refused);
          await spentBy(null);
        }
      }, 600_000);

      it('prepares at the cap of live payments and ends the oldest one each time', async () => {
        const fill = () => live(MAX_LIVE_PREPARES);
        const prepared = await timed(() => prepare('40000'), 201, fill);
        expect(await countLive()).toBe(MAX_LIVE_PREPARES);
        figures['POST prepare at the cap of live payments'] = only(prepared);
      }, 600_000);

      it('removes a device account of 1,000 addresses with the most live payments, which all end with it', async () => {
        const WALLET = '00000000-0000-4000-8000-0000000000d2';
        const KEY = '00000000-0000-4000-8000-0000000000d3';
        const HELD = 1_000;
        const addresses = `(SELECT 'bcrt1qdevice' || i AS address, i FROM generate_series(1, ${HELD}) i) a`;
        await owner.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "synced_at", "key_id")
           SELECT $1, address, $2, 'synced', now(), $3 FROM ${addresses}`,
          [REGTEST, accountId, KEY],
        );
        await owner.query(`INSERT INTO "account_key_address" SELECT $1, address, $2 FROM ${addresses}`, [REGTEST, KEY]);
        // Every other one prepared for the wallet, the others by address before the proof.
        const bound = async () => {
          await owner.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [WALLET]);
          await owner.query(
            `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
             VALUES ($1, $2, 'xpub', $3, 'x', 'x')`,
            [WALLET, accountId, REGTEST],
          );
          await owner.query(
            `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address",
               "script_type", "chain", "derivation_index")
             SELECT $1, $2, $3, address, 'wpkh', i % 2, i / 2 FROM ${addresses}`,
            [WALLET, accountId, REGTEST],
          );
          await owner.query(
            `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "key_id")
             VALUES ($1, $2, $3, $4)`,
            [WALLET, accountId, REGTEST, KEY],
          );
          await live(0);
          await storePrepares(MAX_LIVE_PREPARES, `'${accountId}'::uuid`, `'bcrt1qdevice' || i * 50`, 'false', 'false');
          await owner.query(
            `UPDATE "bitcoin_prepared_payment" SET "encrypted_secret_id" = $1
             WHERE "wallet_account_id" = $2 AND "submitted_at" IS NULL AND "expires_at" > now()
               AND "inputs"->0->>'address' LIKE 'bcrt1qdevice%50'`,
            [WALLET, accountId],
          );
          expect(await countLive()).toBe(MAX_LIVE_PREPARES);
        };
        const removed = await timed(() => call('POST', `/v1/wallet/wallets/${WALLET}/delete`), 204, bound);
        expect(await countLive()).toBe(0);
        figures['POST wallets/:id/delete, a device account with 20 live payments'] = only(removed);
      }, 600_000);

      // Last of this block: it adds 300,000 watched addresses, each with a request.
      it('answers the check of a payment whose addresses are not synced, and asks for them again', async () => {
        // 300 of each of the 1,000 accounts, 500 of them waiting for their first sync, and 700 of the account, one of
        // them waiting, so every request below counts what waits.
        const WAITING = 500;
        const OWN = 700;
        const names = `SELECT i, 'bcrt1qrequested' || i AS address,
            CASE WHEN i <= ${OWN} THEN $2::uuid
              ELSE ('00000000-0000-4000-8000-' || lpad(to_hex(1 + i % 1000), 12, '0'))::uuid END AS account,
            i = 1 OR i BETWEEN ${OWN + 1} AND ${OWN + WAITING} AS waits
          FROM generate_series(1, $3::int) i`;
        await owner.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "status", "synced_at",
             "first_requested_at", "last_requested_at")
           SELECT $1, address, account, CASE WHEN waits THEN 'pending' ELSE 'synced' END,
             CASE WHEN NOT waits THEN now() END, now() - interval '1 hour', now()
           FROM (${names}) n`,
          [REGTEST, accountId, ROWS],
        );
        await owner.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
             "last_requested_at")
           SELECT $1, account, address, now() - make_interval(hours => CASE WHEN waits THEN 1 ELSE 48 END), now()
           FROM (${names}) n`,
          [REGTEST, accountId, ROWS],
        );
        for (const table of ['btc_watched_address', 'btc_address_request']) {
          await owner.query(`VACUUM (ANALYZE) "${table}"`);
        }
        await owner.query('CHECKPOINT');
        for (const [inputs, amount] of [
          [1, '40000'],
          [MAX_INPUTS, 'max'],
        ] as const) {
          await live(0);
          const prepared = await prepare(amount);
          expect([prepared.status, prepared.body.inputs?.length]).toEqual([201, inputs]);
          // Each coin at an address of its own whose watch expired: the most a request asks for.
          await owner.query(
            `UPDATE "bitcoin_prepared_payment" SET "inputs" = (
               SELECT jsonb_agg(coin || jsonb_build_object('address', 'bcrt1qexpired' || n) ORDER BY n)
               FROM jsonb_array_elements("inputs") WITH ORDINALITY AS e(coin, n))
             WHERE "id" = $1`,
            [prepared.body.prepareId],
          );
          const expired = async () => {
            for (const table of ['btc_watched_address', 'btc_address_request']) {
              await owner.query(`DELETE FROM "${table}" WHERE "address" LIKE 'bcrt1qexpired%'`);
            }
          };
          const asked = async (): Promise<number> => {
            const [{ count }] = await owner.query(
              `SELECT count(*)::int AS "count" FROM "btc_address_request" r
               JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
               WHERE r."wallet_account_id" = $1 AND r."address" LIKE 'bcrt1qexpired%' AND w."status" = 'pending'`,
              [accountId],
            );
            return count;
          };
          const check = () => call('POST', `${BITCOIN}/prepare/${prepared.body.prepareId}/check`);
          const name = `POST prepare/:prepareId/check, addresses not synced: ${inputs}`;
          const pending = await timed(check, 409, expired);
          expect(pending.answer.body.code).toBe('AccountSyncPending');
          expect(await asked()).toBe(inputs);
          figures[name] = only(pending);

          // Another request of the account holds the lock: the same answer after the short wait, and nothing is asked.
          await expired();
          const holder = owner.createQueryRunner();
          await holder.startTransaction();
          try {
            await holder.query(LOCK_ACCOUNT_REQUESTS, [REGTEST, accountId]);
            const busy = await timed(check, 409);
            expect(busy.answer.body.code).toBe('AccountSyncPending');
            figures[`${name}, the lock of the requests taken`] = only(busy);
          } finally {
            await holder.rollbackTransaction();
            await holder.release();
          }
          expect(await asked()).toBe(0);
        }
      }, 600_000);
    });
  });

  // Last, after every timed read and request (see the reads): the previous implementation of this branch's
  // `speedUpParents`, one walk per row with develop's single-row `mempoolAncestors` (not develop's account read: develop
  // has no `speedUpParents`), for the comparison docs/response-time-rule.md, section 4, asks for, on the rows of each case,
  // stored again as the case stored them (every case first removes the unconfirmed transactions of the one before).
  it("times this branch's previous one-walk-per-row read on the rows of each case, for the comparison", async () => {
    expect(beforeOf.size).toBe(6);
    for (const [name, { rows, depth, tips: caseTips }] of beforeOf) {
      const tips = await chains(rows, depth);
      expect(tips).toEqual(caseTips);
      const before = await measure({ read: 'oneWalkPerRow', args: { tips, limit: MAX_ANCESTOR_COUNT } });
      figures[name] = { before, ...(figures[name] as object) };
    }
  }, 600_000);
});
