import { ChildProcess, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import {
  BitcoinSendStore,
  MAX_WALK_HEX_CHARS,
  MAX_WALK_LOOKUPS,
  MAX_WALK_UNCONFIRMED,
  SpendTransaction,
} from '../../src/bitcoin/bitcoin-send.store';
import { multisigKeyId, parseMultisigDescriptor } from '../../src/bitcoin/chain/multisig-descriptor';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../../src/bitcoin/bitcoin-limits';
import { MAX_INPUTS, MAX_MULTISIG_INPUTS } from '../../src/bitcoin/coin-selection';
import { MAX_ANCESTOR_COUNT, MempoolAncestor } from '../../src/bitcoin/package-fee';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { fillKeySetAddresses } from '../../src/sync/bitcoin/key-sets';
import { extendWalletGaps } from '../../src/sync/bitcoin/wallet-gaps';
import { SyncDatabase } from '../../src/sync/database';
import { TestAuthenticator } from '../architecture/test-authenticator';
import { CHANGE, DESTINATION, RECEIVE, signedHex } from '../bitcoin-service.fixtures';
import { proofOf } from '../key-set.fixtures';
import { syncWrites } from '../wallets/device.fixtures';
import { testAccount } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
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
// outbox. So are the other routes of a key set (README.md, "DFX Ultra"), with 1,000 addresses. A CPU profile of one more of each request says where its time goes.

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
 * The `synced_at` of the seeded chain tip and fee estimates: a day ahead, longer than any run of this test, so the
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

  /** The plan of a statement: its execution time, the indexes it scans and whether it read the heap for them. */
  async function explain(
    sql: string,
    parameters?: unknown[],
  ): Promise<{ executionMs: number; indexes: string[]; nodes: string[] }> {
    const [
      {
        'QUERY PLAN': [explained],
      },
    ] = await api.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, parameters);
    const indexes = new Set<string>();
    const nodes = new Set<string>();
    const walk = (node: Record<string, unknown>) => {
      if (typeof node['Index Name'] === 'string') {
        indexes.add(node['Index Name']);
        nodes.add(String(node['Node Type']));
      }
      ((node.Plans as Record<string, unknown>[] | undefined) ?? []).forEach(walk);
    };
    walk(explained.Plan);
    return { executionMs: explained['Execution Time'], indexes: [...indexes].sort(), nodes: [...nodes].sort() };
  }

  /** The plan of the one statement `read` sends. */
  async function plan(read: (runner: Runner) => Promise<unknown>) {
    const sent: { sql: string; parameters?: unknown[] }[] = [];
    await read({ query: (sql, parameters) => (sent.push({ sql, parameters }), api.query(sql, parameters)) });
    expect(sent).toHaveLength(1);
    return explain(sent[0].sql, sent[0].parameters);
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
      const dropPrepared = () =>
        owner.query(
          `DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1 AND "submitted_at" IS NULL`,
          [accountId],
        );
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

    /** Stores one confirmed output of 1,000,000 sat per input, each of a previous transaction of its own. */
    async function coinsOf(address: string, script: Uint8Array, inputs: number): Promise<void> {
      const coins = Array.from({ length: inputs }, (_, index) => previousTransactionTo(script, 1_000_000, index + 1));
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
           "synced_at", "unconfirmed_parents")
         SELECT $1, t.txid, t.raw, 150, 200, 110, 'confirmed', now(), false FROM unnest($2::text[], $3::text[]) AS t(txid, raw)`,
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
      await coinsOf(RECEIVE, scriptOf(RECEIVE), MAX_INPUTS);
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

    /**
     * The key set of the account, bound and scanned, with `gap` addresses per chain and `coins` outputs on its first
     * receive address, all as the sync service writes them; the one of an earlier test goes first. Answers its id.
     */
    async function keySet(gap: number, coins: number): Promise<string> {
      await clean();
      const descriptor = ultraDescriptor();
      // By its keys: a removed key set belongs to no account.
      await owner.query(
        `DELETE FROM "btc_watched_address" WHERE "descriptor_id" IN
           (SELECT "id" FROM "btc_wallet_descriptor" WHERE "account_key" = $1)`,
        [ultraAccountKey(descriptor)],
      );
      await owner.query(`DELETE FROM "btc_wallet_descriptor" WHERE "account_key" = $1`, [ultraAccountKey(descriptor)]);
      const receive = ultraAddress(0, 0);
      await owner.query(`DELETE FROM "btc_utxo" WHERE "address" = $1`, [receive.address]);
      await owner.query(`DELETE FROM "btc_transaction" WHERE "txid" = ANY($1::text[])`, [
        Array.from({ length: 255 }, (_, index) => previousTransactionTo(receive.script, 1_000_000, index + 1).txid),
      ]);
      const [{ id }] = await owner.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at",
           "first_scanned_at")
         VALUES ($1, $2, $3, $4, now(), now()) RETURNING "id"`,
        [REGTEST, accountId, descriptor, ultraAccountKey(descriptor)],
      );
      const network = bitcoinNetwork(REGTEST);
      await owner.query(
        `INSERT INTO "account_wallet_binding" ("descriptor_id", "wallet_account_id", "blockchain", "key_id")
         VALUES ($1, $2, $3, $4)`,
        [id, accountId, REGTEST, multisigKeyId(parseMultisigDescriptor(descriptor, network))],
      );
      for (const chain of [0, 1] as const) {
        await owner.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
             "status", "synced_at", "synced_tip_height")
           SELECT $1, a."address", $3, $4, a."index" - 1, 'synced', now(), 200
           FROM unnest($2::text[]) WITH ORDINALITY AS a("address", "index")`,
          [REGTEST, Array.from({ length: gap }, (_, index) => ultraAddress(chain, index).address), id, chain],
        );
      }
      await coinsOf(receive.address, receive.script, coins);
      // The keys of the addresses and the id of the key set on their coins, as the sync service writes them.
      const sync = SyncDatabase.connect(testDatabaseUrl(), new MemoryLogger());
      try {
        await fillKeySetAddresses(sync, network);
      } finally {
        await sync.close();
      }
      return id;
    }

    it('submits DFX Ultra payments of 1 input and of the most inputs a payment has', async () => {
      const id = await keySet(1, MAX_MULTISIG_INPUTS);
      const [a, b] = cosigners();
      for (const [inputs, amount] of [
        [1, { amount: '40000' }],
        [MAX_MULTISIG_INPUTS, { sendAll: true }],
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

    // The routes beside the submit, with a payment of the most inputs a payment has.
    it('answers the other routes of a key set of 1,000 addresses and 250 outputs', async () => {
      const id = await keySet(500, 250);
      const keys = cosigners();
      const descriptor = ultraDescriptor();
      const dropChallenges = () =>
        owner.query(`DELETE FROM "key_proof_challenge" WHERE "wallet_account_id" = $1`, [accountId]);
      const prepare = () =>
        call('POST', `${ULTRA}/prepare`, { id, destination: DESTINATION, feeRate: 2, amount: '99500000' });
      const proven = async (count: number) => {
        await dropChallenges();
        const challenge = await call('POST', `${ULTRA}/descriptor/challenge`, { descriptor });
        expect(challenge.status).toBe(200);
        const { challengeId, message } = challenge.body;
        return { descriptor, challengeId, proofs: keys.slice(0, count).map((key) => proofOf(key, message)) };
      };
      let body: unknown;
      const register = () => call('POST', `${ULTRA}/descriptor`, body);

      const prepared = await timed(prepare, 201, dropPayments);
      expect(prepared.answer.body.inputs).toHaveLength(MAX_MULTISIG_INPUTS);
      const account = await timed(() => call('POST', `${ULTRA}/account`, { id }), 200);
      const combined = await timed(
        () => call('POST', `${ULTRA}/combine`, body),
        200,
        async () => {
          await dropPayments();
          const { preparedId, psbt } = (await prepare()).body;
          body = { preparedId, psbts: [cosign(psbt, keys[0]), cosign(psbt, keys[1])] };
        },
      );
      await dropPayments();
      const challenged = await timed(
        () => call('POST', `${ULTRA}/descriptor/challenge`, { descriptor }),
        200,
        dropChallenges,
      );
      const bound = await timed(register, 201, async () => {
        body = await proven(3);
      });
      // Another account holds the key set and has prepared a payment of it, which the move ends.
      const moved = await timed(register, 201, async () => {
        await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
        await dropPayments();
        expect((await prepare()).status).toBe(201);
        for (const table of ['bitcoin_prepared_payment', 'account_wallet_binding', 'btc_wallet_descriptor']) {
          await owner.query(`UPDATE "${table}" SET "wallet_account_id" = $1 WHERE "wallet_account_id" = $2`, [
            ACCOUNT,
            accountId,
          ]);
        }
        body = await proven(2);
      });
      await owner.query(`DELETE FROM "bitcoin_prepared_payment" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
      // Removed without the job of the sync service, so every registration takes the row with all its addresses over.
      const removed = await timed(
        () => call('POST', `${ULTRA}/descriptor/delete`, { id }),
        204,
        async () => {
          body = await proven(1);
          expect((await register()).status).toBe(201);
        },
      );
      for (const [name, figure] of [
        ['POST ultra prepare, inputs: 100', prepared],
        ['POST ultra account', account],
        ['POST ultra combine, inputs: 100', combined],
        ['POST ultra descriptor/challenge', challenged],
        ['POST ultra descriptor, three proofs', bound],
        ['POST ultra descriptor, a move with two proofs', moved],
        ['POST ultra descriptor/delete', removed],
      ] as const) {
        figures[name] = only(figure);
      }
    }, 600_000);

    // Anyone can send to the addresses of a key set, so nothing bounds its outputs and transactions.
    it('answers the account and a payment of a key set of 1,000 addresses and 60,000 outputs', async () => {
      const id = await keySet(500, 250);
      const txid = `md5('k' || i) || md5('l' || i)`;
      const count = 60_000;
      await owner.query(
        `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "fee", "vsize", "status",
           "synced_at", "unconfirmed_parents")
         SELECT $1, ${txid}, repeat('00', 120), 100 + i / 600, 200, 150, 'confirmed', now(), false
         FROM generate_series(0, $2::int - 1) i`,
        [REGTEST, count],
      );
      // Each transaction pays one address; the mempool spends one output in a hundred.
      const paid = `FROM generate_series(0, $2::int - 1) i JOIN "btc_watched_address" w
        ON w."descriptor_id" = $3 AND w."chain" = i % 2 AND w."derivation_index" = i / 2 % 500`;
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height",
           "spent_by_txid", "synced_at", "key_id")
         SELECT $1, ${txid}, 0, w."address", 1000 + i, '0020', 100 + i / 600,
           CASE WHEN i % 100 = 0 THEN md5('m' || i) || md5('n' || i) END, now(), w."key_id" ${paid}`,
        [REGTEST, count, id],
      );
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
           "block_time", "key_id")
         SELECT $1, w."address", ${txid}, 1000 + i, 0, 100 + i / 600, now(), w."key_id" ${paid}`,
        [REGTEST, count, id],
      );
      const account = () => call('POST', `${ULTRA}/account`, { id, historyLimit: 100 });
      const prepare = () =>
        call('POST', `${ULTRA}/prepare`, { id, destination: DESTINATION, feeRate: 2, amount: '99500000' });
      for (const state of ['right after the rows were written', 'analyzed']) {
        if (state === 'analyzed') {
          for (const table of ['btc_transaction', 'btc_utxo', 'btc_address_transaction']) {
            await owner.query(`VACUUM (ANALYZE) "${table}"`);
          }
        }
        const answered = await timed(account, 200);
        const [wallet] = answered.answer.body.wallets;
        expect([wallet.addresses.length, wallet.utxos.length, wallet.utxosComplete, wallet.history.length]).toEqual([
          1000,
          1000,
          false,
          100,
        ]);
        figures[`POST ultra account, 60,000 outputs, ${state}`] = only(answered);
        const prepared = await timed(prepare, 201, dropPayments);
        expect(prepared.answer.body.inputs).toHaveLength(MAX_MULTISIG_INPUTS);
        figures[`POST ultra prepare, 60,000 outputs, ${state}`] = only(prepared);
      }
    }, 600_000);
  });

  // README.md, "Wallets": an `xpub` wallet whose key has as many used addresses as the cap of the account leaves room
  // for, each with a transaction. A request derives a part of them and the job `.gaps` the rest.
  describe('the wallets of an account that knows many addresses', () => {
    const WALLETS = '/v1/wallet/wallets';
    const key = testAccount(Buffer.alloc(32, 0x62));
    const used = MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 40;
    /** Addresses per wallet that holds some of them: the new wallet is the 20th watch-only one, the most an account has. */
    const HELD = Math.ceil(used / 19);
    const known = Array.from({ length: used }, (_, index) => key.address(0, index));
    let sync: SyncDatabase;

    beforeAll(() => {
      sync = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    });

    afterAll(() => sync?.close());

    const forget = async () => {
      await owner.query(`DELETE FROM "account_wallet" WHERE "wallet_account_id" = $1`, [accountId]);
      await owner.query(
        `DELETE FROM "btc_address_request" WHERE "wallet_account_id" = $1 AND "address" <> ALL($2::text[])`,
        [accountId, [RECEIVE, CHANGE]],
      );
    };

    /** The account asks for these addresses, the sync service has synced them. */
    const ask = async (addresses: string[]) => {
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "synced_at", "synced_tip_height")
         SELECT $1, a, 'synced', now(), 200 FROM unnest($2::text[]) a ON CONFLICT DO NOTHING`,
        [REGTEST, addresses],
      );
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
         SELECT $1, $2, a, now() - interval '1 hour' FROM unnest($3::text[]) a`,
        [REGTEST, accountId, addresses],
      );
    };

    const list = () => call('GET', WALLETS);
    const create = () => call('POST', `${WALLETS}/descriptor`, { blockchain: REGTEST, descriptor: key.descriptor });
    const xpubOf = (answer: Answer) =>
      (answer.body.items as { id: string; kind: string; syncState: string }[]).find((item) => item.kind === 'xpub');

    /** The gaps of every wallet, filled by the job, and what it asked for synced. */
    const finish = async () => {
      await extendWalletGaps(sync, REGTEST);
      const rows = await owner.query(
        `SELECT "address" FROM "btc_address_request" WHERE "wallet_account_id" = $1 AND "address" <> ALL($2::text[])`,
        [accountId, [RECEIVE, CHANGE]],
      );
      for (const { address } of rows) {
        await syncWrites(owner, true, address);
      }
      await extendWalletGaps(sync, REGTEST);
    };

    it.each([
      ['held by address wallets', true],
      ['of a wallet that was removed', false],
    ])(
      'adds a wallet of a key with 960 used addresses %s and answers the requests after it',
      async (state, held) => {
        await forget();
        await ask(known);
        await owner.query(
          `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
           "block_time")
         SELECT $1, a, lpad(to_hex(n), 64, 'd'), 1000, 0, 100, now() FROM unnest($2::text[]) WITH ORDINALITY AS l(a, n)
         ON CONFLICT DO NOTHING`,
          [REGTEST, known],
        );
        await owner.query(
          `UPDATE "btc_watched_address" SET "rows_synced_at" = "synced_at", "rows_tx_count" = 1
           WHERE "address" = ANY($1::text[])`,
          [known],
        );
        await extendWalletGaps(sync, REGTEST);
        for (let start = 0; held && start < used; start += HELD) {
          const [{ id }] = await owner.query(
            `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2) RETURNING "id"`,
            [accountId, REGTEST],
          );
          await owner.query(
            `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address",
             "script_type", "sync_state", "used")
           SELECT $1, $2, $3, a, 'wpkh', 'synced', true FROM unnest($4::text[]) a`,
            [id, accountId, REGTEST, known.slice(start, start + HELD)],
          );
        }
        for (const table of ['btc_watched_address', 'btc_address_request', 'account_wallet_address']) {
          await owner.query(`VACUUM (ANALYZE) "${table}"`);
        }
        // As before the key was ever added: no address carries it, and the account did not ask for the unused ones.
        const reset = async () => {
          await owner.query(`DELETE FROM "account_wallet" WHERE "wallet_account_id" = $1 AND "kind" = 'xpub'`, [
            accountId,
          ]);
          await owner.query(
            `DELETE FROM "btc_address_request" WHERE "wallet_account_id" = $1 AND "address" <> ALL($2::text[])`,
            [accountId, [RECEIVE, CHANGE, ...known]],
          );
          await owner.query(`DELETE FROM "account_key_address"`);
          await owner.query(`UPDATE "btc_watched_address" SET "key_id" = NULL WHERE "key_id" IS NOT NULL`);
          await owner.query(`DELETE FROM "account_gap_work"`);
        };
        const added = async () => {
          await reset();
          expect((await create()).status).toBe(201);
        };

        const created = await timed(create, 201, reset);
        expect(created.answer.body).toMatchObject({ syncState: 'syncing', receive: null, receiveMissing: 'scanning' });
        const next = await timed(list, 200, added);
        expect(xpubOf(next.answer)).toMatchObject({ syncState: 'syncing' });
        // The job runs in the process of this test, not in the app's, as the sync service runs beside wallet-api.
        let job: Promise<unknown> = Promise.resolve();
        const jobMs: number[] = [];
        const meanwhile = await timed(list, 200, async () => {
          await job;
          await added();
          const at = performance.now();
          job = extendWalletGaps(sync, REGTEST).then(() => jobMs.push(performance.now() - at));
        });
        await job;
        await finish();
        const complete = await timed(list, 200);
        expect(xpubOf(complete.answer)).toMatchObject({ syncState: 'synced', receive: { index: used } });
        const id = xpubOf(complete.answer)?.id;
        const view = await timed(() => call('POST', `${BITCOIN}/account`, { importId: id, historyLimit: 100 }), 200);
        expect(view.answer.body.complete).toBe(true);
        const again = await timed(create, 200);
        let importId: string | undefined;
        const partial = await timed(
          () => call('POST', `${BITCOIN}/account`, { importId, historyLimit: 100 }),
          200,
          async () => {
            await reset();
            importId = (await create()).body.id;
          },
        );
        expect(partial.answer.body.complete).toBe(false);
        for (const [name, figure] of [
          ['POST wallets/descriptor', created],
          ['GET wallets right after it', next],
          ['GET wallets while the job adds the rest', meanwhile],
          ['GET wallets, complete', complete],
          ['POST wallets/descriptor again, complete', again],
          ['POST account right after it', partial],
          ['POST account, complete', view],
        ] as const) {
          figures[`${name}: 960 used addresses ${state}`] = only(figure);
        }
        figures[`the job: 960 used addresses ${state}`] = {
          slowestMs: Math.max(...jobMs),
          fastestMs: Math.min(...jobMs),
        };
        await forget();
      },
      600_000,
    );

    it('lists 20 wallets the cap of requested addresses stopped', async () => {
      await forget();
      await ask(Array.from({ length: MAX_REQUESTED_ADDRESSES_PER_ACCOUNT }, (_, index) => `bcrt1qfiller${index}`));
      for (let index = 0; index < 20; index++) {
        const { descriptor } = testAccount(Buffer.alloc(32, 0x70 + index));
        await owner.query(
          `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
           VALUES ($1, 'xpub', $2, $3, $4)`,
          [accountId, REGTEST, descriptor, `${index}`.padStart(130, '0')],
        );
      }
      await extendWalletGaps(sync, REGTEST);
      const stopped = await timed(list, 200);
      const items = (stopped.answer.body.items as Record<string, unknown>[]).filter((item) => item.kind === 'xpub');
      expect(items.map((item) => [item.syncState, item.receiveMissing])).toEqual(
        Array.from({ length: 20 }, () => ['error', 'address-cap']),
      );
      figures['GET wallets: 20 wallets the cap stopped'] = only(stopped);
      await forget();
    }, 600_000);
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
