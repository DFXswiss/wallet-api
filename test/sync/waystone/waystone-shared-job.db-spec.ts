import { Client, Pool, PoolConfig, QueryResultRow } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { EVERY_ACCOUNT, LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import { LiveEventsHub } from '../../../src/live-events/live-events.hub';
import { poolConnectionSource } from '../../../src/live-events/live-events.listener';
import { AssetStateStore } from '../../../src/prices/asset-states';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
import { HealthServer } from '../../../src/sync/health-server';
import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { KEEP_BLOCKS } from '../../../src/sync/waystone/waystone-chain';
import { WAYSTONE_INTERVAL_MS, WAYSTONE_RUN_LIMIT_MS } from '../../../src/sync/waystone/waystone-job';
import {
  WAYSTONE_NODE_METHODS,
  WAYSTONE_SHARED_NODE_METHODS,
  NODE_TIMEOUT_MS,
  NodeLateError,
  PostJson,
  RUN_TIME_USED_UP,
  RunOverError,
  WaystoneNodeClient,
  postJson,
} from '../../../src/sync/waystone/waystone-node-client';
import {
  MAX_BLOCKS_PER_RUN,
  NO_SHARED_FAUCET,
  SCAN_ATTEMPTS,
  SCAN_CHUNK,
  SCAN_OUTPUTS,
  SharedJobBounds,
  UTXO_SHARE,
  WAYSTONE_SHARED_JOB,
  waystoneSharedJob,
} from '../../../src/sync/waystone/waystone-shared-job';
import {
  SHARED_SUBMIT_BATCH,
  WAYSTONE_SHARED_LOCK,
  WaystoneSharedStore,
} from '../../../src/sync/waystone/waystone-shared-store';
import { STATEMENT_LIMIT_MS } from '../../../src/sync/waystone/waystone-statements';
import { UTXO_READ_BATCH, UTXO_WRITE_BATCH, storeUtxos } from '../../../src/sync/waystone/waystone-store';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { WaystoneSharedMode1799250000000 } from '../../../src/migrations/1799250000000-WaystoneSharedMode';
import { WaystoneQueueCheck1799260000000 } from '../../../src/migrations/1799260000000-WaystoneQueueCheck';
import { WAYSTONE_UTXO_STATE } from '../../../src/waystone/live/live-config';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { NODE_STATE_MAX_AGE_SECONDS, WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { fromHex, toHex } from '../../../src/waystone/p2mr';
import { pollUntil } from '../../support/poll';
import { featuresWith } from '../../wallet-features.fixtures';
import { networksWith } from '../../wallet-networks.fixtures';
import { TRIPLE_KEY } from '../../waystone/live/live.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { ManualTimers } from '../support/timers';
import { waystoneRows } from '../support/waystone-rows';
import { MOCK_COOKIE, MockRpcError, REGTEST_GENESIS_HASH, WaystoneNodeMock } from '../support/waystone-node-mock';
import { MOCK_TOKEN, WaystoneQueueMock } from '../support/waystone-queue-mock';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const LIVE = liveOutput(fromHex(TRIPLE_KEY));
const SCRIPT = toHex(LIVE.scriptPubKey);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

const payment = (n: number) => `00000000-0000-4000-8000-00000000a${String(n).padStart(3, '0')}`;
const hexOf = (n: number) => `02${String(n).padStart(4, '0')}`;
const txidOf = (n: number) => WaystoneQueueMock.txid(hexOf(n));

describe('the shared Waystone network job of the sync service (WAYSTONE_REGTEST_MODE=shared)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let node: WaystoneNodeMock;
  let queue: WaystoneQueueMock;
  let queuePort: number;
  let nodePort: number;
  let log: MemoryLogger;
  let run: () => Promise<unknown>;

  beforeAll(async () => {
    owner = await freshSchema();
    db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
  });

  afterAll(async () => {
    await db?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "waystone_chain_block", "waystone_incoming",
         "waystone_grant", "sync_job_state" CASCADE`,
    );
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    node = new WaystoneNodeMock();
    nodePort = await node.listen();
    queue = new WaystoneQueueMock();
    queuePort = await queue.listen();
    log = new MemoryLogger();
    const client = new WaystoneNodeClient(
      nodePort,
      '/c',
      undefined,
      async () => MOCK_COOKIE,
      NODE_TIMEOUT_MS,
      WAYSTONE_SHARED_NODE_METHODS,
    );
    const job = waystoneSharedJob(
      db,
      client,
      new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
      log,
    );
    expect([job.name, job.intervalMs]).toEqual([WAYSTONE_SHARED_JOB, WAYSTONE_INTERVAL_MS]);
    run = () => job.run();
  });

  afterEach(async () => {
    await node.close();
    await queue.close();
  });

  const nodeState = async () =>
    (await owner.query(`SELECT "status", "height", "reason" FROM "waystone_node_state"`)) as unknown[];
  const blocks = async () =>
    (await owner.query(`SELECT "height", "hash" FROM "waystone_chain_block" ORDER BY "height"`)) as {
      height: number;
      hash: string;
    }[];
  const payments = () =>
    owner.query(
      `SELECT "id", "status", "block_hash", "height", "reason", "attempt_height", "submit_count",
         "submitted_at" IS NOT NULL AS "submitted" FROM "waystone_payment" ORDER BY "id"`,
    );

  async function storePayment(n: number, createdAt = '2026-12-18T10:00:00Z', account = ACCOUNT): Promise<void> {
    await owner.query(
      `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
         "amount_sats", "fee_sats", "change_sats", "expires_at") VALUES ($1, $2, '00', 'bb', 'cc', 1000, 1000, 0, now())`,
      [payment(n), account],
    );
    await owner.query(
      `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "created_at",
         "rules_version") VALUES ($1, $1, $2, $3, $4, $5, 3)`,
      [payment(n), account, txidOf(n), hexOf(n), createdAt],
    );
  }

  it('checks the node first: regtest, the rules version, the genesis block, else unavailable', async () => {
    const mismatch = async (reason: string) => {
      await run();
      expect(await nodeState()).toEqual([{ status: 'unavailable', height: null, reason }]);
    };
    node.chain = 'main';
    await mismatch('node chain is main, not regtest');
    node.chain = 'regtest';
    node.rules = { waystone_rules_version: true };
    await mismatch('node does not enforce Waystone rules version 3');
    expect(node.methods()).toEqual(['getblockchaininfo', 'getblockchaininfo']);
    node.rules = { waystone_rules_version: 3 };
    node.genesis = REGTEST_GENESIS_HASH;
    await mismatch(`node chain has the genesis block ${REGTEST_GENESIS_HASH}, another network`);
    expect(node.methods().slice(2)).toEqual(['getblockchaininfo', 'getblockhash']);
    node.handlers.getblockchaininfo = () => {
      throw new MockRpcError('Loading block index');
    };
    await mismatch('Loading block index');
    expect(queue.requests).toEqual([]);
    expect(log.messages('warn')).toEqual(Array(4).fill('waystone shared node unavailable'));
  });

  describe('the rules generations (README.md, "Rules generations")', () => {
    /**
     * What the earlier generation left behind after the migration: scanned blocks far above the new chain and one at a
     * height the new chain has too, a payment and a grant confirmed in them, one of each that ended, and their outputs.
     */
    async function earlierRows(): Promise<void> {
      await owner.query(
        `INSERT INTO "waystone_chain_block" ("height", "hash") VALUES (100, 'old100'), (499, 'old499'), (500, 'old500')`,
      );
      for (const n of [11, 12]) {
        await storePayment(n);
      }
      await owner.query(
        `UPDATE "waystone_payment" SET "rules_version" = 2, "status" = 'confirmed', "block_hash" = 'old500',
           "height" = 500, "submitted_at" = now(), "submit_count" = 1, "attempt_height" = 498 WHERE "id" = $1`,
        [payment(11)],
      );
      await owner.query(
        `UPDATE "waystone_payment" SET "rules_version" = 2, "status" = 'rejected', "reason" = 'ended' WHERE "id" = $1`,
        [payment(12)],
      );
      await owner.query(
        `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "status", "txid",
           "signed_tx", "block_hash", "height", "attempt_height") VALUES
           (gen_random_uuid(), $1, 'a1', 's1', 'confirmed', 'g1', '02', 'old499', 499, 490),
           (gen_random_uuid(), NULL, 'a2', 's2', 'failed', 'g2', '02', NULL, NULL, 490)`,
        [ACCOUNT],
      );
      await owner.query(`INSERT INTO "waystone_utxo" VALUES ('g1', 0, $1, 10000, 499, false)`, [SCRIPT]);
      await owner.query(`INSERT INTO "waystone_incoming" VALUES ('g1', 0, $1, 10000, 'old499', 499)`, [SCRIPT]);
    }

    /** A wallet of this generation with an open payment and a block it has seen. */
    async function currentRows(): Promise<void> {
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
        [ACCOUNT, LIVE.address, SCRIPT],
      );
      await storePayment(1);
      await owner.query(`INSERT INTO "waystone_chain_block" ("height", "hash", "rules_version") VALUES (7, 'n7', 3)`);
      await owner.query(`INSERT INTO "waystone_utxo" VALUES ('u1', 0, $1, 5, 7, false, 3)`, [SCRIPT]);
    }

    it('reports the node of the earlier generation as unavailable and changes no stored row', async () => {
      await earlierRows();
      await currentRows();
      const before = await waystoneRows(owner);
      node.asEarlierGeneration();
      await run();
      await run();
      expect(await nodeState()).toEqual([
        { status: 'unavailable', height: null, reason: 'node does not enforce Waystone rules version 3' },
      ]);
      // Neither a block nor an output of the node was read, nothing went to the producer.
      expect(node.methods()).toEqual(['getblockchaininfo', 'getblockchaininfo']);
      expect(queue.requests).toEqual([]);
      expect(await waystoneRows(owner)).toEqual(before);
    });

    it('never queues or submits a row of the earlier chain when the new one starts at a lower height', async () => {
      await earlierRows();
      const before = await waystoneRows(owner, 2);
      // The new chain has other blocks at the same heights and passes the height of the earlier one later.
      await run();
      for (let n = 0; n < 5; n++) {
        node.mineTxids([]);
        await run();
      }
      node.height = 600;
      for (let n = 0; n < 12; n++) {
        await run();
      }
      expect(await nodeState()).toEqual([{ status: 'ok', height: 600, reason: null }]);
      expect(await waystoneRows(owner, 2)).toEqual(before);
      expect(queue.requests).toEqual([]);
      expect(log.messages('warn')).toEqual([]);
      const scanned = (await waystoneRows(owner, 3)).waystone_chain_block as { height: number }[];
      expect(scanned.map((block) => block.height).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 501 }, (_, index) => 100 + index),
      );
    });

    it('leaves a payment an earlier image still queues alone, also when its txid is in a block', async () => {
      await run();
      await storePayment(1);
      await owner.query(`UPDATE "waystone_payment" SET "rules_version" = 2, "attempt_height" = 3`);
      const before = await waystoneRows(owner, 2);
      node.mineTxids([txidOf(1)]);
      await run();
      expect(queue.requests).toEqual([]);
      expect(await waystoneRows(owner, 2)).toEqual(before);
    });

    it('replaces the outputs of this generation only', async () => {
      await earlierRows();
      await currentRows();
      await run();
      const rows = async () =>
        ((await waystoneRows(owner)).waystone_utxo as { txid: string; rules_version: number }[]).map((row) => [
          row.txid,
          row.rules_version,
        ]);
      // The node has no output for the address: the one of this generation is gone, the earlier one stays.
      expect(await rows()).toEqual([['g1', 2]]);
    });
  });

  it('starts at the tip, never mines, and calls only the read methods of the shared mode', async () => {
    await run();
    expect(await blocks()).toEqual([{ height: 100, hash: node.blockHash(100) }]);
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    node.mineTxids([]);
    node.mineTxids([]);
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual([100, 101, 102]);
    expect(await nodeState()).toEqual([{ status: 'ok', height: 102, reason: null }]);
    const used = new Set(node.methods());
    expect([...used].every((method) => (WAYSTONE_SHARED_NODE_METHODS as readonly string[]).includes(method))).toBe(
      true,
    );
    expect(
      WAYSTONE_NODE_METHODS.filter((method) => !(WAYSTONE_SHARED_NODE_METHODS as readonly string[]).includes(method)),
    ).toEqual(['generatetoaddress', 'generateblock', 'getrawtransaction', 'getrpcinfo']);
    expect(used.has('generatetoaddress') || used.has('generateblock')).toBe(false);
  });

  it('starts its first scan at the tip for an attempt there, and after the genesis block for one without a hash', async () => {
    await storePayment(1);
    await owner.query(`UPDATE "waystone_payment" SET "attempt_height" = 100, "attempt_hash" = $1`, [
      node.blockHash(100),
    ]);
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual([100]);
    await owner.query(`TRUNCATE "waystone_chain_block"`);
    await owner.query(`UPDATE "waystone_payment" SET "attempt_hash" = NULL`);
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual(
      Array.from({ length: MAX_BLOCKS_PER_RUN }, (_, n) => n + 1),
    );
  });

  it('says on the event path what a run found, and starts the next one for blocks beyond its bound', async () => {
    const trigger = jest.fn();
    const wake = new WaystoneWake(trigger, log);
    const job = waystoneSharedJob(
      db,
      new WaystoneNodeClient(nodePort, '/c', undefined, async () => MOCK_COOKIE),
      new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
      log,
      Date.now,
      null,
      false,
      {},
      wake,
    );
    await job.run();
    await storePayment(1);
    wake.work(`payment:${payment(1)}`);
    await job.run();
    expect(queue.submitted()).toEqual([hexOf(1)]);
    expect(log.messages('warn')).toEqual([]);
    // Nothing announced the second payment and the blocks: the interval found them.
    await storePayment(2);
    for (let n = 0; n <= MAX_BLOCKS_PER_RUN; n++) {
      node.mineTxids([]);
    }
    const missed = (kind: string) => ({
      level: 'warn',
      message: 'waystone event path failed: the interval found what no event announced',
      fields: { found: [kind] },
    });
    const warnings = () => log.entries.filter((entry) => entry.level === 'warn');
    await job.run();
    // Behind the tip the run cannot tell yet whether an event of a higher block covers the ones it read.
    expect(warnings()).toEqual([missed('payment')]);
    expect(trigger).toHaveBeenCalledTimes(2);
    await job.run();
    // The run that reaches the tip judges the blocks of both.
    expect(warnings()).toEqual([missed('payment'), missed('block')]);
    expect((await blocks()).at(-1)?.height).toBe(node.height);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('writes only the outputs that changed', async () => {
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
       VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    const [u1, u2, u3] = ['1', '2', '3'].map((digit) => digit.repeat(64));
    const output = (txid: string, amount: number) => ({
      txid,
      vout: 0,
      scriptPubKey: SCRIPT,
      amount,
      height: 90,
      coinbase: false,
    });
    const rows = () =>
      owner.query(`SELECT "txid", "amount_sats", "xmin"::text AS "written" FROM "waystone_utxo" ORDER BY "txid"`);
    node.unspents = [output(u1, 0.5), output(u2, 0.25)];
    await run();
    const [first, second] = await rows();
    expect([first.amount_sats, second.amount_sats]).toEqual(['50000000', '25000000']);
    node.unspents = [output(u1, 0.5), output(u3, 0.125)];
    await run();
    expect(await rows()).toEqual([first, { txid: u3, amount_sats: '12500000', written: expect.any(String) }]);
  });

  it('fails queued faucet requests: the shared network has no faucet', async () => {
    await owner.query(
      `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "rules_version") VALUES
         ('00000000-0000-4000-8000-00000000f001', $1, 'bcrt1z', 3),
         ('00000000-0000-4000-8000-00000000f002', $1, 'bcrt1z', 3)`,
      [ACCOUNT],
    );
    await owner.query(
      `UPDATE "waystone_faucet_request" SET "status" = 'paid' WHERE "id" = '00000000-0000-4000-8000-00000000f002'`,
    );
    await run();
    expect(await owner.query(`SELECT "status", "reason" FROM "waystone_faucet_request" ORDER BY "id"`)).toEqual([
      { status: 'failed', reason: NO_SHARED_FAUCET },
      { status: 'paid', reason: null },
    ]);
    expect(node.methods()).not.toContain('generatetoaddress');
  });

  it('submits a payment to the queue and confirms it only by its block, never by the queue', async () => {
    await run();
    await storePayment(1);
    await run();
    expect(queue.submitted()).toEqual([hexOf(1)]);
    expect(await payments()).toEqual([
      {
        id: payment(1),
        status: 'queued',
        block_hash: null,
        height: null,
        reason: null,
        attempt_height: 100,
        submit_count: 1,
        submitted: true,
      },
    ]);
    // The queue says mined, but no block of the node holds it yet: still queued, not submitted again.
    queue.entries.get(txidOf(1))!.status = 'mined';
    node.mineTxids(['other']);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 1 });
    // The producer mines it: confirmed with its block.
    const hash = node.mineTxids(['other-2', txidOf(1)]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: hash, height: 102 });
    expect(queue.submitted()).toEqual([hexOf(1)]);
    // A confirmed payment is not asked about again.
    const asked = queue.requests.length;
    await run();
    expect(queue.requests.length).toBe(asked);
  });

  it('warns when the queue says mined in a block the best chain does not hold, and keeps the payment queued', async () => {
    await run();
    await storePayment(1);
    await run();
    node.mineTxids([]);
    // The queue says mined at 101, but block 101 of the best chain does not hold it (its block left the chain).
    Object.assign(queue.entries.get(txidOf(1))!, { status: 'mined', blockhash: 'ee'.repeat(32), height: 101 });
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 1 });
    expect(log.messages('warn')).toEqual(['waystone queue reports a payment mined in a block outside the best chain']);
    // Mined at a height the scan has not reached yet: no warning (the next run reads it).
    queue.entries.get(txidOf(1))!.height = 102;
    await run();
    queue.entries.get(txidOf(1))!.height = undefined;
    await run();
    expect(log.messages('warn')).toHaveLength(1);
  });

  it('submits the identical hex again when the queue forgot it, and keeps payments queued while it is down', async () => {
    await run();
    await storePayment(1);
    await run();
    queue.forget();
    await run();
    expect(queue.submitted()).toEqual([hexOf(1), hexOf(1)]);
    expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 2, attempt_height: 100 });
    // The queue is down: the payment stays queued, the node stays available.
    await queue.close();
    node.mineTxids([]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 2 });
    expect(await nodeState()).toEqual([{ status: 'ok', height: 101, reason: null }]);
    expect(log.messages('warn')).toEqual(['waystone submission queue unavailable: payments stay queued']);
    queue = new WaystoneQueueMock();
    await queue.listen();
  });

  it('rejects a payment the queue rejected, with its reason, once the scan has caught up', async () => {
    await run();
    queue.reject.set(hexOf(1), 'bad-txns-inputs-missingorspent');
    queue.reject.set(hexOf(2), 'block-script-verify-flag-failed (Invalid Schnorr signature)');
    await storePayment(1, '2026-12-18T10:00:00Z');
    await storePayment(2, '2026-12-18T10:00:01Z');
    // A later status answer without a reason says nothing: the payment stays queued.
    queue.answer = (method, path) =>
      method === 'GET' && path.endsWith(txidOf(3))
        ? { status: 200, body: JSON.stringify({ txid: txidOf(3), status: 'rejected' }) }
        : undefined;
    await storePayment(3, '2026-12-18T10:00:02Z');
    await run();
    await run();
    expect((await payments()).map((row: any) => [row.status, row.reason])).toEqual([
      ['rejected', 'bad-txns-inputs-missingorspent'],
      ['rejected', 'block-script-verify-flag-failed (Invalid Schnorr signature)'],
      ['queued', null],
    ]);
  });

  it('rejects a payment whose submission the queue refuses, only once the scan has caught up', async () => {
    await run();
    await storePayment(1);
    queue.answer = (method) =>
      method === 'POST'
        ? { status: 400, body: JSON.stringify({ error: 'not-a-transaction', reason: 'TX decode failed' }) }
        : undefined;
    // 60 new blocks: the first run reads 50 of them and must not reject yet.
    for (let n = 0; n < 60; n++) {
      node.mineTxids([]);
    }
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 0, reason: null });
    await run();
    expect((await payments())[0]).toMatchObject({
      status: 'rejected',
      submit_count: 0,
      reason: 'submission refused: not-a-transaction (TX decode failed)',
    });
  });

  it('honours Retry-After of a full queue: no call to the queue before it has passed', async () => {
    let clock = Date.parse('2026-12-18T12:00:00Z');
    const job = waystoneSharedJob(
      db,
      new WaystoneNodeClient(nodePort, '/c', undefined, async () => MOCK_COOKIE),
      new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
      log,
      () => clock,
    );
    await job.run();
    await storePayment(1);
    await storePayment(2, '2026-12-18T10:00:01Z');
    queue.answer = (method) =>
      method === 'POST'
        ? { status: 429, body: JSON.stringify({ error: 'queue-full' }), headers: { 'retry-after': '30' } }
        : undefined;
    await job.run();
    // The first submission was answered 429: the second payment is not tried in the same run.
    expect(queue.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect((await payments()).map((row: any) => [row.status, row.submit_count])).toEqual([
      ['queued', 0],
      ['queued', 0],
    ]);
    expect(log.messages('warn')).toEqual(['waystone submission queue busy: payments stay queued']);
    queue.answer = undefined;
    clock += 29_000;
    await job.run();
    expect(queue.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(log.messages('info')).toEqual(['waystone submission queue asked to wait: payments stay queued']);
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    clock += 1_000;
    await job.run();
    expect(queue.submitted()).toEqual([hexOf(1), hexOf(1), hexOf(2)]);
    expect((await payments()).map((row: any) => row.submit_count)).toEqual([1, 1]);
  });

  it.each([
    ['a rejection without a reason', 202, { txid: txidOf(1), status: 'rejected' }],
    ['a refusal with an empty code', 400, { error: '' }],
  ])('keeps a submission queued after %s, hands on the others, and submits it again', async (_case, status, body) => {
    await run();
    await storePayment(1);
    await storePayment(2, '2026-12-18T10:00:01Z');
    let asked = 0;
    queue.answer = () => (asked++ === 0 ? { status, body: JSON.stringify(body) } : undefined);
    await run();
    const state = async () => (await payments()).map((row: any) => [row.status, row.submit_count, row.reason]);
    expect(await state()).toEqual([
      ['queued', 0, null],
      ['queued', 1, null],
    ]);
    expect(log.messages('warn')).toEqual(['waystone submission queue gave no clear answer: stays queued']);
    await run();
    expect(await state()).toEqual(Array(2).fill(['queued', 1, null]));
    expect(queue.submitted()).toEqual([hexOf(1), hexOf(2), hexOf(1)]);
  });

  it('never rejects while blocks are still to be read, and catches up in bounded steps', async () => {
    await run();
    await storePayment(1);
    await run();
    // 120 blocks come in; the payment is in block 220. The queue reports it rejected (a wrong hint).
    for (let n = 0; n < 119; n++) {
      node.mineTxids([]);
    }
    const hash = node.mineTxids([txidOf(1)]);
    Object.assign(queue.entries.get(txidOf(1))!, { status: 'rejected', reason: 'bad-txns-inputs-missingorspent' });
    await run();
    expect((await blocks()).at(-1)?.height).toBe(100 + MAX_BLOCKS_PER_RUN);
    expect((await payments())[0]).toMatchObject({ status: 'queued' });
    await run();
    expect((await blocks()).at(-1)?.height).toBe(100 + 2 * MAX_BLOCKS_PER_RUN);
    expect((await payments())[0]).toMatchObject({ status: 'queued' });
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: hash, height: 220 });
    expect(await nodeState()).toEqual([{ status: 'ok', height: 220, reason: null }]);
  });

  it('starts the first scan at the earliest submission, not at the tip', async () => {
    await storePayment(1);
    await owner.query(
      `UPDATE "waystone_payment" SET "attempt_height" = 95, "attempt_hash" = $1, "submit_count" = 1,
         "submitted_at" = now()`,
      [node.blockHash(95)],
    );
    queue.txids.set(hexOf(1), txidOf(1));
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual([96, 97, 98, 99, 100]);
  });

  it('starts it on the shared part of the chains when the block of the submission left the best one', async () => {
    await run();
    await storePayment(1);
    await run();
    const attempt = () => owner.query(`SELECT "attempt_height", "attempt_hash" FROM "waystone_payment"`);
    const recorded = [{ attempt_height: 100, attempt_hash: node.blockHash(100) }];
    expect(await attempt()).toEqual(recorded);
    // A restart without scanned blocks; meanwhile the chain ended at 98 and grew again, with the payment in 99.
    await owner.query(`DELETE FROM "waystone_chain_block"`);
    node.invalidate(99);
    const hash = node.mineTxids([txidOf(1)]);
    node.mineTxids([]);
    node.mineTxids([]);
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual([99, 100, 101]);
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: hash, height: 99 });
    expect(await attempt()).toEqual(recorded);
  });

  it('scans nothing when the chain changed after the start of the scan was looked up, and then finds the payment', async () => {
    await run();
    await storePayment(1);
    await run();
    await owner.query(`DELETE FROM "waystone_chain_block"`);
    node.mineTxids([]);
    const { getblockhash } = node.handlers;
    // The last shared block is 100 when the node is asked for it; right after that another chain holds the payment in 99.
    node.handlers.getblockhash = (params) => {
      const hash = getblockhash(params);
      if (params[0] === 100) {
        node.handlers.getblockhash = getblockhash;
        node.invalidate(99);
        node.mineTxids([txidOf(1)]);
        node.mineTxids([]);
        node.mineTxids([]);
      }
      return hash;
    };
    await run();
    expect(await blocks()).toEqual([]);
    expect(await nodeState()).toEqual([
      {
        status: 'unavailable',
        height: 100,
        reason: 'the chain of the node changed before its first block was read',
      },
    ]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: node.blockHash(99), height: 99 });
  });

  it('queues a payment again when its block leaves the best chain, and confirms it in the new block', async () => {
    await run();
    await storePayment(1);
    await run();
    node.mineTxids([]);
    const first = node.mineTxids([txidOf(1)]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: first, height: 102 });
    // invalidateblock of 102: two other blocks at 102 and 103, without the payment.
    node.invalidate(102);
    node.mineTxids([]);
    node.mineTxids([]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', block_hash: null, height: null });
    expect(await blocks()).toEqual([100, 101, 102, 103].map((height) => ({ height, hash: node.blockHash(height) })));
    expect(log.messages('warn')).toEqual(['waystone shared reorg: payments queued again']);
    // The producer mines it again: confirmed in its new block.
    const again = node.mineTxids([txidOf(1)]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: again, height: 104 });
  });

  it('confirms a payment the queue refused on another chain once a block of the best chain holds it', async () => {
    await run();
    await storePayment(1);
    await run();
    node.mineTxids([txidOf(1)]);
    await run();
    // Its block leaves the chain, and on the other one the queue refuses it.
    node.invalidate(101);
    node.mineTxids([]);
    const reason = 'bad-txns-inputs-missingorspent';
    Object.assign(queue.entries.get(txidOf(1))!, { status: 'rejected', reason });
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'rejected', reason });
    const hash = node.mineTxids(['other', txidOf(1)]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', reason: null, block_hash: hash, height: 102 });
    expect(log.messages('warn').at(-1)).toBe('waystone shared chain holds refused payments after all: confirmed');
  });

  it('follows a node whose chain got shorter, and a reorg below every scanned block', async () => {
    await run();
    await storePayment(1);
    await run();
    const hash = node.mineTxids([txidOf(1)]);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: hash });
    // The node lost block 101 and has nothing new yet.
    node.invalidate(101);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued' });
    expect((await blocks()).map((block) => block.height)).toEqual([100]);
    // Every scanned block is gone: the scan starts again KEEP_BLOCKS below the lowest one (here at 0), in bounded steps.
    node.invalidate(100);
    node.mineTxids([]);
    node.mineTxids([txidOf(1)]);
    await run();
    expect(log.messages('warn')).toContain('waystone shared reorg below every scanned block: scanning again');
    expect((await blocks()).map((block) => block.height)).toEqual(
      Array.from({ length: MAX_BLOCKS_PER_RUN }, (_, height) => height),
    );
    await run();
    await run();
    expect((await blocks()).at(-1)).toEqual({ height: 101, hash: node.blockHash(101) });
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', height: 101, block_hash: node.blockHash(101) });
  });

  it('stops the scan where the chain moved while it was read', async () => {
    await run();
    node.mineTxids([]);
    node.mineTxids([]);
    const getblock = node.handlers.getblock;
    node.handlers.getblock = (params) => {
      const block = getblock(params) as { height: number };
      return block.height === 102 ? { ...block, previousblockhash: 'f'.repeat(64) } : block;
    };
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual([100, 101]);
    expect(log.messages('warn')).toEqual(['waystone shared chain moved during the scan']);
    node.handlers.getblock = getblock;
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual([100, 101, 102]);
  });

  it('forgets scanned blocks older than the reorg window', async () => {
    await owner.query(
      `INSERT INTO "waystone_chain_block" ("height", "hash", "rules_version") VALUES (5, 'old', 3), ($1, $2, 3)`,
      [1199, node.blockHash(1199)],
    );
    node.height = 1200;
    await run();
    expect((await blocks()).map((block) => block.height)).toEqual([1199, 1200]);
    expect(1200 - KEEP_BLOCKS + 1).toBeGreaterThan(5);
  });

  it('rolls the run back and records the node unavailable on an error answer, then goes on', async () => {
    await run();
    await storePayment(1);
    node.mineTxids([]);
    const scan = node.handlers.scantxoutset;
    node.handlers.scantxoutset = () => {
      throw new MockRpcError('Unable to read the coins');
    };
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    await run();
    expect(await nodeState()).toEqual([{ status: 'unavailable', height: 100, reason: 'Unable to read the coins' }]);
    // The submission went out, but its record was rolled back: the next run sends the identical hex once more.
    expect((await payments())[0]).toMatchObject({ submit_count: 0 });
    expect((await blocks()).map((block) => block.height)).toEqual([100]);
    node.handlers.scantxoutset = scan;
    node.unspents = [
      { txid: 'aa'.repeat(32), vout: 0, scriptPubKey: SCRIPT, amount: 0.5, height: 101, coinbase: false },
    ];
    await run();
    expect(queue.submitted()).toEqual([hexOf(1), hexOf(1)]);
    expect(queue.entries.size).toBe(1);
    expect(await owner.query(`SELECT "txid", "amount_sats", "coinbase" FROM "waystone_utxo"`)).toEqual([
      { txid: 'aa'.repeat(32), amount_sats: '50000000', coinbase: false },
    ]);
    expect(await nodeState()).toEqual([{ status: 'ok', height: 101, reason: null }]);
  });

  it('records an unreachable node in the middle of a run as unavailable', async () => {
    await run();
    node.mineTxids([]);
    node.handlers.getblock = () => {
      throw new Error('crash');
    };
    await run();
    expect(await nodeState()).toEqual([
      { status: 'unavailable', height: 100, reason: 'node answered HTTP 500 without JSON' },
    ]);
  });

  /** The shared job on `database` with bounds of its own. */
  const jobWith = (bounds: SharedJobBounds, database = db, post?: PostJson, wake?: WaystoneWake) =>
    waystoneSharedJob(
      database,
      new WaystoneNodeClient(
        nodePort,
        '/c',
        post,
        async () => MOCK_COOKIE,
        NODE_TIMEOUT_MS,
        WAYSTONE_SHARED_NODE_METHODS,
      ),
      new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
      log,
      Date.now,
      null,
      false,
      bounds,
      wake,
    );

  describe('the UTXOs of the live addresses', () => {
    const NOT_READ = 'the UTXOs of the live addresses were not read';
    const scriptOf = (n: number) => `5220${String(n).padStart(64, '0')}`;
    /** An output of the live address `n` as the node answers it. */
    const unspent = (n: number, height = 90) => ({
      txid: String(n).padStart(64, 'a'),
      vout: 0,
      scriptPubKey: scriptOf(n),
      amount: 0.0001,
      height,
      coinbase: false,
    });
    const scans = () =>
      node.calls
        .filter((call) => call.method === 'scantxoutset')
        .map((call) => (call.params[1] as { desc: string }[]).map((entry) => entry.desc.slice(4, -1)));
    /** The stored outputs by the number of their address, each with the transaction that wrote its row. */
    const stored = async (): Promise<Map<number, string>> => {
      const rows = await owner.query(`SELECT "script_pubkey", "xmin"::text AS "writer" FROM "waystone_utxo"`);
      return new Map(
        rows.map((row: { script_pubkey: string; writer: string }) => [Number(row.script_pubkey.slice(4)), row.writer]),
      );
    };
    const storedNumbers = async () => [...(await stored()).keys()].sort((a, b) => a - b);

    const accountOf = (n: number) => `00000000-0000-4000-8000-0000000b${String(n).padStart(4, '0')}`;

    /** How the accounts of `address` keep their seed. */
    let protection = 'prf';
    beforeEach(() => (protection = 'prf'));

    /** The live address `n` of an account of its own, and one output on it. */
    async function address(n: number): Promise<void> {
      await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, $2)`, [
        accountOf(n),
        protection,
      ]);
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address",
           "script_pubkey", "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
        [accountOf(n), `address-${n}`, scriptOf(n)],
      );
      node.unspents.push(unspent(n));
    }

    /** The live addresses 1 to `count`, each of an account of its own, and one output on each. */
    async function addresses(count: number): Promise<void> {
      for (let n = 1; n <= count; n++) {
        await address(n);
      }
    }

    const busy = () => {
      throw new MockRpcError('Scan already in progress, use action "abort" or "status"');
    };

    it('asks for them in calls of a bounded number of scripts', async () => {
      await addresses(5);
      await jobWith({ scanChunk: 2 }).run();
      expect(scans()).toEqual([[scriptOf(1), scriptOf(2)], [scriptOf(3), scriptOf(4)], [scriptOf(5)]]);
      expect(await storedNumbers()).toEqual([1, 2, 3, 4, 5]);
      expect(SCAN_CHUNK).toBe(10_000);
    });

    it('takes the answers of one tip only, and begins again when it moves between two calls', async () => {
      await addresses(3);
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = (params) => {
        const answer = scan(params);
        if (scans().length === 1) {
          // The output of the third address is paid in a block that comes between the two calls.
          node.unspents = [...node.unspents.slice(0, 2), unspent(3, 101)];
          node.mineTxids([]);
        }
        return answer;
      };
      await jobWith({ scanChunk: 2 }).run();
      const [first, second] = [[scriptOf(1), scriptOf(2)], [scriptOf(3)]];
      expect(scans()).toEqual([first, second, first, second]);
      expect(await storedNumbers()).toEqual([1, 2, 3]);
      // All of them are those of the block the node names with the last answer.
      expect(await nodeState()).toEqual([{ status: 'ok', height: 101, reason: null }]);
    });

    it('leaves them as they are when the tip moves between the calls every time', async () => {
      await addresses(3);
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = (params) => {
        node.mineTxids([]);
        return scan(params);
      };
      await expect(jobWith({ scanChunk: 2 }).run()).rejects.toThrow(
        `${NOT_READ}: the tip of the node moves between the scans of one run`,
      );
      expect(scans()).toHaveLength(2 * SCAN_ATTEMPTS);
      expect(await storedNumbers()).toEqual([]);
      expect(await nodeState()).toEqual([{ status: 'ok', height: null, reason: null }]);
    });

    it('proves them over several runs when one has no time for all, and then stores them', async () => {
      await addresses(25);
      // Each in a block of its own, 10 to 34.
      node.unspents = Array.from({ length: 25 }, (_, n) => unspent(n + 1, 10 + n));
      let time = 0;
      const job = jobWith({ clock: () => time });
      const read: number[] = [];
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => {
        const block = getblock(params) as { height: number };
        if (block.height < 100) {
          read.push(block.height);
          // 20 of them in the 40.5 s after which the scans and their proof end.
          time += 2_000;
        }
        return block;
      };
      await expect(job.run()).rejects.toThrow(`${NOT_READ}: node unreachable: ${RUN_TIME_USED_UP}`);
      expect(read.splice(0)).toHaveLength(21);
      expect(await storedNumbers()).toEqual([]);
      await job.run();
      // What was proven at the tip lasts: the first ones are not read again.
      expect(read).toEqual(Array.from({ length: 15 }, (_, n) => 20 + n));
      expect(await storedNumbers()).toHaveLength(25);
      expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    });

    it('writes only the ones that changed', async () => {
      await addresses(4);
      node.unspents = [1, 2, 3].map((n) => unspent(n));
      await run();
      const first = await stored();
      expect([...first.keys()].sort()).toEqual([1, 2, 3]);
      await run();
      expect(await stored()).toEqual(first);
      // A reorg moved the second one to another block, the third is spent, the fourth is new.
      node.invalidate(95);
      Array.from({ length: 6 }, () => node.mineTxids([]));
      node.unspents = [unspent(1), unspent(2, 95), unspent(4)];
      await run();
      const then = await stored();
      expect([...then.keys()].sort()).toEqual([1, 2, 4]);
      expect(then.get(1)).toBe(first.get(1));
      expect(then.get(2)).not.toBe(first.get(2));
      const heights = await owner.query(`SELECT "height" FROM "waystone_utxo" ORDER BY "script_pubkey"`);
      expect(heights).toEqual([{ height: 90 }, { height: 95 }, { height: 90 }]);
    });

    it('stores the ones of a new address at its event, between two full runs, and touches no other', async () => {
      await addresses(2);
      const wake = new WaystoneWake(() => undefined, log);
      const job = waystoneSharedJob(
        db,
        new WaystoneNodeClient(nodePort, '/c', undefined, async () => MOCK_COOKIE),
        new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
        log,
        Date.now,
        null,
        false,
        {},
        wake,
      );
      try {
        await job.run();
        const before = await stored();
        expect([...before.keys()].sort()).toEqual([1, 2]);
        await owner.query(`TRUNCATE "waystone_live_address"`);
        await owner.query(`DELETE FROM "wallet_account" WHERE "id" <> $1`, [ACCOUNT]);
        await addresses(3);
        node.unspents = [1, 2, 3].map((n) => unspent(n));
        const asked = scans().length;
        wake.work(`address:${scriptOf(3)}`);
        await job.run();
        expect(scans().slice(asked)).toEqual([[scriptOf(3)]]);
        const then = await stored();
        expect([...then.keys()].sort()).toEqual([1, 2, 3]);
        expect([then.get(1), then.get(2)]).toEqual([before.get(1), before.get(2)]);
        expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
      } finally {
        wake.stop();
      }
    });

    it('replaces only the ones of the scripts it is given', async () => {
      const utxo = (n: number, height = 90) => ({
        txid: String(n).padStart(64, 'a'),
        vout: 0,
        scriptPubKey: scriptOf(n),
        amountSats: 1_000,
        height,
        coinbase: false,
      });
      const store = (...args: [ReturnType<typeof utxo>[], string[]?]) =>
        db.transaction((tx) => storeUtxos(tx, ...args));
      await store([utxo(1), utxo(2), utxo(3)]);
      await store([utxo(2, 91)], [scriptOf(2), scriptOf(3)]);
      expect(await owner.query(`SELECT "script_pubkey", "height" FROM "waystone_utxo" ORDER BY 1`)).toEqual([
        { script_pubkey: scriptOf(1), height: 90 },
        { script_pubkey: scriptOf(2), height: 91 },
      ]);
    });

    it('writes more of them than one statement takes', async () => {
      const count = UTXO_WRITE_BATCH + 1;
      const utxos = Array.from({ length: count }, (_, n) => ({
        txid: String(n).padStart(64, '0'),
        vout: n,
        scriptPubKey: scriptOf(n),
        amountSats: 2_100_000_000_000_000,
        height: 90,
        coinbase: n === 0,
      }));
      const statements: string[] = [];
      const store = (list: typeof utxos) =>
        db.transaction((tx) => {
          statements.length = 0;
          const counted: Queryable = {
            query: <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => {
              statements.push(sql.split(' ')[0]);
              return tx.query<R>(sql, params);
            },
          };
          return storeUtxos(counted, list);
        });
      await store(utxos);
      expect(statements).toEqual(['DECLARE', 'FETCH', 'CLOSE', 'INSERT', 'INSERT']);
      expect(
        await owner.query(
          `SELECT count(*)::int AS "n", min("amount_sats") AS "sats", count(*) FILTER (WHERE "coinbase")::int AS "coinbase"
             FROM "waystone_utxo"`,
        ),
      ).toEqual([{ n: count, sats: '2100000000000000', coinbase: 1 }]);
      await store(utxos);
      expect(statements).toEqual(['DECLARE', 'FETCH', 'CLOSE']);
      await store([]);
      expect(statements).toEqual(['DECLARE', 'FETCH', 'DELETE', 'DELETE', 'CLOSE']);
      expect(await storedNumbers()).toEqual([]);
    });

    it('waits while the node is busy with the scan of another caller, then reads them', async () => {
      await addresses(1);
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = (params) => (scans().length < 3 ? busy() : scan(params));
      await jobWith({ scanPauseMs: 0 }).run();
      expect(scans()).toHaveLength(3);
      expect(await storedNumbers()).toEqual([1]);
      expect(log.messages('warn')).toEqual([]);
    });

    it('leaves them as they are when the node stays busy, keeps the rest and never calls the node unavailable', async () => {
      await addresses(1);
      const job = jobWith({ scanPauseMs: 0 });
      await job.run();
      await storePayment(1);
      node.mineTxids([]);
      node.unspents = [];
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = busy;
      const before = scans().length;
      // The run fails after its commit, so the state of the job shows it.
      await expect(job.run()).rejects.toThrow(`${NOT_READ}: Scan already in progress`);
      expect(scans()).toHaveLength(before + SCAN_ATTEMPTS);
      expect(await storedNumbers()).toEqual([1]);
      expect((await blocks()).at(-1)?.height).toBe(101);
      expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 1 });
      // The height stays the one the stored outputs were read at.
      expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
      expect(log.messages('warn')).toEqual(['waystone shared scan left out: the node is busy or slow']);
      node.handlers.scantxoutset = scan;
      await job.run();
      expect(await storedNumbers()).toEqual([]);
      expect(await nodeState()).toEqual([{ status: 'ok', height: 101, reason: null }]);
    });

    it('does not wait for a busy node when less than the pause is left', async () => {
      await addresses(1);
      node.handlers.scantxoutset = busy;
      // The scans end after 40.5 s of the 45 s.
      const clock = () => (node.methods().length === 0 ? 0 : 40_000);
      await expect(jobWith({ clock }).run()).rejects.toThrow(NOT_READ);
      expect(scans()).toHaveLength(1);
    });

    it('leaves them as they are when the node is late with them, by the limit of the call or of the run', async () => {
      await addresses(1);
      let time = 0;
      const job = jobWith({ clock: () => time });
      await job.run();
      node.unspents = [];
      const late = jest.spyOn(WaystoneNodeClient.prototype, 'scanScripts');
      late.mockRejectedValueOnce(new NodeLateError('the call was late'));
      try {
        await expect(job.run()).rejects.toThrow(`${NOT_READ}: the call was late`);
      } finally {
        late.mockRestore();
      }
      await storePayment(1);
      queue.answer = () => {
        time += 41_000;
        return undefined;
      };
      const before = scans().length;
      await expect(job.run()).rejects.toThrow(`${NOT_READ}: node unreachable: ${RUN_TIME_USED_UP}`);
      expect(scans()).toHaveLength(before);
      expect(await storedNumbers()).toEqual([1]);
      // Kept: what the queue answered in the same run.
      expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 1 });
      expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
      queue.answer = undefined;
      await job.run();
      expect(await storedNumbers()).toEqual([]);
    });

    it('marks a balance that still counts what a confirmed payment spent as stale, until a scan gets through', async () => {
      const spender = '00000000-0000-4000-8000-0000000b0001';
      const api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
      await api.initialize();
      try {
        const service = new WaystoneLiveService(api);
        const account = async () => {
          const answer = await service.account(spender, null, 'shared');
          return {
            sats: answer.balanceSats,
            stale: answer.balanceStale,
            payment: answer.payments[0]?.status,
            node: answer.node.status,
          };
        };
        await addresses(1);
        const job = jobWith({ scanPauseMs: 0 });
        await job.run();
        expect(await account()).toEqual({ sats: 10_000, stale: false, payment: undefined, node: 'ok' });
        const { balanceSyncedAt } = await service.account(spender, null, 'shared');

        await storePayment(1, undefined, spender);
        await job.run();
        // The block that holds the spend comes, and the node is busy with the scan of another caller.
        node.mineTxids([txidOf(1)]);
        node.unspents = [];
        const scan = node.handlers.scantxoutset;
        node.handlers.scantxoutset = busy;
        await expect(job.run()).rejects.toThrow(NOT_READ);
        // The routes stay open and the payment is confirmed, but the old balance is not answered as the current one.
        expect(await account()).toEqual({ sats: 10_000, stale: true, payment: 'confirmed', node: 'ok' });
        const missed = await service.account(spender, null, 'shared');
        expect(Date.parse(missed.balanceSyncedAt as string)).toBeGreaterThanOrEqual(
          Date.parse(balanceSyncedAt as string),
        );

        node.handlers.scantxoutset = scan;
        await job.run();
        expect(await account()).toEqual({ sats: 0, stale: false, payment: 'confirmed', node: 'ok' });
      } finally {
        await api.destroy();
      }
    });

    it('answers the balance of an address registered after a scan chose its addresses as stale until a scan read it', async () => {
      const api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
      await api.initialize();
      try {
        const service = new WaystoneLiveService(api);
        const balance = async (n: number) => {
          const answer = await service.account(accountOf(n), null, 'shared');
          return { sats: answer.balanceSats, stale: answer.balanceStale, synced: answer.balanceSyncedAt !== null };
        };
        // A run without any live address gets through: its scan says nothing about an address that comes after it.
        await run();
        await addresses(1);
        expect(await balance(1)).toEqual({ sats: 0, stale: true, synced: false });

        // The second address is registered, with coins on it, after the run chose the scripts of its scan.
        const store = WaystoneSharedStore.prototype.replaceUtxos;
        const late = async function (this: WaystoneSharedStore, ...args: Parameters<typeof store>) {
          await address(2);
          return store.apply(this, args);
        };
        const replace = jest.spyOn(WaystoneSharedStore.prototype, 'replaceUtxos').mockImplementation(late);
        try {
          await run();
        } finally {
          replace.mockRestore();
        }
        expect(scans()).toEqual([[scriptOf(1)]]);
        expect(await balance(1)).toEqual({ sats: 10_000, stale: false, synced: true });
        // The scan of all addresses got through, but it never read this one: no current zero.
        expect(await balance(2)).toEqual({ sats: 0, stale: true, synced: false });

        await run();
        expect(scans()[1]).toEqual([scriptOf(1), scriptOf(2)]);
        expect(await balance(2)).toEqual({ sats: 10_000, stale: false, synced: true });
      } finally {
        await api.destroy();
      }
    });

    it.each(['prf', 'password'])(
      'tells the open wallet of a %s account at the commit whenever a run changes whether its balance is current',
      async (seedProtection) => {
        protection = seedProtection;
        const listen = new Client({ connectionString: testDatabaseUrl() });
        await listen.connect();
        const markers = 'waystone_stale_test_marker';
        let received: string[] = [];
        let sent = 0;
        let last = 0;
        listen.on('notification', ({ channel, payload }) => {
          if (channel === markers) {
            last = Number(payload);
          } else {
            received.push(payload ?? '');
          }
        });
        await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
        await listen.query(`LISTEN "${markers}"`);
        /** Notifications arrive in the order of the commits: they are all there once a marker sent after them is. */
        const settle = async () => {
          const marker = ++sent;
          await listen.query('SELECT pg_notify($1, $2)', [markers, String(marker)]);
          await pollUntil(() => last >= marker);
        };
        /** The notifications `work` caused, in order. */
        const during = async (work: () => Promise<unknown>) => {
          await settle();
          received = [];
          await work();
          await settle();
          return [...received];
        };
        const source = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
        await source.initialize();
        const states = new AssetStateStore(source);
        const hub = new LiveEventsHub(featuresWith({}), networksWith(), poolConnectionSource(source), states);
        try {
          hub.onModuleInit();
          await pollUntil(() => hub.listening, 10);
          const service = new WaystoneLiveService(source);
          const stale = async (n: number) => (await service.account(accountOf(n), null, 'shared')).balanceStale;
          const first = `${accountOf(1)}:chain`;
          await addresses(1);
          const job = jobWith({ scanPauseMs: 0 }, db, narrow);
          const all = `${EVERY_ACCOUNT}:chain`;
          // The first scan reads the address and gets through, and the node is recorded as usable, in one transaction.
          expect(await during(() => job.run())).toEqual([first, all]);
          expect(await stale(1)).toBe(false);
          // A scan that ends as the one before changes nothing and sends nothing: a client whose answer is 60 s old by
          // `balanceSyncedAt` reads the account once, and that answer is current, with the time of the newer scan.
          const held = await service.account(accountOf(1), null, 'shared');
          expect(await during(() => job.run())).toEqual([]);
          const again = await service.account(accountOf(1), null, 'shared');
          expect([held.balanceStale, again.balanceStale]).toEqual([false, false]);
          expect(Date.parse(again.balanceSyncedAt as string)).toBeGreaterThan(
            Date.parse(held.balanceSyncedAt as string),
          );

          // A missed scan: the balance is stale from the commit on, and the stream of the account is told to reload.
          let delivered: (kinds: readonly string[]) => void = () => undefined;
          const arrived = new Promise<readonly string[]>((resolve) => (delivered = resolve));
          const other = jest.fn();
          const assets = jest.fn();
          hub.add(accountOf(1), { ready: jest.fn(), changed: (kinds) => delivered(kinds), assets, close: jest.fn() });
          hub.add(ACCOUNT, { ready: jest.fn(), changed: other, assets, close: jest.fn() });
          const scan = node.handlers.scantxoutset;
          node.handlers.scantxoutset = busy;
          expect(await during(() => expect(job.run()).rejects.toThrow(NOT_READ))).toEqual([first]);
          expect(await arrived).toEqual(['chain']);
          expect(other).not.toHaveBeenCalled();
          expect(await stale(1)).toBe(true);
          expect(await during(() => expect(job.run()).rejects.toThrow(NOT_READ))).toEqual([]);
          // It gets through again: current from the commit on.
          node.handlers.scantxoutset = scan;
          expect(await during(() => job.run())).toEqual([first]);
          expect(await stale(1)).toBe(false);

          // A run that is rolled back while the node answers reads no outputs: the same, and it fails with its own error.
          for (const error of [new Error('broken'), new RunOverError(RUN_TIME_USED_UP)]) {
            const broken = jest.spyOn(WaystoneSharedStore.prototype, 'replaceUtxos').mockRejectedValueOnce(error);
            try {
              expect(await during(() => expect(job.run()).rejects.toThrow(error.message))).toEqual([first]);
            } finally {
              broken.mockRestore();
            }
            expect(await stale(1)).toBe(true);
            expect(await during(() => job.run())).toEqual([first]);
            expect(await stale(1)).toBe(false);
          }

          // The node goes away and comes back: the balance needs it as well, and every open wallet is told
          // (`waystone_node_changed` of the migration `1799561961000-WaystoneRulesVersion`).
          const info = node.handlers.getblockchaininfo;
          node.handlers.getblockchaininfo = () => {
            throw new Error('crash');
          };
          expect(await during(() => job.run())).toEqual([all]);
          expect(await stale(1)).toBe(true);
          expect(await during(() => job.run())).toEqual([]);
          node.handlers.getblockchaininfo = info;
          expect(await during(() => job.run())).toEqual([all]);
          expect(await stale(1)).toBe(false);

          // An address a scan reads for the first time: only its account is told.
          await address(2);
          expect(await stale(2)).toBe(true);
          const second = `${accountOf(2)}:chain`;
          expect(await during(() => job.run())).toEqual([second]);
          expect(await stale(2)).toBe(false);

          // It gets more outputs than one answer takes: its account alone is told that its balance is old, and only once.
          const fitting = node.unspents;
          node.unspents = [...fitting, ...Array.from({ length: 5 }, (_, n) => ({ ...unspent(2), vout: n + 1 }))];
          expect(await during(() => job.run())).toEqual([second]);
          expect([await stale(1), await stale(2)]).toEqual([false, true]);
          expect(await during(() => job.run())).toEqual([]);
          // They fit again: current from the commit on.
          node.unspents = fitting;
          expect(await during(() => job.run())).toEqual([second]);
          expect(await stale(2)).toBe(false);
        } finally {
          hub.onModuleDestroy();
          await source.destroy();
          await listen.end();
        }
      },
    );

    /** The HTTP call of the client with a limit for the answers to a scan: about two outputs. */
    const NARROW_BYTES = 1000;
    const narrow: PostJson = (port, auth, body, timeoutMs, signal, maxBytes) =>
      postJson(port, auth, body, timeoutMs, signal, body.includes('scantxoutset') ? NARROW_BYTES : maxBytes);

    const missedScan = async () =>
      (await owner.query(`SELECT "last_error" FROM "sync_job_state" WHERE "job" = $1`, [WAYSTONE_UTXO_STATE]))[0]
        .last_error;

    it('records no missed scan for a short run that is rolled back, which had none to do', async () => {
      await addresses(1);
      const wake = new WaystoneWake(() => undefined, log);
      // The time stands still, so the second run is short.
      const job = jobWith({ clock: () => 0 }, db, undefined, wake);
      expect(await job.run()).toEqual({ partial: false });
      const broken = jest.spyOn(WaystoneSharedStore.prototype, 'nodeUsable').mockRejectedValueOnce(new Error('broken'));
      try {
        await expect(job.run()).rejects.toThrow('broken');
        expect(broken).toHaveBeenCalledTimes(1);
        expect(await missedScan()).toBeNull();
      } finally {
        broken.mockRestore();
        wake.stop();
      }
    });

    it('fails a run with its own error when its missed scan cannot be recorded either', async () => {
      await addresses(1);
      await run();
      const broken = jest
        .spyOn(WaystoneSharedStore.prototype, 'replaceUtxos')
        .mockRejectedValueOnce(new Error('broken'));
      const transaction = db.transaction.bind(db);
      const transactions = jest
        .spyOn(db, 'transaction')
        .mockImplementationOnce(transaction)
        .mockRejectedValueOnce(new Error('the database is away'));
      try {
        await expect(run()).rejects.toThrow('broken');
      } finally {
        transactions.mockRestore();
        broken.mockRestore();
      }
      expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([
        expect.objectContaining({
          message: 'waystone shared run rolled back without a record',
          fields: { reason: 'the database is away' },
        }),
      ]);
      expect(await missedScan()).toBeNull();
    });

    it('takes a bounded number of outputs over all calls, and leaves out the addresses that have the most', async () => {
      await addresses(6);
      // Each answer alone is small; the second and the fifth address get three more outputs each.
      const more = (n: number) => Array.from({ length: 3 }, (_, vout) => ({ ...unspent(n), vout: vout + 1 }));
      node.unspents.push(...more(2), ...more(5));
      const job = jobWith({ scanChunk: 2, scanOutputs: 8 });
      expect(await job.run()).toEqual({ partial: false });
      expect(scans()).toEqual([[1, 2].map(scriptOf), [3, 4].map(scriptOf), [5, 6].map(scriptOf)]);
      // Twelve outputs in all: without the four of one address the rest fits.
      expect(await storedNumbers()).toEqual([1, 3, 4, 5, 6]);
      const proven = await owner.query(
        `SELECT a."script_pubkey" FROM "waystone_address_scan" s
           JOIN "waystone_live_address" a ON a."registration" = s."registration" ORDER BY 1`,
      );
      expect(proven).toEqual([1, 3, 4, 5, 6].map((n) => ({ script_pubkey: scriptOf(n) })));
      expect(log.messages('warn')).toEqual(['waystone shared scan left addresses out: they have too many outputs']);
      // It is read again as soon as all of them fit.
      node.unspents = [1, 2, 3, 4, 5, 6].map((n) => unspent(n));
      await job.run();
      expect(await storedNumbers()).toEqual([1, 2, 3, 4, 5, 6]);
      expect(SCAN_OUTPUTS).toBe(400_000);
    });

    it('reads the stored outputs of an address in parts once it fits again, however many it kept while left out', async () => {
      await addresses(2);
      /** The largest number of rows one statement of a run answered. */
      let largest = 0;
      const counting = Object.assign(Object.create(db) as SyncDatabase, {
        transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
          db.transaction((tx) =>
            work({
              query: async <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => {
                const rows = await tx.query<R>(sql, params);
                largest = Math.max(largest, rows.length);
                return rows;
              },
            }),
          ),
      });
      const job = jobWith({ scanOutputs: 3 }, counting);
      await job.run();
      const count = async () => {
        const counted = `SELECT count(*)::int AS "n" FROM "waystone_utxo" WHERE "script_pubkey" = $1`;
        return (await owner.query(counted, [scriptOf(1)]))[0].n;
      };
      // What earlier scans stored of the first address; those after them leave it out.
      const kept = 2 * UTXO_READ_BATCH + 5;
      await owner.query(
        `INSERT INTO "waystone_utxo" ("rules_version", "txid", "vout", "script_pubkey", "amount_sats", "height", "coinbase")
         SELECT 3, lpad(n::text, 64, 'c'), 0, $1, 1000, 80, false FROM generate_series(1, $2::int) n`,
        [scriptOf(1), kept],
      );
      const fitting = node.unspents;
      node.unspents = [...fitting, ...[1, 2, 3].map((vout) => ({ ...unspent(1), vout }))];
      const other = (await stored()).get(2);
      largest = 0;
      await job.run();
      expect(log.messages('warn')).toEqual(['waystone shared scan left addresses out: they have too many outputs']);
      expect(await count()).toBe(kept + 1);
      expect(largest).toBeLessThan(UTXO_READ_BATCH);

      node.unspents = fitting;
      await job.run();
      expect(largest).toBe(UTXO_READ_BATCH);
      expect(await count()).toBe(1);
      expect((await stored()).get(2)).toBe(other);
    });

    it('keeps to that number after every answer, also of a call that is asked for again in halves', async () => {
      await addresses(4);
      node.unspents.push(...[1, 2, 3, 4].map((n) => ({ ...unspent(n), vout: 1 })));
      const read = WaystoneNodeClient.prototype.scanScripts;
      const parts: Awaited<ReturnType<typeof read>>[] = [];
      /** The outputs the run holds as it asks for the next answer. */
      const held: number[] = [];
      const spy = jest.spyOn(WaystoneNodeClient.prototype, 'scanScripts').mockImplementation(async function (
        this: WaystoneNodeClient,
        scripts,
      ) {
        held.push(parts.reduce((sum, { unspents }) => sum + unspents.length, 0));
        const part = await read.call(this, scripts);
        parts.push(part);
        return part;
      });
      try {
        expect(await jobWith({ scanOutputs: 5 }, db, narrow).run()).toEqual({ partial: false });
      } finally {
        spy.mockRestore();
      }
      // Of one call for four addresses, in the end each was asked alone.
      expect(scans().slice(-1)).toEqual([[scriptOf(4)]]);
      expect(held).toEqual([0, 0, 0, 2, 4, 4, 4]);
      expect(await storedNumbers()).toEqual([3, 4]);
    });

    it('asks for half of the scripts when an answer is too large', async () => {
      await addresses(4);
      await jobWith({}, db, narrow).run();
      expect(scans()).toEqual([[1, 2, 3, 4].map(scriptOf), [1, 2].map(scriptOf), [3, 4].map(scriptOf)]);
      expect(await storedNumbers()).toEqual([1, 2, 3, 4]);
      expect(log.messages('warn')).toEqual([]);
    });

    it('leaves out only an address whose own outputs are too many, marks its balance alone as old and reads the others', async () => {
      const api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
      await api.initialize();
      try {
        const service = new WaystoneLiveService(api);
        const stale = async () => {
          const answers = [];
          for (const n of [1, 2, 3, 4]) {
            answers.push((await service.account(accountOf(n), null, 'shared')).balanceStale);
          }
          return answers;
        };
        const heights = () =>
          owner.query(`SELECT "script_pubkey", "height" FROM "waystone_utxo" ORDER BY "script_pubkey", "vout"`);
        await addresses(4);
        const job = jobWith({}, db, narrow);
        await job.run();
        expect(await stale()).toEqual([false, false, false, false]);

        // The third address gets more outputs than one answer takes; an address that is gone has outputs stored.
        const many = Array.from({ length: 5 }, (_, n) => ({ ...unspent(3), vout: n + 1 }));
        node.unspents = [unspent(1, 95), ...many];
        await owner.query(`DELETE FROM "waystone_live_address" WHERE "script_pubkey" = $1`, [scriptOf(4)]);
        await job.run();
        // The others are those of the scan, the third keeps what it had, and the run is a success.
        expect(await heights()).toEqual([
          { script_pubkey: scriptOf(1), height: 95 },
          { script_pubkey: scriptOf(3), height: 90 },
        ]);
        expect((await stale()).slice(0, 3)).toEqual([false, false, true]);
        expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
        expect(
          await owner.query(`SELECT "last_error" FROM "sync_job_state" WHERE "job" = $1`, [WAYSTONE_UTXO_STATE]),
        ).toEqual([{ last_error: null }]);
        expect(log.messages('warn')).toEqual(['waystone shared scan left addresses out: they have too many outputs']);

        // From then on it is asked alone, and it is read again as soon as its outputs fit.
        const before = scans().length;
        await job.run();
        expect(scans().slice(before)).toEqual([[scriptOf(1), scriptOf(2)], [scriptOf(3)]]);
        node.unspents = [unspent(1, 95), unspent(3, 96)];
        await job.run();
        expect(await heights()).toEqual([
          { script_pubkey: scriptOf(1), height: 95 },
          { script_pubkey: scriptOf(3), height: 96 },
        ]);
        expect((await stale()).slice(0, 3)).toEqual([false, false, false]);
      } finally {
        await api.destroy();
      }
    });

    it('proves in a short run the new addresses it read, and none it left out', async () => {
      const proven = async () =>
        (
          await owner.query(
            `SELECT a."script_pubkey" FROM "waystone_address_scan" s
               JOIN "waystone_live_address" a ON a."registration" = s."registration" ORDER BY 1`,
          )
        ).map((row: { script_pubkey: string }) => Number(row.script_pubkey.slice(4)));
      const many = (n: number) => Array.from({ length: 5 }, (_, vout) => ({ ...unspent(n), vout: vout + 1 }));
      const wake = new WaystoneWake(() => undefined, log);
      // The time stands still, so every run after the first one is short.
      const job = jobWith({ clock: () => 0, scanPauseMs: 0 }, db, narrow, wake);
      try {
        await addresses(2);
        expect(await job.run()).toEqual({ partial: false });
        expect(await proven()).toEqual([1, 2]);

        // Two registrations: the outputs of the fourth address are more than one answer takes.
        await address(3);
        await address(4);
        node.unspents.push(...many(4));
        [3, 4].forEach((n) => wake.work(`address:${scriptOf(n)}`));
        node.calls.splice(0);
        expect(await job.run()).toEqual({ partial: true });
        expect(scans()).toEqual([[scriptOf(3), scriptOf(4)], [scriptOf(3)], [scriptOf(4)]]);
        expect(await proven()).toEqual([1, 2, 3]);
        expect(await storedNumbers()).toEqual([1, 2, 3]);

        // The third one outgrows the answer as well and is announced again: its proof goes, its stored output stays.
        node.unspents.push(...many(3));
        wake.work(`address:${scriptOf(3)}`);
        expect(await job.run()).toEqual({ partial: true });
        expect(await proven()).toEqual([1, 2]);
        expect(await storedNumbers()).toEqual([1, 2, 3]);
        expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
      } finally {
        wake.stop();
      }
    });

    it('forgets the outputs of an address that is no live one any more', async () => {
      await addresses(2);
      await run();
      await owner.query(`DELETE FROM "waystone_live_address" WHERE "script_pubkey" = $1`, [scriptOf(1)]);
      await run();
      expect(await storedNumbers()).toEqual([2]);
    });
  });

  it('shows full runs that fail in /health as degraded, although the runs of the grants in between succeed', async () => {
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
       VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    let time = Date.parse('2026-12-31T10:00:00Z');
    const timers = new ManualTimers();
    const metrics = new SyncMetrics();
    const job = jobWith({ clock: () => time, scanPauseMs: 0 }, db, undefined, new WaystoneWake(() => undefined));
    const runner = new JobRunner(
      [{ ...job, independent: true }],
      new JobStateStore(db),
      metrics,
      log,
      60_000,
      () => time,
      timers,
    );
    const server = new HealthServer({ health: () => runner.health(), checks: () => [] }, metrics);
    const port = await server.listen(0, '127.0.0.1');
    const health = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      const body = (await response.json()) as { status: string; jobs: { lastError: string | null }[] };
      return [response.status, body.status, body.jobs[0].lastError];
    };
    const runs = (result: string) => metrics.get('wallet_sync_job_runs_total', { job: WAYSTONE_SHARED_JOB, result });
    /** One run of the runner, `ms` after the last one; the next one is scheduled once it is through. */
    const after = async (ms: number) => {
      time += ms;
      await timers.fire();
      await pollUntil(() => timers.size === 1);
    };
    try {
      runner.start();
      await after(0);
      expect(await health()).toEqual([200, 'ok', null]);
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = () => {
        throw new MockRpcError('Scan already in progress, use action "abort" or "status"');
      };
      const error = expect.stringContaining('the UTXOs of the live addresses were not read');
      for (let n = 1; n <= 6; n++) {
        await after(10_000);
        // Before the next full run is due: the short run of an event.
        await after(1);
        // It succeeded and hides nothing of the full one before it.
        expect([runs('error'), runs('partial')]).toEqual([n, n]);
        expect((await health())[2]).toEqual(error);
      }
      expect(await health()).toEqual([200, 'degraded', error]);
      const [row] = await owner.query(`SELECT "last_error" FROM "sync_job_state" WHERE "job" = $1`, [
        WAYSTONE_SHARED_JOB,
      ]);
      expect(row.last_error).toEqual(error);
      node.handlers.scantxoutset = scan;
      await after(10_000);
      expect(await health()).toEqual([200, 'ok', null]);
    } finally {
      await runner.stop();
      await server.close();
    }
  });

  describe('the time limit of a run', () => {
    /** The shared job on `database` with a time limit, and a clock of its own unless it runs on the real one. */
    const bounded = (limitMs: number, clock?: () => number, database = db) => jobWith({ limitMs, clock }, database);

    it('ends with a pause below the age at which the state of the node is old', () => {
      // The state of the node is written after the run, with a missed scan in the time of one statement.
      expect(WAYSTONE_RUN_LIMIT_MS + STATEMENT_LIMIT_MS + WAYSTONE_INTERVAL_MS).toBeLessThan(
        NODE_STATE_MAX_AGE_SECONDS * 1000,
      );
    });

    it('records the missed scan and the node after it in the time of one statement', async () => {
      await run();
      let time = 0;
      const limits: unknown[] = [];
      const transaction = db.transaction.bind(db);
      const transactions = jest
        .spyOn(db, 'transaction')
        .mockImplementationOnce(transaction)
        .mockImplementationOnce((work) =>
          transaction((tx: Queryable) =>
            work({
              query: async <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => {
                if (sql.includes('statement_timeout')) {
                  limits.push(params?.[0]);
                } else if (sql.includes('"sync_job_state"')) {
                  time += 3_000;
                }
                return tx.query<R>(sql, params);
              },
            }),
          ),
        );
      const broken = jest
        .spyOn(WaystoneSharedStore.prototype, 'blocks')
        .mockRejectedValueOnce(new RunOverError(RUN_TIME_USED_UP));
      try {
        await expect(bounded(WAYSTONE_RUN_LIMIT_MS, () => time).run()).rejects.toThrow(RUN_TIME_USED_UP);
      } finally {
        transactions.mockRestore();
        broken.mockRestore();
      }
      expect(limits).toEqual([`${STATEMENT_LIMIT_MS}ms`, `${STATEMENT_LIMIT_MS - 3_000}ms`]);
      expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    });

    it('ends a run of a node that answers slowly forever, and gives its one connection and its lock back', async () => {
      // A pool of one connection: whatever the job kept, nothing else could run.
      const onlyOne = (config: PoolConfig) => new Pool({ ...config, max: 1 });
      const narrow = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger(), onlyOne);
      try {
        // All of the time is left for the first call, 300 ms of it for the one that never ends by itself.
        const clock = () => (node.methods().length === 0 ? 0 : WAYSTONE_RUN_LIMIT_MS * UTXO_SHARE - 300);
        node.dripping.add('getblock');
        await expect(bounded(WAYSTONE_RUN_LIMIT_MS, clock, narrow).run()).rejects.toThrow(
          'node unreachable: the node did not answer in time',
        );
        // The node answered in this run, so the routes stay open; the failed job says that the run was too long.
        expect(await nodeState()).toEqual([{ status: 'ok', height: null, reason: null }]);
        expect(await narrow.query('SELECT 1 AS "n"')).toEqual([{ n: 1 }]);
        expect(
          await owner.query(
            `SELECT count(*)::int AS "n" FROM pg_locks WHERE "locktype" = 'advisory'
                AND "database" = (SELECT "oid" FROM pg_database WHERE "datname" = current_database())
                AND ("classid"::bigint << 32) + "objid"::bigint = $1`,
            [WAYSTONE_SHARED_LOCK],
          ),
        ).toEqual([{ n: 0 }]);
        // The next run of the job, with a node that answers again, does the work.
        node.dripping.clear();
        await bounded(WAYSTONE_RUN_LIMIT_MS, undefined, narrow).run();
        expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
      } finally {
        await narrow.close();
      }
    });

    it('asks nothing more once its time is used up, rolls back, and leaves the node available', async () => {
      // A live address, whose outputs the end of a run asks the node for.
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version", "rules_version")
           VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
        [ACCOUNT, LIVE.address, SCRIPT],
      );
      let time = 0;
      const job = bounded(45_000, () => time);
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => {
        time += 45_000;
        return getblock(params);
      };
      await expect(job.run()).rejects.toThrow(RUN_TIME_USED_UP);
      expect(node.methods()).toEqual(['getblockchaininfo', 'getblockhash', 'getblock']);
      expect(await nodeState()).toEqual([{ status: 'ok', height: null, reason: null }]);
      expect(await blocks()).toEqual([]);
    });

    it('bounds its own statements: a lock another transaction holds fails the run, and the next one goes on', async () => {
      await run();
      await storePayment(1);
      const holder = owner.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      try {
        await holder.query(`SELECT 1 FROM "waystone_payment" WHERE "id" = $1 FOR UPDATE`, [payment(1)]);
        // Once the queue answered, 300 ms are left of the run, less than one statement may take.
        const clock = () => (queue.requests.length === 0 ? 0 : WAYSTONE_RUN_LIMIT_MS - 300);
        await expect(bounded(WAYSTONE_RUN_LIMIT_MS, clock).run()).rejects.toThrow(RUN_TIME_USED_UP);
        expect(queue.submitted()).toEqual([hexOf(1)]);
      } finally {
        await holder.rollbackTransaction();
        await holder.release();
      }
      // Nothing of the failed run is kept, and no connection of the pool keeps its bound.
      expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 0 });
      expect(await db.query('SHOW statement_timeout')).toEqual([{ statement_timeout: '0' }]);
      await run();
      expect(queue.submitted()).toEqual([hexOf(1), hexOf(1)]);
      expect((await payments())[0]).toMatchObject({ status: 'queued', submit_count: 1 });
    });

    it('keeps the blocks a slow node answered in half of the time, and goes on with the next ones', async () => {
      let time = 0;
      const job = bounded(45_000, () => time);
      await job.run();
      await storePayment(1);
      for (let n = 0; n < 4; n++) {
        node.mineTxids([]);
      }
      const hash = node.mineTxids([txidOf(1)]);
      const getblock = node.handlers.getblock;
      // 10 s for each block: that of the tip, then two of the scan begin within the first 22.5 s.
      node.handlers.getblock = (params) => {
        time += 10_000;
        return getblock(params);
      };
      await job.run();
      expect((await blocks()).at(-1)?.height).toBe(102);
      expect(log.messages('warn')).toEqual(['waystone shared scan stopped early: the node is slow']);
      expect(await nodeState()).toEqual([{ status: 'ok', height: 105, reason: null }]);
      await job.run();
      expect((await blocks()).at(-1)?.height).toBe(104);
      await job.run();
      expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: hash, height: 105 });
    });

    it('leaves the payments a slow queue did not answer for in time queued, with the node available', async () => {
      let time = 0;
      const job = bounded(45_000, () => time);
      await job.run();
      await storePayment(1);
      await storePayment(2, '2026-12-18T10:00:01Z');
      queue.answer = () => {
        time += 40_000;
        return undefined;
      };
      await job.run();
      expect(queue.submitted()).toEqual([hexOf(1)]);
      expect((await payments()).map((row: any) => [row.status, row.submit_count])).toEqual([
        ['queued', 1],
        ['queued', 0],
      ]);
      expect(log.messages('warn')).toEqual(['waystone submission queue unavailable: payments stay queued']);
      expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
      queue.answer = undefined;
      await job.run();
      expect(queue.submitted()).toEqual([hexOf(1), hexOf(2)]);
    });
  });

  it('skips the run while another process holds the lock', async () => {
    const holder = owner.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    try {
      await holder.query(`SELECT pg_advisory_xact_lock($1)`, [WAYSTONE_SHARED_LOCK]);
      await storePayment(1);
      // No success of the job: the run did nothing.
      expect(await run()).toEqual({ partial: true });
      expect(node.methods()).toEqual(['getblockchaininfo', 'getblockhash']);
      expect(queue.requests).toEqual([]);
      expect(await nodeState()).toEqual([]);
      expect(log.messages('info')).toEqual(['waystone shared run skipped: another run holds the lock']);
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
    expect(await run()).toEqual({ partial: false });
    expect(queue.submitted()).toEqual([hexOf(1)]);
  });

  it('keeps the failure of the last full run when the next one is skipped for the lock', async () => {
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
       VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    let time = Date.parse('2026-12-31T10:00:00Z');
    const timers = new ManualTimers();
    const metrics = new SyncMetrics();
    const job = jobWith({ clock: () => time, scanPauseMs: 0 }, db, undefined, new WaystoneWake(() => undefined));
    const runner = new JobRunner(
      [{ ...job, independent: true }],
      new JobStateStore(db),
      metrics,
      log,
      60_000,
      () => time,
      timers,
    );
    const runs = (result: string) =>
      metrics.get('wallet_sync_job_runs_total', { job: WAYSTONE_SHARED_JOB, result }) ?? 0;
    const state = async () => {
      const [row] = await owner.query(
        `SELECT "last_error", "last_success_at" IS NOT NULL AS "succeeded" FROM "sync_job_state" WHERE "job" = $1`,
        [WAYSTONE_SHARED_JOB],
      );
      return [row.last_error, row.succeeded, runner.health()[0].lastError];
    };
    /** One run of the runner, `ms` after the last one; the next one is scheduled once it is through. */
    const after = async (ms: number) => {
      time += ms;
      await timers.fire();
      await pollUntil(() => timers.size === 1);
    };
    const error = expect.stringContaining('the UTXOs of the live addresses were not read');
    const holder = owner.createQueryRunner();
    await holder.connect();
    try {
      runner.start();
      node.handlers.scantxoutset = () => {
        throw new MockRpcError('Scan already in progress, use action "abort" or "status"');
      };
      // A full run that fails: its scan of the live addresses was missed.
      await after(0);
      expect([runs('ok'), runs('partial'), runs('error')]).toEqual([0, 0, 1]);
      expect(await state()).toEqual([error, false, error]);
      // The next full run does nothing, because another process holds the lock: that is no success of the job.
      await holder.startTransaction();
      try {
        await holder.query(`SELECT pg_advisory_xact_lock($1)`, [WAYSTONE_SHARED_LOCK]);
        await after(10_000);
      } finally {
        await holder.rollbackTransaction();
      }
      expect(log.messages('info')).toContain('waystone shared run skipped: another run holds the lock');
      expect([runs('ok'), runs('partial'), runs('error')]).toEqual([0, 1, 1]);
      expect(await state()).toEqual([error, false, error]);
    } finally {
      await holder.release();
      await runner.stop();
    }
  });

  it(`submits at most ${SHARED_SUBMIT_BATCH} payments per run, oldest first`, async () => {
    await run();
    for (let n = 1; n <= SHARED_SUBMIT_BATCH + 2; n++) {
      await storePayment(n, `2026-12-18T10:00:${String(n).padStart(2, '0')}Z`);
    }
    await run();
    expect(queue.submitted()).toEqual(Array.from({ length: SHARED_SUBMIT_BATCH }, (_, i) => hexOf(i + 1)));
  });

  it('asks again first for a payment the queue gave no clear answer for, before all the queue has', async () => {
    await run();
    for (let n = 1; n <= SHARED_SUBMIT_BATCH; n++) {
      await storePayment(n, `2026-12-18T10:00:${String(n).padStart(2, '0')}Z`);
    }
    await run();
    await storePayment(99, '2026-12-18T11:00:00Z');
    queue.answer = (method) => (method === 'POST' ? { status: 400, body: '{"error":""}' } : undefined);
    await run();
    queue.answer = undefined;
    expect(queue.entries.has(txidOf(99))).toBe(false);
    await run();
    expect(queue.entries.has(txidOf(99))).toBe(true);
  });

  it('keeps slots for the payments the queue has while the first submissions of others stay unclear', async () => {
    await run();
    await storePayment(1, '2026-12-18T10:00:00Z');
    await run();
    queue.answer = (method) => (method === 'POST' ? { status: 400, body: '{"error":""}' } : undefined);
    for (let n = 2; n <= SHARED_SUBMIT_BATCH + 2; n++) {
      await storePayment(n, `2026-12-18T11:00:${String(n).padStart(2, '0')}Z`);
    }
    await run();
    queue.requests.splice(0);
    await run();
    expect(queue.requests.map((request) => request.method).sort()).toEqual([
      'GET',
      ...Array(SHARED_SUBMIT_BATCH).fill('POST'),
    ]);
    // They take turns: the first of those never submitted, then the first of the others.
    expect(queue.requests[1].path).toBe(`/v1/submit/${txidOf(1)}`);
  });

  it('never lets payments stuck as mined outside the best chain hold back a newer payment', async () => {
    await run();
    const stuck = SHARED_SUBMIT_BATCH + 2;
    for (let n = 1; n <= stuck; n++) {
      await storePayment(n, `2026-12-18T10:00:${String(n).padStart(2, '0')}Z`);
    }
    await run();
    await run();
    expect(new Set(queue.submitted()).size).toBe(stuck);
    // The queue says every one of them is mined at 101, in a block the best chain does not hold.
    node.mineTxids([]);
    for (let n = 1; n <= stuck; n++) {
      Object.assign(queue.entries.get(txidOf(n))!, { status: 'mined', blockhash: 'ee'.repeat(32), height: 101 });
    }
    await run();
    // A newer payment gets a slot in the very next run, although twelve older ones stay queued.
    await storePayment(99, '2026-12-18T11:00:00Z');
    const posts = queue.submitted().length;
    await run();
    expect(queue.submitted().slice(posts)).toEqual([hexOf(99)]);
    expect((await payments()).filter((row: any) => row.status === 'queued')).toHaveLength(stuck + 1);
    // The stuck ones take turns: after a few runs every one of them was looked up again, none was posted again.
    const lookups = () =>
      new Set(queue.requests.filter((request) => request.method === 'GET').map((request) => request.path));
    for (let n = 0; n < 3; n++) {
      await run();
    }
    expect([...lookups()].sort()).toEqual(
      [...Array.from({ length: stuck }, (_, i) => txidOf(i + 1)), txidOf(99)]
        .map((txid) => `/v1/submit/${txid}`)
        .sort(),
    );
    expect(queue.submitted().slice(posts)).toEqual([hexOf(99)]);
    // Still confirmed only by a block: the producer mines the newer one.
    const hash = node.mineTxids([txidOf(99)]);
    await run();
    expect((await payments()).find((row: any) => row.id === payment(99))).toMatchObject({
      status: 'confirmed',
      block_hash: hash,
    });
  });

  it('fails the run on an error that is neither the node nor the queue, so the job state shows it', async () => {
    await run();
    await storePayment(1);
    await owner.query(`UPDATE "waystone_payment" SET "txid" = 'not-a-txid', "submitted_at" = now()`);
    await expect(run()).rejects.toThrow('the submission queue takes only a txid of 64 lower-case hex digits');
    const client = new WaystoneNodeClient(0, '/c');
    jest.spyOn(client, 'within').mockReturnValue(client);
    jest.spyOn(client, 'getBlockchainInfo').mockRejectedValue(new TypeError('client broke'));
    const job = waystoneSharedJob(db, client, new WaystoneSubmitClient(0, '/t'), log);
    await expect(job.run()).rejects.toThrow('client broke');
  });

  it('fails the run when the database cannot be reached', async () => {
    const failing = new SyncDatabase({
      query: async () => Promise.reject(new Error('database gone')),
      connect: async () => Promise.reject(new Error('database gone')),
      end: async () => undefined,
    });
    const answer = (info: unknown) => async (_port: number, _auth: string, body: string) => ({
      status: 200,
      body: JSON.stringify({
        id: JSON.parse(body).id,
        result: JSON.parse(body).method === 'getblockhash' ? node.genesis : info,
      }),
    });
    for (const result of [
      { chain: 'main' },
      { chain: 'regtest', blocks: 1, bestblockhash: node.blockHash(1), waystone_rules_version: 3 },
    ]) {
      const job = waystoneSharedJob(
        failing,
        new WaystoneNodeClient(0, '/c', answer(result), async () => 'a:b'),
        new WaystoneSubmitClient(0, '/t'),
        log,
      );
      await expect(job.run()).rejects.toThrow('database gone');
    }
  });

  it('migrates down and up again', async () => {
    const runner = owner.createQueryRunner();
    try {
      await new WaystoneQueueCheck1799260000000().down(runner);
      const column = `SELECT count(*)::int AS "n" FROM information_schema.columns
        WHERE table_name = 'waystone_payment' AND column_name = 'queue_checked_at'`;
      expect(await owner.query(column)).toEqual([{ n: 0 }]);
      await new WaystoneQueueCheck1799260000000().up(runner);
      expect(await owner.query(column)).toEqual([{ n: 1 }]);
      await new WaystoneQueueCheck1799260000000().down(runner);
      await new WaystoneSharedMode1799250000000().down(runner);
      expect(await owner.query(`SELECT to_regclass('waystone_chain_block') AS "table"`)).toEqual([{ table: null }]);
      await new WaystoneSharedMode1799250000000().up(runner);
      await new WaystoneQueueCheck1799260000000().up(runner);
      expect(await owner.query(`SELECT to_regclass('waystone_chain_block')::text AS "table"`)).toEqual([
        { table: 'waystone_chain_block' },
      ]);
      expect(await owner.query(column)).toEqual([{ n: 1 }]);
    } finally {
      await runner.release();
    }
  });
});
