import * as btc from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import { ChainSpends, WALK_BLOCKS } from '../../../src/sync/waystone/waystone-chain';
import {
  GRANT_AMOUNT_SATS,
  GRANT_FEE_SATS,
  GRANT_MIN_CHANGE_SATS,
  GrantReserve,
} from '../../../src/sync/waystone/waystone-grant-reserve';
import { GRANT_ACCOUNT_DELETED, WaystoneGrantStore } from '../../../src/sync/waystone/waystone-grant-store';
import { WAYSTONE_RUN_LIMIT_MS } from '../../../src/sync/waystone/waystone-job';
import {
  NODE_TIMEOUT_MS,
  PostJson,
  RUN_TIME_USED_UP,
  WAYSTONE_SHARED_NODE_METHODS,
  WaystoneNodeClient,
  postJson,
} from '../../../src/sync/waystone/waystone-node-client';
import {
  FULL_PAUSE_MS,
  GRANTS_OPEN,
  GRANTS_PER_HOUR,
  GRANT_BLOCKS_NOT_READ,
  GRANT_SIGN_BATCH,
  GRANT_TIP_MOVES,
  GRANT_TIP_NOT_CHECKED,
  LOOK_LATE,
  READ_BLOCK_MS,
  READ_OVERTAKEN,
  RESERVE_NOT_READ,
  RESERVE_OUTPUTS,
  SCAN_ATTEMPTS,
  STALLED_TRIES,
  SharedJobBounds,
  TIP_CHECK_MS,
  WAYSTONE_SHARED_JOB,
  waystoneSharedJob,
} from '../../../src/sync/waystone/waystone-shared-job';
import { WaystoneSharedStore } from '../../../src/sync/waystone/waystone-shared-store';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { RETRY_MIN_MS, WAKE_DISTANCE_MS, WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { waystoneWorkerGrants } from '../support/waystone-worker-grants';
import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { WAYSTONE_UTXO_STATE } from '../../../src/waystone/live/live-config';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { fromHex, toHex } from '../../../src/waystone/p2mr';
import { TRIPLE_KEY } from '../../waystone/live/live.fixtures';
import { pollUntil } from '../../support/poll';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { MOCK_COOKIE, MockRpcError, WaystoneNodeMock, mockTxid } from '../support/waystone-node-mock';
import { MOCK_TOKEN, WaystoneQueueMock } from '../support/waystone-queue-mock';

/**
 * The welcome grant in the shared job (README.md, "Welcome grant"; docs/sync-service.md, "Welcome grant"): signing from
 * the operator reserve, handing out, confirmation, reorg, refusal, the limits of the reserve, and the regression that a
 * rolled-back run after an accepted submission never pays a grant twice.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const GRANT = '00000000-0000-4000-8000-00000000d001';
const LIVE = liveOutput(fromHex(TRIPLE_KEY));
const SCRIPT = toHex(LIVE.scriptPubKey);
// A test scalar only, never an operator key.
const RESERVE = GrantReserve.fromHex('01'.repeat(32));

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

/** The time of the look at the tip in these tests: no slow machine fails one, and no other call has the same. */
const LOOK_MS = NODE_TIMEOUT_MS - 1;

/** A reserve output as `scantxoutset` answers it (amount in BTC). */
const reserveOutput = (txid: string, btcAmount: number, height: number, coinbase = true, vout = 0) => ({
  txid,
  vout,
  scriptPubKey: RESERVE.scriptPubKey,
  amount: btcAmount,
  height,
  coinbase,
});

describe('the welcome grant of the shared Waystone job (Postgres)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let node: WaystoneNodeMock;
  let queue: WaystoneQueueMock;
  let nodePort: number;
  let queuePort: number;
  let log: MemoryLogger;

  const job = (
    reserve: GrantReserve | null = RESERVE,
    bounds?: SharedJobBounds,
    wake?: WaystoneWake,
    post?: PostJson,
    {
      grantsEnabled = reserve !== null,
      stop,
      cookie = async () => MOCK_COOKIE,
    }: { grantsEnabled?: boolean; stop?: AbortSignal; cookie?: () => Promise<string> } = {},
  ) =>
    waystoneSharedJob(
      db,
      new WaystoneNodeClient(nodePort, '/c', post, cookie, NODE_TIMEOUT_MS, WAYSTONE_SHARED_NODE_METHODS, stop),
      new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
      log,
      Date.now,
      reserve,
      grantsEnabled,
      { tipCheckMs: LOOK_MS, ...bounds },
      wake,
    );
  let run: () => Promise<unknown>;
  /** How the accounts of the grants keep their seed. */
  let protection: string;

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
      `TRUNCATE "wallet_account", "waystone_grant", "waystone_utxo", "waystone_node_state", "waystone_chain_block",
         "waystone_incoming" CASCADE`,
    );
    protection = 'prf';
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    node = new WaystoneNodeMock();
    nodePort = await node.listen();
    queue = new WaystoneQueueMock();
    queuePort = await queue.listen();
    log = new MemoryLogger();
    const shared = job();
    run = () => shared.run();
  });

  afterEach(async () => {
    await node.close();
    await queue.close();
  });

  /** The P2MR script of a grant: the live address for `GRANT`, a script of its own for any other (one grant per address). */
  const scriptOf = (id: string) => (id === GRANT ? SCRIPT : `5220${createHash('sha256').update(id).digest('hex')}`);

  async function addGrant(id = GRANT, account: string | null = ACCOUNT): Promise<void> {
    if (account && account !== ACCOUNT) {
      await owner.query(
        `INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [account, protection],
      );
    }
    await owner.query(
      `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "rules_version")
       VALUES ($1, $2, $3, $4, 3)`,
      [id, account, LIVE.address, scriptOf(id)],
    );
  }

  const grant = async (id = GRANT) =>
    (
      await owner.query(
        `SELECT "status", "txid", "signed_tx", "fee_sats", "attempt_height", "block_hash", "height", "reason",
           "submit_count" FROM "waystone_grant" WHERE "id" = $1`,
        [id],
      )
    )[0];
  const inputs = (id = GRANT) =>
    owner.query(`SELECT "txid", "vout", "amount_sats" FROM "waystone_grant_input" WHERE "grant_id" = $1`, [id]);

  /** Lets the queue mock answer the grant's real txid for its hex. */
  const knowTxid = (row: { signed_tx: string; txid: string }) => queue.txids.set(row.signed_tx, row.txid);

  /** As `knowTxid`, for every grant signed so far. */
  const knowTxids = async () =>
    (await owner.query(`SELECT "signed_tx", "txid" FROM "waystone_grant" WHERE "signed_tx" IS NOT NULL`)).forEach(
      knowTxid,
    );

  /**
   * The producer: one block with the grants that wait in its queue, at most 25, and the outputs of the reserve as their
   * transactions leave them. Answers how many it mined.
   */
  const produce = (): number => {
    const waiting = [...queue.entries.values()].filter((entry) => entry.status === 'queued').slice(0, 25);
    const hash = node.mineTxids(waiting.map((entry) => entry.txid));
    for (const entry of waiting) {
      Object.assign(entry, { status: 'mined', blockhash: hash, height: node.height });
      const tx = btc.Transaction.fromRaw(fromHex(entry.hex), { allowUnknownOutputs: true });
      node.inputs.set(entry.txid, []);
      for (let index = 0; index < tx.inputsLength; index++) {
        const input = tx.getInput(index);
        const txid = toHex(input.txid as Uint8Array);
        node.inputs.get(entry.txid)?.push({ txid, vout: input.index as number });
        const before = node.unspents.length;
        node.unspents = node.unspents.filter((output) => output.txid !== txid || output.vout !== input.index);
        // Every input is an output the reserve still has: no two grants ever spend the same one.
        expect(node.unspents).toHaveLength(before - 1);
      }
      for (let vout = 1; vout < tx.outputsLength; vout++) {
        const amount = Number(tx.getOutput(vout).amount) / 1e8;
        node.unspents.push(reserveOutput(entry.txid, amount, node.height, false, vout));
      }
    }
    return waiting.length;
  };

  /**
   * Mines a transaction that is no grant: somebody spends these outputs with the key of the reserve, and pays `back` (in
   * BTC) to it as output 1. Answers the hash of its block.
   */
  const spendOutside = (name: string, outputs: { txid: string; vout: number }[], back = 0): string => {
    node.inputs.set(
      mockTxid(name),
      outputs.map(({ txid, vout }) => ({ txid, vout })),
    );
    node.unspents = node.unspents.filter(({ txid, vout }) => !outputs.some((o) => o.txid === txid && o.vout === vout));
    const hash = node.mineTxids([name]);
    if (back > 0) {
      node.unspents.push(reserveOutput(mockTxid(name), back, node.height, false, 1));
    }
    return hash;
  };

  /** The recipients of every transaction the producer has, one per grant. */
  const recipients = () =>
    [...queue.entries.values()].map((entry) => {
      const tx = btc.Transaction.fromRaw(fromHex(entry.hex), { allowUnknownOutputs: true });
      return toHex(tx.getOutput(0).script as Uint8Array);
    });

  it('signs a pending grant from a mature reserve output, and hands it out only in the next run', async () => {
    await addGrant();
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    await run();
    const signed = await grant();
    expect(signed).toMatchObject({ status: 'queued', fee_sats: String(GRANT_FEE_SATS), attempt_height: 100 });
    expect(signed.txid).toMatch(/^[0-9a-f]{64}$/);
    // Signed in this run: not handed to the producer before its bytes are committed.
    expect(queue.submitted()).toEqual([]);
    expect(await inputs()).toEqual([{ txid: 'aa'.repeat(32), vout: 0, amount_sats: '5000000000' }]);
    // Exactly 10000 sats to the recipient, a fee of 1000 sats, and the change back to the reserve: the reserve had one
    // output, so it comes back as RESERVE_OUTPUTS.
    const tx = btc.Transaction.fromRaw(fromHex(signed.signed_tx), { allowUnknownOutputs: true });
    expect(tx.id).toBe(signed.txid);
    expect([tx.outputsLength, tx.getOutput(0).amount, toHex(tx.getOutput(0).script as Uint8Array)]).toEqual([
      1 + RESERVE_OUTPUTS,
      BigInt(GRANT_AMOUNT_SATS),
      SCRIPT,
    ]);
    const change = Array.from({ length: RESERVE_OUTPUTS }, (_, index) => tx.getOutput(1 + index));
    expect(change.reduce((sum, output) => sum + (output.amount as bigint), 0n)).toBe(
      BigInt(5_000_000_000 - GRANT_AMOUNT_SATS - GRANT_FEE_SATS),
    );
    expect(new Set(change.map((output) => toHex(output.script as Uint8Array)))).toEqual(
      new Set([RESERVE.scriptPubKey]),
    );
    expect(log.messages('info')).toContain('waystone grant signed');
    expect(JSON.stringify(log.entries)).not.toContain('01'.repeat(32));
    knowTxid(signed);
    await run();
    expect(queue.submitted()).toEqual([signed.signed_tx]);
    expect(await grant()).toMatchObject({ status: 'queued', submit_count: 1, attempt_height: 100 });
    const hash = node.mineTxids([signed.txid]);
    await run();
    expect(await grant()).toMatchObject({ status: 'confirmed', block_hash: hash, height: 101, txid: signed.txid });
    // The reserve output stays locked: the scan of the node may still show it until the block is read.
    expect(await new WaystoneGrantStore(owner.manager).lockedOutpoints()).toEqual(new Set([`${'aa'.repeat(32)}:0`]));
  });

  it('with the switch off signs and hands out no grant, but follows a grant already handed out to its block', async () => {
    const second = '00000000-0000-4000-8000-00000000d002';
    await addGrant();
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1), reserveOutput('bb'.repeat(32), 50, 1, false)];
    await run();
    const signed = await grant();
    knowTxid(signed);
    await run();
    expect(queue.submitted()).toEqual([signed.signed_tx]);
    // The switch goes off: a new pending grant is not signed, the handed-out one is not handed out again.
    await addGrant(second, '00000000-0000-4000-8000-0000000000d2');
    const off = waystoneSharedJob(
      db,
      new WaystoneNodeClient(
        nodePort,
        '/c',
        undefined,
        async () => MOCK_COOKIE,
        NODE_TIMEOUT_MS,
        WAYSTONE_SHARED_NODE_METHODS,
      ),
      new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
      log,
      Date.now,
      RESERVE,
      false,
    );
    queue.forget();
    await off.run();
    expect(await grant(second)).toMatchObject({ status: 'pending', txid: null });
    expect(queue.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(queue.requests.filter((request) => request.method === 'GET')).toEqual([]);
    // Its block still confirms it, and a reorg would queue it again: the reserve output stays held.
    const hash = node.mineTxids([signed.txid]);
    await off.run();
    expect(await grant()).toMatchObject({ status: 'confirmed', block_hash: hash, txid: signed.txid });
    expect(await grant(second)).toMatchObject({ status: 'pending' });
  });

  it('without the key of the reserve signs no grant, but still hands out and confirms the queued ones', async () => {
    const second = '00000000-0000-4000-8000-00000000d002';
    await addGrant();
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1), reserveOutput('bb'.repeat(32), 50, 1, false)];
    await run();
    const signed = await grant();
    expect(signed).toMatchObject({ status: 'queued', submit_count: 0 });
    knowTxid(signed);
    await addGrant(second, '00000000-0000-4000-8000-0000000000d2');
    // The process is restarted without the key, and the switch of the grant stays on.
    const keyless = job(null, undefined, undefined, undefined, { grantsEnabled: true });
    await keyless.run();
    expect(queue.submitted()).toEqual([signed.signed_tx]);
    expect(await grant()).toMatchObject({ status: 'queued', submit_count: 1 });
    const hash = node.mineTxids([signed.txid]);
    await keyless.run();
    expect(await grant()).toMatchObject({ status: 'confirmed', block_hash: hash, txid: signed.txid });
    expect(await grant(second)).toMatchObject({ status: 'pending', txid: null });
    // With the key again the one that waited is signed.
    await run();
    expect(await grant(second)).toMatchObject({ status: 'queued' });
  });

  it('signs, submits and locks nothing for a grant of the earlier generation', async () => {
    await addGrant();
    const queued = '00000000-0000-4000-8000-00000000d002';
    await addGrant(queued, '00000000-0000-4000-8000-0000000000d2');
    await owner.query(
      `UPDATE "waystone_grant" SET "status" = 'queued', "txid" = $2, "signed_tx" = '02', "attempt_height" = 5
        WHERE "id" = $1`,
      [queued, 'ab'.repeat(32)],
    );
    await owner.query(`INSERT INTO "waystone_grant_input" VALUES ($1, $2, 0, 50000)`, [queued, 'aa'.repeat(32)]);
    await owner.query(`UPDATE "waystone_grant" SET "rules_version" = 2`);
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    const before = [await grant(), await grant(queued)];
    await run();
    node.mineTxids(['ab'.repeat(32)]);
    await run();
    expect([await grant(), await grant(queued)]).toEqual(before);
    expect(queue.requests).toEqual([]);
    // The same outpoint on the new chain is another output: free for a grant of this generation.
    expect(await new WaystoneGrantStore(owner.manager).lockedOutpoints()).toEqual(new Set());
  });

  it('regression: an accepted submission in a rolled-back run, then a block and the next run pay exactly once', async () => {
    await addGrant();
    // The recipient's live address, so the run's UTXO scan can fail after the submission.
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    await run();
    const signed = await grant();
    knowTxid(signed);
    // The producer takes the submission, then the run fails at its UTXO scan of the live address: rolled back.
    const scan = node.handlers.scantxoutset;
    node.handlers.scantxoutset = (params) => {
      if (JSON.stringify(params).includes(SCRIPT)) {
        throw new MockRpcError('Unable to read the coins');
      }
      return scan(params);
    };
    await run();
    expect(queue.submitted()).toEqual([signed.signed_tx]);
    expect(await grant()).toMatchObject({ status: 'queued', txid: signed.txid, submit_count: 0 });
    node.handlers.scantxoutset = scan;
    // The producer mines it; the node now shows its change as a mature reserve output, the input as spent.
    const hash = node.mineTxids([signed.txid]);
    node.unspents = [reserveOutput(signed.txid, 49.9989, 101, false, 1)];
    // A restart: a new process, and no scanned blocks are left (the scan starts at the grant's signing height).
    await owner.query(`DELETE FROM "waystone_chain_block"`);
    const restarted = job();
    await restarted.run();
    await restarted.run();
    expect(await grant()).toMatchObject({ status: 'confirmed', txid: signed.txid, block_hash: hash, height: 101 });
    // Only the identical bytes ever reached the producer, one grant row, one set of inputs, never signed again.
    expect(new Set(queue.submitted())).toEqual(new Set([signed.signed_tx]));
    expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant"`)).toEqual([{ n: 1 }]);
    expect(await inputs()).toEqual([{ txid: 'aa'.repeat(32), vout: 0, amount_sats: '5000000000' }]);
  });

  it('never hands out a grant signed in a run that rolls back: it is signed again, never sent twice', async () => {
    await addGrant();
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    const scan = node.handlers.scantxoutset;
    node.handlers.scantxoutset = (params) => {
      if (JSON.stringify(params).includes(SCRIPT)) {
        throw new MockRpcError('Unable to read the coins');
      }
      return scan(params);
    };
    await run();
    expect(await grant()).toMatchObject({ status: 'pending', txid: null });
    expect(queue.requests).toEqual([]);
    node.handlers.scantxoutset = scan;
    await run();
    expect(await grant()).toMatchObject({ status: 'queued' });
    expect(queue.requests).toEqual([]);
  });

  it('judges the maturity of the reserve by the chain it was scanned on, also a shorter one than at the start', async () => {
    // Block 100 is scanned first and stays on the chain, so the run after the reorg goes on from it.
    await run();
    node.mineTxids([]);
    await addGrant();
    // 100 confirmations at the start of the run (node at 101), 99 when the node scans.
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 2)];
    const scan = node.handlers.scantxoutset;
    node.handlers.scantxoutset = (params) => {
      node.invalidate(101);
      return scan(params);
    };
    await run();
    expect(node.methods()).toContain('scantxoutset');
    expect(await grant()).toMatchObject({ status: 'pending', txid: null });
    node.handlers.scantxoutset = scan;
    node.mineTxids([]);
    await run();
    expect(await grant()).toMatchObject({ status: 'queued' });
  });

  it('leaves grants pending while the node is busy with the scan of another caller, and signs them later', async () => {
    await addGrant();
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    const scan = node.handlers.scantxoutset;
    node.handlers.scantxoutset = () => {
      throw new MockRpcError('Scan already in progress');
    };
    const patient = job(RESERVE, { scanPauseMs: 0 });
    await patient.run();
    expect(node.methods().filter((method) => method === 'scantxoutset')).toHaveLength(SCAN_ATTEMPTS);
    expect(await grant()).toMatchObject({ status: 'pending', reason: null });
    expect(await owner.query(`SELECT "status", "height" FROM "waystone_node_state"`)).toEqual([
      { status: 'ok', height: 100 },
    ]);
    expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      {
        level: 'warn',
        message: 'waystone shared scan left out: the node is busy or slow',
        fields: { step: 'grants', reason: 'Scan already in progress' },
      },
    ]);
    node.handlers.scantxoutset = scan;
    await patient.run();
    expect(await grant()).toMatchObject({ status: 'queued' });
  });

  it('wakes the run that hands a grant out also when the run that signed it could not read the UTXOs', async () => {
    await addGrant();
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    const scan = node.handlers.scantxoutset;
    node.handlers.scantxoutset = (params) => {
      if (JSON.stringify(params).includes(SCRIPT)) {
        throw new MockRpcError('Scan already in progress');
      }
      return scan(params);
    };
    const trigger = jest.fn();
    const woke = job(RESERVE, { scanPauseMs: 0 }, new WaystoneWake(trigger, log));
    await expect(woke.run()).rejects.toThrow('the UTXOs of the live addresses were not read');
    // The run was committed before it failed: the grant is signed, and its hand-over does not wait for the interval.
    expect(await grant()).toMatchObject({ status: 'queued' });
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  describe('the runs an event starts between two full runs', () => {
    const SECOND = '00000000-0000-4000-8000-00000000d002';
    const SECOND_ACCOUNT = '00000000-0000-4000-8000-0000000000d2';
    let time: number;
    let wake: WaystoneWake;
    let trigger: jest.Mock;
    let woke: () => Promise<unknown>;

    beforeEach(async () => {
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
        [ACCOUNT, LIVE.address, SCRIPT],
      );
      time = 0;
      trigger = jest.fn();
      wake = new WaystoneWake(trigger, log);
      const paced = job(RESERVE, { clock: () => time, scanPauseMs: 0 }, wake);
      woke = () => paced.run();
    });

    afterEach(() => wake.stop());

    /** The scans since the last look, each as the one it was for. */
    const scans = () =>
      node.calls
        .splice(0)
        .filter((call) => call.method === 'scantxoutset')
        .map((call) => (JSON.stringify(call.params).includes(SCRIPT) ? 'live' : 'reserve'));

    it('do only the work of the grants: no scan of the live addresses, and none at all with nothing to sign', async () => {
      // Both in block 1, which has one coinbase.
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1), reserveOutput('bb'.repeat(32), 50, 1, false)];
      await woke();
      expect(scans()).toEqual(['live']);
      await addGrant();
      wake.work(`grant:${GRANT}`);
      await woke();
      const signed = await grant();
      expect(signed).toMatchObject({ status: 'queued' });
      expect(scans()).toEqual(['reserve']);
      knowTxid(signed);
      // The run that hands it out, and the ones of steady events after it: no scan, and the queue is asked no more.
      for (let n = 0; n < 3; n++) {
        wake.wake();
        await woke();
      }
      expect(queue.submitted()).toEqual([signed.signed_tx]);
      expect(queue.requests).toHaveLength(1);
      expect(scans()).toEqual([]);
      expect(log.messages('warn')).toEqual([]);
    });

    it('never keep the full run away: it comes by time, also under steady events', async () => {
      const full: number[] = [];
      for (time = 0; time <= 2 * FULL_PAUSE_MS; time += FULL_PAUSE_MS / 10) {
        wake.wake();
        await woke();
        if (scans().includes('live')) {
          full.push(time);
        }
      }
      expect(full).toEqual([0, FULL_PAUSE_MS, 2 * FULL_PAUSE_MS]);
    });

    it('read a new block once, with a full run, and then go on without one', async () => {
      await addGrant();
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      await woke();
      const signed = await grant();
      knowTxid(signed);
      await woke();
      node.mineTxids([signed.txid]);
      node.calls.splice(0);
      await woke();
      expect(await grant()).toMatchObject({ status: 'confirmed', height: 101 });
      expect(scans()).toEqual(['live']);
      await woke();
      expect(scans()).toEqual([]);
    });

    it('leave no grant to the interval: one that the scan of the blocks holds up is signed by the run right after it', async () => {
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      await woke();
      await addGrant();
      for (let n = 0; n < 60; n++) {
        node.mineTxids([]);
      }
      wake.work(`grant:${GRANT}`);
      trigger.mockClear();
      // The new blocks make it a full run, which reads 50 of the 60 and asks for the next one.
      await woke();
      expect(await grant()).toMatchObject({ status: 'pending' });
      expect(trigger).toHaveBeenCalledTimes(1);
      scans();
      // That one is full again without a pause: it reads the rest.
      await woke();
      expect(await grant()).toMatchObject({ status: 'queued' });
      expect(scans()).toEqual(['reserve', 'live']);
    });

    it('leave no grant to the interval: one the busy node holds up is tried again after the backoff', async () => {
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      await woke();
      await addGrant();
      wake.work(`grant:${GRANT}`);
      trigger.mockClear();
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = () => {
        throw new MockRpcError('Scan already in progress');
      };
      await woke();
      expect(await grant()).toMatchObject({ status: 'pending' });
      expect(trigger).not.toHaveBeenCalled();
      node.handlers.scantxoutset = scan;
      await pollUntil(() => trigger.mock.calls.length === 1);
      await woke();
      expect(await grant()).toMatchObject({ status: 'queued' });
      expect(log.messages('warn')).toEqual(['waystone shared scan left out: the node is busy or slow']);
    });

    it('keep nothing of a run that could not write the state of the node, and sign the grant in the next one', async () => {
      await addGrant();
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      const spy = jest.spyOn(WaystoneSharedStore.prototype, 'nodeUsable').mockRejectedValueOnce(new Error('broken'));
      try {
        await expect(woke()).rejects.toThrow('broken');
      } finally {
        spy.mockRestore();
      }
      expect(await grant()).toMatchObject({ status: 'pending', txid: null });
      // Tried again soon, and with everything a full run does.
      await pollUntil(() => trigger.mock.calls.length === 1);
      time += FULL_PAUSE_MS;
      scans();
      await woke();
      expect(await grant()).toMatchObject({ status: 'queued' });
      expect(scans()).toEqual(['reserve', 'live']);
      expect(log.messages('warn')).toEqual([]);
    });

    it('hand a new payment on, and leave what is no first submission to the full run', async () => {
      await woke();
      await owner.query(
        `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
           "amount_sats", "fee_sats", "change_sats", "expires_at", "rules_version")
         VALUES ($1, $2, '00', 'bb', 'cc', 1000, 1000, 0, now(), 3)`,
        [SECOND, ACCOUNT],
      );
      await owner.query(
        `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "rules_version")
         VALUES ($1, $1, $2, $3, '020001', 3)`,
        [SECOND, ACCOUNT, WaystoneQueueMock.txid('020001')],
      );
      wake.work(`payment:${SECOND}`);
      scans();
      await woke();
      await woke();
      expect(queue.submitted()).toEqual(['020001']);
      expect(queue.requests).toHaveLength(1);
      expect(scans()).toEqual([]);
      time += FULL_PAUSE_MS;
      await woke();
      // The full run asks for it.
      expect(queue.requests).toHaveLength(2);
      expect(log.messages('warn')).toEqual([]);
    });

    it('ask for a reserve that is too small once per block', async () => {
      await woke();
      scans();
      await addGrant();
      await addGrant(SECOND, SECOND_ACCOUNT);
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      await woke();
      expect([(await grant()).status, (await grant(SECOND)).status]).toEqual(['queued', 'pending']);
      expect(scans()).toEqual(['reserve']);
      await woke();
      expect(scans()).toEqual([]);
      // The next full run asks again.
      time += FULL_PAUSE_MS;
      await woke();
      expect(scans()).toEqual(['reserve', 'live']);
    });
  });

  /** The reserve has three outputs, the largest first, in a block that keeps its transactions when one is spent. */
  const threeOutputs = () => {
    // One block has one coinbase transaction.
    node.unspents = [50, 40, 30].map((amount, n) => reserveOutput(`${n}a`.repeat(32), amount, 1, n === 0));
    const { getblock } = node.handlers;
    const paid = getblock([node.blockHash(1), 2]);
    node.handlers.getblock = (params) => (params[0] === node.blockHash(1) ? paid : getblock(params));
  };
  const second = '00000000-0000-4000-8000-00000000d002';
  const third = '00000000-0000-4000-8000-00000000d003';

  it('signs not even the first grant from a scan once a block came after that scan', async () => {
    await addGrant();
    threeOutputs();
    const { scantxoutset } = node.handlers;
    node.handlers.scantxoutset = (params) => {
      node.handlers.scantxoutset = scantxoutset;
      const answered = scantxoutset(params);
      spendOutside('consolidation', node.unspents.slice(0, 1));
      return answered;
    };
    await run();
    expect(await grant()).toMatchObject({ status: 'pending', txid: null });
    await run();
    expect(await grant()).toMatchObject({ status: 'queued' });
    expect(await inputs()).toEqual([expect.objectContaining({ txid: '1a'.repeat(32) })]);
  });

  describe('the looks at the tip before the grants of one run', () => {
    const NOT_CHECKED = 'waystone grant tip not checked: grants stay pending';
    let time: number;
    /** The calls for the tip of the run: its start, then the looks; and the time each of them got. */
    let limits: number[];
    /** What happens at a look, by its number in the run. */
    let looks: Record<number, () => Promise<never> | void>;
    let looking: () => Promise<unknown>;
    const statuses = async () => [(await grant()).status, (await grant(second)).status, (await grant(third)).status];

    beforeEach(async () => {
      await addGrant();
      await addGrant(second, '00000000-0000-4000-8000-0000000000d2');
      await addGrant(third, '00000000-0000-4000-8000-0000000000d3');
      threeOutputs();
      time = 0;
      const post: PostJson = async (...args) => {
        if (args[2].includes('getblockchaininfo')) {
          limits.push(args[3]);
          await looks[limits.length - 1]?.();
        }
        return postJson(...args);
      };
      const shared = job(RESERVE, { clock: () => time }, undefined, post);
      looking = () => {
        limits = [];
        return shared.run();
      };
    });

    it('have one time together: once it is used up the run signs nothing more, and the next one goes on', async () => {
      const slow = () => void (time += 10_000);
      looks = { 1: slow, 2: slow, 3: slow };
      await looking();
      // The third answer came a millisecond too late. The last call is for the height of the run, which has no live
      // address to scan: it gets what is left of the run.
      expect(limits).toEqual([
        NODE_TIMEOUT_MS,
        LOOK_MS,
        LOOK_MS - 10_000,
        LOOK_MS - 20_000,
        WAYSTONE_RUN_LIMIT_MS - 30_000,
      ]);
      expect(await statuses()).toEqual(['queued', 'queued', 'pending']);
      expect(log.messages('warn')).toEqual([]);
      await knowTxids();
      looks = {};
      await looking();
      expect(await statuses()).toEqual(['queued', 'queued', 'queued']);
    });

    it('sign nothing after an answer to the first one that came too late', async () => {
      looks = { 1: () => void (time += LOOK_MS) };
      expect(await looking()).toEqual({ partial: false });
      expect(await statuses()).toEqual(['pending', 'pending', 'pending']);
      expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([
        expect.objectContaining({ message: NOT_CHECKED, fields: { reason: LOOK_LATE } }),
      ]);
      expect(await owner.query(`SELECT "status" FROM "waystone_node_state"`)).toEqual([{ status: 'ok' }]);
      // In time by one millisecond.
      looks = { 1: () => void (time += LOOK_MS - 1) };
      await looking();
      expect(await statuses()).toEqual(['queued', 'queued', 'queued']);
    });

    it('fail the full runs once a new block kept each of the last ones from signing anything', async () => {
      const block = () => void node.mineTxids([]);
      const before = { looks: { 1: block } };
      const afterOne = { looks: { 2: block } };
      const go = (of: { looks: typeof looks }) => {
        ({ looks } = of);
        return looking();
      };
      for (let runs = 1; runs < STALLED_TRIES; runs++) {
        expect(await go(before)).toEqual({ partial: false });
      }
      expect(await statuses()).toEqual(['pending', 'pending', 'pending']);
      // This run signs one grant before its block comes, so the next ones count anew.
      expect(await go(afterOne)).toEqual({ partial: false });
      expect(await statuses()).toEqual(['queued', 'pending', 'pending']);
      await knowTxids();
      for (let runs = 1; runs < STALLED_TRIES; runs++) {
        expect(await go(before)).toEqual({ partial: false });
      }
      await expect(go(before)).rejects.toThrow(GRANT_TIP_MOVES);
      expect(await statuses()).toEqual([expect.stringMatching(/^(queued|submitted)$/), 'pending', 'pending']);
      // Committed all the same, and the node stays available.
      expect(await owner.query(`SELECT "status", "height" FROM "waystone_node_state"`)).toEqual([
        { status: 'ok', height: node.height },
      ]);
      expect(await go({ looks: {} })).toEqual({ partial: false });
      expect((await statuses()).slice(1)).toEqual(['queued', 'queued']);
    });

    it('fail the full runs as well when the block comes during the scan of the reserve each time', async () => {
      looks = {};
      const { scantxoutset } = node.handlers;
      node.handlers.scantxoutset = (params) => {
        node.mineTxids([]);
        return scantxoutset(params);
      };
      for (let runs = 1; runs < STALLED_TRIES; runs++) {
        expect(await looking()).toEqual({ partial: false });
      }
      await expect(looking()).rejects.toThrow(GRANT_TIP_MOVES);
      expect(await statuses()).toEqual(['pending', 'pending', 'pending']);
      node.handlers.scantxoutset = scantxoutset;
      expect(await looking()).toEqual({ partial: false });
      expect(await statuses()).toEqual(['queued', 'queued', 'queued']);
    });

    it('leave the rest to the next run without a warning when the time ends in a further one', async () => {
      looks = { 1: () => void (time += LOOK_MS - 20), 2: () => new Promise(() => undefined) };
      await looking();
      expect(limits.slice(1, 3)).toEqual([LOOK_MS, 20]);
      expect(await statuses()).toEqual(['queued', 'pending', 'pending']);
      expect(log.messages('warn')).toEqual([]);
    });

    it('keep what was signed when a further one gets no answer, and the next run signs the rest', async () => {
      looks = { 2: () => Promise.reject(new Error('away')) };
      expect(await looking()).toEqual({ partial: false });
      expect(await statuses()).toEqual(['queued', 'pending', 'pending']);
      expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([
        expect.objectContaining({ message: NOT_CHECKED, fields: { reason: 'node unreachable: away' } }),
      ]);
      expect(await owner.query(`SELECT "status" FROM "waystone_node_state"`)).toEqual([{ status: 'ok' }]);
      await knowTxids();
      looks = {};
      await looking();
      expect(await statuses()).toEqual(['queued', 'queued', 'queued']);
    });
  });

  it('signs no further grant of a run once a block came while it wrote the one before', async () => {
    await addGrant();
    await addGrant(second, '00000000-0000-4000-8000-0000000000d2');
    threeOutputs();
    const write = WaystoneGrantStore.prototype.signed;
    const signed = jest.spyOn(WaystoneGrantStore.prototype, 'signed').mockImplementationOnce(async function (
      this: WaystoneGrantStore,
      ...args: Parameters<typeof write>
    ) {
      // The block spends the output the next grant would take.
      spendOutside('consolidation', node.unspents.slice(1, 2));
      return write.apply(this, args);
    });
    try {
      await run();
      expect(signed).toHaveBeenCalledTimes(1);
    } finally {
      signed.mockRestore();
    }
    expect(await grant()).toMatchObject({ status: 'queued' });
    expect(await grant(second)).toMatchObject({ status: 'pending', txid: null });
    await knowTxids();
    await run();
    expect(await grant(second)).toMatchObject({ status: 'queued' });
    expect(await inputs(second)).toEqual([expect.objectContaining({ txid: '2a'.repeat(32) })]);
  });

  describe('a reserve with more outputs than one answer of the node takes', () => {
    const SECOND = '00000000-0000-4000-8000-00000000d002';
    const THIRD = '00000000-0000-4000-8000-00000000d003';
    const FOURTH = '00000000-0000-4000-8000-00000000d004';
    const NOT_READ = 'waystone grant reserve not read: its outputs are more than one answer takes';
    /** The HTTP call of the client with a limit for the answers to a scan: about two outputs. */
    const narrow: PostJson = (port, auth, body, timeoutMs, signal, maxBytes) =>
      postJson(port, auth, body, timeoutMs, signal, body.includes('scantxoutset') ? 1000 : maxBytes);
    const timers = { setTimeout: jest.fn(), clearTimeout: jest.fn() };
    let time: number;
    let trigger: jest.Mock;
    let wake: WaystoneWake;
    let woke: () => Promise<unknown>;
    /** The way of the calls of `woke` to the node, and the stop of its service. */
    let through: PostJson;
    let stopping: AbortController;

    beforeEach(async () => {
      through = narrow;
      stopping = new AbortController();
      await owner.query(`TRUNCATE "sync_job_state"`);
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
        [ACCOUNT, LIVE.address, SCRIPT],
      );
      time = 0;
      timers.setTimeout.mockClear();
      trigger = jest.fn();
      wake = new WaystoneWake(trigger, log, { timers });
      const paced = job(RESERVE, { clock: () => time, scanPauseMs: 0 }, wake, (...args) => through(...args), {
        stop: stopping.signal,
      });
      woke = () => paced.run();
    });

    afterEach(() => wake.stop());

    /** A run that leaves blocks to read, and the reading behind it, which starts the next run. */
    const wokeAndRead = async () => {
      trigger.mockClear();
      await woke();
      await pollUntil(() => trigger.mock.calls.length > 0);
    };

    /** The scans since the last look, each as the one it was for. */
    const scans = () =>
      node.calls
        .splice(0)
        .filter((call) => call.method === 'scantxoutset')
        .map((call) => (JSON.stringify(call.params).includes(SCRIPT) ? 'live' : 'reserve'));

    /** A new pending grant, as wallet-api announces it. */
    const announce = async (id: string) => {
      await addGrant(id, id === GRANT ? ACCOUNT : id.replace('0000d0', '0000e0'));
      wake.work(`grant:${id}`);
    };

    const notRead = () => log.entries.filter((entry) => entry.message === NOT_READ).map((entry) => entry.fields);

    it.each(['prf', 'password'])(
      'signs for %s accounts from the change of its own grants, and asks for the reserve once per full run only',
      async (seedProtection) => {
        protection = seedProtection;
        await owner.query(`UPDATE "wallet_account" SET "seed_protection" = $1`, [protection]);
        node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
        await announce(GRANT);
        await woke();
        const first = await grant();
        expect(first).toMatchObject({ status: 'queued' });
        expect(scans()).toEqual(['reserve', 'live']);
        await knowTxids();
        await woke();
        // The change comes back as RESERVE_OUTPUTS outputs, which no longer fit the answer.
        expect(produce()).toBe(1);
        expect(node.unspents).toHaveLength(RESERVE_OUTPUTS);
        scans();

        // The run of the new block is a full one: it asks for the reserve once, and reads the block for the change after it.
        await announce(SECOND);
        await wokeAndRead();
        expect((await grant()).status).toBe('confirmed');
        expect(await grant(SECOND)).toMatchObject({ status: 'pending' });
        expect(scans()).toEqual(['reserve', 'live']);
        // The reading starts the next run itself, which signs from the change it knows now.
        expect(trigger).toHaveBeenCalledTimes(1);
        await woke();
        expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
        expect(await inputs(SECOND)).toEqual([expect.objectContaining({ txid: first.txid })]);
        expect(scans()).toEqual([]);

        // A short run does not ask again, and takes another output.
        await knowTxids();
        await announce(THIRD);
        await woke();
        expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
        expect(scans()).toEqual([]);
        await knowTxids();
        await woke();
        // The producer mines both, from two outputs the reserve still has.
        expect(produce()).toBe(2);
        await woke();
        expect([(await grant(SECOND)).status, (await grant(THIRD)).status]).toEqual(['confirmed', 'confirmed']);
        scans();

        await announce(FOURTH);
        time += FULL_PAUSE_MS;
        await woke();
        expect(await grant(FOURTH)).toMatchObject({ status: 'queued' });
        expect(scans()).toEqual(['reserve', 'live']);
        expect(notRead()).toEqual(
          Array(4).fill({ reserve: RESERVE.address, knownOutputs: expect.any(Number), pending: 1 }),
        );
        // Each grant took one output of the change and gave one back.
        expect(notRead().map((fields) => fields?.knownOutputs)).toEqual([
          0,
          RESERVE_OUTPUTS,
          RESERVE_OUTPUTS - 1,
          RESERVE_OUTPUTS,
        ]);
        expect(await owner.query(`SELECT "status", "reason" FROM "waystone_node_state"`)).toEqual([
          { status: 'ok', reason: null },
        ]);
      },
    );

    it('without known change leaves the grants pending and fails its full runs, and nothing else waits for it', async () => {
      const coin = { ...reserveOutput('cd'.repeat(32), 0.0001, 60, false), scriptPubKey: SCRIPT };
      node.unspents = [
        ...Array.from({ length: 5 }, (_, n) => reserveOutput('ab'.repeat(32), 0.001, 50, false, n)),
        coin,
      ];
      await announce(GRANT);
      trigger.mockClear();
      await expect(woke()).rejects.toThrow(RESERVE_NOT_READ);
      expect(scans()).toEqual(['reserve', 'live']);
      expect(await grant()).toMatchObject({ status: 'pending', reason: null });
      expect(notRead()).toEqual([{ reserve: RESERVE.address, knownOutputs: 0, pending: 1 }]);
      // The run is committed: the node is available, and the balances are read and current.
      expect(await owner.query(`SELECT "status", "height", "reason" FROM "waystone_node_state"`)).toEqual([
        { status: 'ok', height: 100, reason: null },
      ]);
      expect(await owner.query(`SELECT "txid" FROM "waystone_utxo"`)).toEqual([{ txid: coin.txid }]);
      expect(
        await owner.query(`SELECT "last_error" FROM "sync_job_state" WHERE "job" = $1`, [WAYSTONE_UTXO_STATE]),
      ).toEqual([{ last_error: null }]);
      // It plans no run of its own, neither at once nor after a backoff.
      expect(trigger).not.toHaveBeenCalled();
      expect(timers.setTimeout).not.toHaveBeenCalled();

      // The runs of events do not ask for the reserve, up to the next full one.
      await announce(SECOND);
      time = FULL_PAUSE_MS - 1;
      expect(await woke()).toEqual({ partial: true });
      expect(scans()).toEqual([]);
      time = FULL_PAUSE_MS;
      await expect(woke()).rejects.toThrow(RESERVE_NOT_READ);
      expect(scans()).toEqual(['reserve', 'live']);

      // The operator puts the reserve together: the next full run reads it and signs.
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1), coin];
      time += FULL_PAUSE_MS;
      expect(await woke()).toEqual({ partial: false });
      expect((await grant()).status).toBe('queued');
    });

    /** The first grant is mined, and others paid so much to the reserve that it never fits an answer. Answers its change. */
    const firstMined = async () => {
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      await announce(GRANT);
      await woke();
      await knowTxids();
      await woke();
      expect(produce()).toBe(1);
      const change = [...node.unspents];
      node.unspents.push(...Array.from({ length: 5 }, (_, n) => reserveOutput('ab'.repeat(32), 0.00001, 50, false, n)));
      return change;
    };

    it('never signs from change that a transaction which is no grant has spent, also after a restart', async () => {
      const change = await firstMined();
      spendOutside('consolidation', change.slice(1));
      await announce(SECOND);
      await wokeAndRead();
      await woke();
      // The blocks tell that one output is left, and only that one is spent.
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
      expect(await inputs(SECOND)).toEqual([expect.objectContaining({ txid: change[0].txid, vout: change[0].vout })]);
      expect(notRead().map((fields) => fields?.knownOutputs)).toEqual([0, 1]);

      // A new process knows none of the blocks and reads them again: the grant waits, and its full run fails.
      await knowTxids();
      await addGrant(THIRD, THIRD.replace('0000d0', '0000e0'));
      const restarted = job(RESERVE, { scanPauseMs: 0 }, undefined, narrow);
      await restarted.run();
      await expect(restarted.run()).rejects.toThrow(RESERVE_NOT_READ);
      expect(await grant(THIRD)).toMatchObject({ status: 'pending', txid: null, reason: null });
      expect(notRead().map((fields) => fields?.knownOutputs)).toEqual([0, 1, 0, 0]);

      // The change of the second grant is known once its block is read.
      expect(produce()).toBe(1);
      await restarted.run();
      expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
      expect((await inputs(THIRD)).map((input: { txid: string }) => input.txid)).toEqual([(await grant(SECOND)).txid]);
    });

    /**
     * The first grant is confirmed in block 101, block 102 follows, and nothing knows what they spend. From then on the
     * node answers for the blocks named in `stalled` only after `release`. Answers the change.
     */
    const stalled = new Set<number>();
    let asked: number[];
    let release: () => void;
    const twoUnread = async () => {
      const change = await firstMined();
      node.mineTxids([]);
      await woke();
      const { getblock } = node.handlers;
      const released = new Promise<void>((resolve) => (release = resolve));
      asked = [];
      node.handlers.getblock = async (params) => {
        const height = Number(String(params[0]).slice(-8));
        asked.push(height);
        if (stalled.has(height)) {
          await released;
        }
        return getblock(params);
      };
      return change;
    };
    afterEach(() => stalled.clear());

    it('starts the run of an event before the call for a block behind the last run is over', async () => {
      await twoUnread();
      stalled.add(101);
      const events = new WaystoneWake(() => runner.trigger(WAYSTONE_SHARED_JOB), log, { distanceMs: WAKE_DISTANCE_MS });
      const runner: JobRunner = new JobRunner(
        [job(RESERVE, { scanPauseMs: 0 }, events, narrow)],
        new JobStateStore(db),
        new SyncMetrics(),
        log,
        60_000,
      );
      try {
        await addGrant(SECOND, SECOND.replace('0000d0', '0000e0'));
        runner.start();
        await pollUntil(() => asked.includes(101));
        // The run is long over, and the call would be open for seconds.
        await pause(WAKE_DISTANCE_MS);
        await addGrant(THIRD, THIRD.replace('0000d0', '0000e0'));
        const begun = () => node.calls.filter((call) => call.method === 'getblockchaininfo').length;
        const before = begun();
        events.work(`grant:${THIRD}`);
        await pollUntil(() => begun() > before);
        // The node has not answered, and the call has not come to its own limit, which would be logged.
        expect(log.messages('warn')).not.toContain('waystone grant blocks not read: grants stay pending');
        // That run has ended the reading, and the one behind it goes on below the block that was read.
        await pollUntil(() => asked.filter((height) => height === 101).length > 1);
        expect(asked.filter((height) => height === 102)).toHaveLength(1);
        stalled.clear();
        release();
        await pollUntil(async () => (await grant(THIRD)).status === 'queued');
        expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
        expect(log.messages('warn')).not.toContain('waystone grant blocks not read: grants stay pending');
      } finally {
        events.stop();
        await runner.stop();
      }
    }, 20_000);

    it('takes a spend into account whose block comes while the reading is held up, and reads only what is missing', async () => {
      const change = await twoUnread();
      stalled.add(101);
      await announce(SECOND);
      await woke();
      await pollUntil(() => asked.includes(101));
      // The block of this transaction starts a run, which ends the reading.
      wake.block(spendOutside('consolidation', change.slice(1)));
      await woke();
      expect(await grant(SECOND)).toMatchObject({ status: 'pending', txid: null });
      await pollUntil(() => asked.filter((height) => height === 101).length > 1);
      // Both for the tip and the scan of the run; what 102 and 103 spend is known.
      expect(asked).toEqual([102, 101, 103, 103, 101]);
      trigger.mockClear();
      stalled.clear();
      release();
      await pollUntil(() => trigger.mock.calls.length > 0);
      await woke();
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
      expect(await inputs(SECOND)).toEqual([expect.objectContaining({ txid: change[0].txid, vout: change[0].vout })]);
    });

    it('fails its full runs once every reading was ended by the next run before a block came, and undoes nothing', async () => {
      await twoUnread();
      stalled.add(101);
      await announce(SECOND);
      await woke();
      await pollUntil(() => asked.includes(101));
      // The first reading got a block, so the count begins with the second one.
      for (let readings = 1; readings <= STALLED_TRIES; readings++) {
        time += FULL_PAUSE_MS;
        expect(await woke()).toEqual({ partial: false });
      }
      time += FULL_PAUSE_MS;
      await expect(woke()).rejects.toThrow(`${GRANT_BLOCKS_NOT_READ} (${READ_OVERTAKEN})`);
      expect(await grant(SECOND)).toMatchObject({ status: 'pending', txid: null });
      expect(await owner.query(`SELECT "status", "height", "reason" FROM "waystone_node_state"`)).toEqual([
        { status: 'ok', height: 102, reason: null },
      ]);
      // The node gives the block, and the next full run is a success.
      trigger.mockClear();
      stalled.clear();
      release();
      await pollUntil(() => trigger.mock.calls.length > 0);
      time += FULL_PAUSE_MS;
      expect(await woke()).toEqual({ partial: false });
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
    });

    it('counts the ended readings anew once no grant waits for blocks any more', async () => {
      await twoUnread();
      stalled.add(101);
      await announce(SECOND);
      await woke();
      await pollUntil(() => asked.includes(101));
      for (let readings = 1; readings <= STALLED_TRIES; readings++) {
        time += FULL_PAUSE_MS;
        expect(await woke()).toEqual({ partial: false });
      }
      // The next full run would fail for them (the case above), but nothing waits any more.
      await owner.query(`UPDATE "waystone_grant" SET "status" = 'failed' WHERE "id" = $1`, [SECOND]);
      for (let runs = 0; runs < 2; runs++) {
        time += FULL_PAUSE_MS;
        expect(await woke()).toEqual({ partial: false });
      }
      release();
    });

    it('begins with the shortest pause again when a reading fails after no grant waited for one', async () => {
      await twoUnread();
      node.handlers.getblock = () => {
        throw new MockRpcError('Block not available', -1);
      };
      const pauses = jest.spyOn(wake, 'wakeIn');
      const failed = (readings: number) => pollUntil(() => pauses.mock.calls.length === readings);
      await announce(SECOND);
      await woke();
      await failed(1);
      await woke();
      await failed(2);
      await owner.query(`UPDATE "waystone_grant" SET "status" = 'failed' WHERE "id" = $1`, [SECOND]);
      await woke();
      await announce(THIRD);
      await woke();
      await failed(3);
      expect(pauses.mock.calls).toEqual([[RETRY_MIN_MS], [2 * RETRY_MIN_MS], [RETRY_MIN_MS]]);
    });

    it.each([
      ['keeps', 'a refusal', false, [102, 101, 101]],
      ['drops', 'an answer that contradicts another one', true, [102, 101, 102, 101]],
    ])('%s the blocks it has after %s', async (_does, _case, contradicts, expected) => {
      await twoUnread();
      const { getblock } = node.handlers;
      let broken = false;
      node.handlers.getblock = async (params) => {
        const block = (await getblock(params)) as { height: number };
        if (block.height !== 101 || broken) {
          return block;
        }
        broken = true;
        if (contradicts) {
          return { ...block, height: 100 };
        }
        throw new MockRpcError('too many calls in flight', -32005);
      };
      await announce(SECOND);
      await woke();
      await pollUntil(() => log.messages('warn').includes('waystone grant blocks not read: grants stay pending'));
      await wokeAndRead();
      expect(asked).toEqual(expected);
      await woke();
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
    });

    it.each([
      // A run that did nothing because of the lock says nothing of the job; the other two are runs of their own.
      ['the node is away', 'fails'],
      ['another process has the lock', 'says nothing'],
      ['the limits of the grants are used up', 'fails'],
    ])('still says why the blocks were not read after a run in which %s, which itself %s', async (blocked, outcome) => {
      const notReadYet = `${GRANT_BLOCKS_NOT_READ} (Block not available)`;
      await twoUnread();
      await announce(SECOND);
      const { getblock, getblockchaininfo } = node.handlers;
      node.handlers.getblock = () => {
        throw new MockRpcError('Block not available', -1);
      };
      await woke();
      await pollUntil(() => log.messages('warn').includes('waystone grant blocks not read: grants stay pending'));
      const lock = jest.spyOn(WaystoneSharedStore.prototype, 'tryLock');
      const signed = jest.spyOn(WaystoneGrantStore.prototype, 'signedWithin');
      try {
        if (blocked === 'the node is away') {
          node.handlers.getblockchaininfo = () => {
            throw new Error('crash');
          };
        } else if (blocked === 'another process has the lock') {
          lock.mockResolvedValueOnce(false);
        } else {
          signed.mockResolvedValueOnce(GRANTS_PER_HOUR);
        }
        time += FULL_PAUSE_MS;
        const ended = woke();
        await (outcome === 'fails'
          ? expect(ended).rejects.toThrow(notReadYet)
          : expect(ended).resolves.toEqual({ partial: true }));
      } finally {
        lock.mockRestore();
        signed.mockRestore();
      }
      node.handlers.getblockchaininfo = getblockchaininfo;
      time += FULL_PAUSE_MS;
      await expect(woke()).rejects.toThrow(notReadYet);
      // No grant waits any more: nothing is left to say.
      await owner.query(`UPDATE "waystone_grant" SET "status" = 'failed' WHERE "id" = $1`, [SECOND]);
      time += FULL_PAUSE_MS;
      expect(await woke()).toEqual({ partial: false });
      node.handlers.getblock = getblock;
    });

    it('after a reorg uses no change of a grant whose block left the chain, and proves the rest along the new chain', async () => {
      const change = await changeProven();
      await woke();
      const [spent] = await inputs(SECOND);
      await knowTxids();
      await woke();
      expect(produce()).toBe(1);
      const free = change.filter(({ vout }) => vout !== spent.vout);
      spendOutside('on the old chain', free.slice(0, 1));
      await woke();
      const second = await grant(SECOND);
      expect(second).toMatchObject({ status: 'confirmed', height: 102 });

      // Both blocks leave. On the new chain the output the old one spent is the only one left of the first grant's change.
      node.invalidate(102);
      node.unspents = node.unspents.filter(({ height }) => height < 102);
      spendOutside('on the new chain', free.slice(1));
      await announce(THIRD);
      node.calls.length = 0;
      await woke();
      expect(await grant(SECOND)).toMatchObject({ status: 'queued', txid: second.txid, block_hash: null });
      expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
      expect(await inputs(THIRD)).toEqual([expect.objectContaining({ txid: free[0].txid, vout: free[0].vout })]);
      // The block of that change is below the fork and was known, so the run needed no reading.
      expect(node.calls.filter((call) => call.method === 'getblock').map(({ params }) => params[0])).not.toContain(
        node.blockHash(101),
      );
    });

    it('forgets the blocks with a run that rolls back, also those of a reading it ended', async () => {
      await twoUnread();
      stalled.add(101);
      await announce(SECOND);
      await woke();
      await pollUntil(() => asked.includes(101));
      const spy = jest.spyOn(WaystoneSharedStore.prototype, 'nodeUsable').mockRejectedValueOnce(new Error('broken'));
      try {
        await expect(woke()).rejects.toThrow('broken');
      } finally {
        spy.mockRestore();
      }
      stalled.clear();
      release();
      asked.length = 0;
      await wokeAndRead();
      expect(asked).toEqual([102, 101]);
      await woke();
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
    });

    it('begins a run only once the reading behind the last one has ended', async () => {
      await twoUnread();
      await addGrant(SECOND, SECOND.replace('0000d0', '0000e0'));
      let close: () => void = () => undefined;
      const closed = new Promise<void>((resolve) => (close = resolve));
      const events = new WaystoneWake(() => undefined, log, { timers });
      const shared = job(RESERVE, { scanPauseMs: 0 }, events, narrow);
      const read = jest.spyOn(ChainSpends.prototype, 'read').mockReturnValueOnce(closed);
      try {
        await shared.run();
        expect(read).toHaveBeenCalledTimes(1);
        const before = node.calls.length;
        const next = shared.run();
        await pause(50);
        expect(node.calls).toHaveLength(before);
        close();
        await next;
        expect(node.calls.length).toBeGreaterThan(before);
      } finally {
        read.mockRestore();
      }
    });

    it('begins the next run while the login file does not answer for the reading behind the last one', async () => {
      await twoUnread();
      await addGrant(SECOND, SECOND.replace('0000d0', '0000e0'));
      const order: string[] = [];
      let held = false;
      let arrive: (login: string) => void = () => undefined;
      /** From the last call of the first run on, one read of the file hangs: that of the reading. */
      const cookie = () => {
        if (!held) {
          return Promise.resolve(MOCK_COOKIE);
        }
        held = false;
        order.push('file asked');
        return new Promise<string>((resolve) => (arrive = resolve));
      };
      const post: PostJson = async (...args) => {
        if (args[2].includes('getblockchaininfo')) {
          order.push('tip asked');
        }
        const answer = await narrow(...args);
        held = order.length === 2 && args[2].includes(SCRIPT);
        return answer;
      };
      const events = new WaystoneWake(() => undefined, log, { timers });
      const shared = job(RESERVE, { scanPauseMs: 0 }, events, post, { cookie });
      await shared.run();
      // The start of the run and the look at the tip before it signs, then the reading.
      expect(order).toEqual(['tip asked', 'tip asked', 'file asked']);
      const next = shared.run();
      // Up to its first call to the node a run waits for nothing but the end of the reading.
      await pause(0);
      order.push('file read');
      arrive(MOCK_COOKIE);
      await next;
      expect(order.slice(3, 5)).toEqual(['tip asked', 'file read']);
      expect(log.messages('warn')).not.toContain('waystone grant blocks not read: grants stay pending');
    });

    it('ends the reading with the stop of the service, and gives each of its blocks a time of its own', async () => {
      await twoUnread();
      stalled.add(101);
      await addGrant(SECOND, SECOND.replace('0000d0', '0000e0'));
      const stop = new AbortController();
      const limits: number[] = [];
      let ended = 0;
      const post: PostJson = async (port, auth, body, timeoutMs, signal, maxBytes) => {
        if (body.includes('"getblock"')) {
          limits.push(timeoutMs);
        }
        try {
          return await narrow(port, auth, body, timeoutMs, signal, maxBytes);
        } catch (error) {
          ended += body.includes('"getblock"') ? 1 : 0;
          throw error;
        }
      };
      const started = jest.fn();
      const events = new WaystoneWake(started, log, { timers });
      await job(RESERVE, { scanPauseMs: 0 }, events, post, { stop: stop.signal }).run();
      await pollUntil(() => asked.includes(101));
      expect(limits).toEqual([READ_BLOCK_MS, READ_BLOCK_MS]);
      timers.setTimeout.mockClear();
      stop.abort();
      await pollUntil(() => ended === 1);
      await pause(20);
      // It is no failure, and it starts and plans nothing.
      expect(log.messages('warn')).not.toContain('waystone grant blocks not read: grants stay pending');
      expect(started).not.toHaveBeenCalled();
      expect(timers.setTimeout).not.toHaveBeenCalled();
    });

    it('commits a confirmation before it reads a block for the change', async () => {
      await firstMined();
      await announce(SECOND);
      const { getblock } = node.handlers;
      /** The status of the first grant another connection sees while the node is asked for a block. */
      const seen: string[] = [];
      node.handlers.getblock = async (params) => {
        seen.push((await grant()).status);
        return getblock(params);
      };
      await wokeAndRead();
      // The block is read for the tip and for the scan, which confirms by it, and only after the commit for its spends.
      expect(seen).toEqual(['queued', 'queued', 'confirmed']);
    });

    /** The change is known and proven, and a second grant waits for the next run, a full one. Answers the change. */
    const changeProven = async () => {
      const change = await firstMined();
      await announce(SECOND);
      await wokeAndRead();
      expect(await grant(SECOND)).toMatchObject({ status: 'pending' });
      time += FULL_PAUSE_MS;
      return change;
    };

    it.each(['getblockchaininfo', 'scantxoutset'])(
      'signs nothing when a block that spends the change comes during the run, right after its first %s',
      async (method) => {
        const change = await changeProven();
        const answer = node.handlers[method];
        node.handlers[method] = (params) => {
          const answered = answer(params);
          node.handlers[method] = answer;
          spendOutside('consolidation', change.slice(1));
          return answered;
        };
        trigger.mockClear();
        await woke();
        expect(await grant(SECOND)).toMatchObject({ status: 'pending', txid: null });
        expect(await inputs(SECOND)).toEqual([]);
        // The next run follows at once, reads that block and takes the one output it left.
        expect(trigger).toHaveBeenCalledTimes(1);
        await woke();
        expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
        expect(await inputs(SECOND)).toEqual([expect.objectContaining({ txid: change[0].txid, vout: change[0].vout })]);
      },
    );

    it('signs no further grant from change once a block came while the run wrote the one before', async () => {
      const change = await changeProven();
      await announce(THIRD);
      const kept = change[change.length - 1];
      const write = WaystoneGrantStore.prototype.signed;
      const signed = jest.spyOn(WaystoneGrantStore.prototype, 'signed').mockImplementationOnce(async function (
        this: WaystoneGrantStore,
        ...args: Parameters<typeof write>
      ) {
        const [taken] = args[3];
        spendOutside(
          'consolidation',
          change.filter(({ vout }) => vout !== taken.vout && vout !== kept.vout),
        );
        return write.apply(this, args);
      });
      try {
        await woke();
        expect(signed).toHaveBeenCalledTimes(1);
      } finally {
        signed.mockRestore();
      }
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
      expect(await grant(THIRD)).toMatchObject({ status: 'pending', txid: null });
      await knowTxids();
      await woke();
      expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
      expect(await inputs(THIRD)).toEqual([expect.objectContaining({ txid: kept.txid, vout: kept.vout })]);
    });

    /**
     * The next run confirms the second grant and has the change for the third. From then on `look` answers the calls for
     * the tip before a run signs.
     */
    const confirmingWith = async (look: PostJson): Promise<void> => {
      await changeProven();
      await woke();
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
      await knowTxids();
      await woke();
      expect(produce()).toBe(1);
      await announce(THIRD);
      through = (...args) => (args[3] === LOOK_MS ? look(...args) : narrow(...args));
      timers.setTimeout.mockClear();
      trigger.mockClear();
      node.calls.length = 0;
    };
    const NOT_CHECKED = 'waystone grant tip not checked: grants stay pending';
    const reasonsOf = (message: string) =>
      log.entries.filter((entry) => entry.message === message).map((entry) => entry.fields?.reason);
    const nodeState = () => owner.query(`SELECT "status", "reason" FROM "waystone_node_state"`);

    it('gives the look at the tip after the proof a time of its own, and commits a confirmation without its answer', async () => {
      await confirmingWith(narrow);
      const limits: number[] = [];
      let asked = 0;
      const post: PostJson = (...args) => {
        if (args[2].includes('getblockchaininfo') && ++asked === 2) {
          limits.push(args[3]);
          if (args[3] <= TIP_CHECK_MS) {
            return new Promise(() => undefined);
          }
          // Without a limit of its own the answer would come, and the grant would be signed.
        }
        return narrow(...args);
      };
      await job(RESERVE, { scanPauseMs: 0, tipCheckMs: undefined }, undefined, post).run();
      expect(limits).toEqual([TIP_CHECK_MS]);
      expect(await grant(SECOND)).toMatchObject({ status: 'confirmed' });
      expect(await grant(THIRD)).toMatchObject({ status: 'pending', txid: null });
      expect(reasonsOf(NOT_CHECKED)).toEqual(['node unreachable: the node did not answer in time']);
    });

    it.each([
      ['does not answer', () => Promise.reject(new Error('away')), 'node unreachable: away'],
      [
        'refuses',
        async () => ({
          status: 500,
          body: JSON.stringify({ result: null, error: { code: -32005, message: 'busy' }, id: node.calls.length }),
        }),
        expect.any(String),
      ],
    ] as [string, PostJson, string][])(
      'commits and signs nothing when the node %s at the look at the tip, and fails its full runs once that lasts',
      async (_case, look, reason) => {
        let ids = 0;
        await confirmingWith(async (...args) => {
          const answer = await look(...args);
          ids = JSON.parse(args[2]).id;
          return { ...answer, body: JSON.stringify({ ...JSON.parse(answer.body), id: ids }) };
        });
        await woke();
        expect(await grant(SECOND)).toMatchObject({ status: 'confirmed' });
        expect(timers.setTimeout).toHaveBeenCalledWith(expect.any(Function), RETRY_MIN_MS);
        for (let looks = 2; looks < STALLED_TRIES; looks++) {
          time += FULL_PAUSE_MS;
          expect(await woke()).toEqual({ partial: false });
        }
        time += FULL_PAUSE_MS;
        await expect(woke()).rejects.toThrow(GRANT_TIP_NOT_CHECKED);
        expect(reasonsOf(NOT_CHECKED)).toEqual(Array(STALLED_TRIES).fill(reason));
        // Nothing is undone, and the node stays available.
        expect(await nodeState()).toEqual([{ status: 'ok', reason: null }]);
        expect(await grant(SECOND)).toMatchObject({ status: 'confirmed' });
        expect(await grant(THIRD)).toMatchObject({ status: 'pending', txid: null });
        // A short run does not say it, as no state of the job.
        expect(await woke()).toEqual({ partial: true });
        // The next answer ends it.
        through = narrow;
        time += FULL_PAUSE_MS;
        expect(await woke()).toEqual({ partial: false });
        expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
      },
    );

    it('counts the looks without an answer anew once no grant waits for the tip any more', async () => {
      await confirmingWith(() => Promise.reject(new Error('away')));
      await woke();
      for (let looks = 2; looks < STALLED_TRIES; looks++) {
        time += FULL_PAUSE_MS;
        await woke();
      }
      time += FULL_PAUSE_MS;
      await expect(woke()).rejects.toThrow(GRANT_TIP_NOT_CHECKED);
      await owner.query(`UPDATE "waystone_grant" SET "status" = 'failed' WHERE "id" = $1`, [THIRD]);
      for (let runs = 0; runs < 2; runs++) {
        time += FULL_PAUSE_MS;
        expect(await woke()).toEqual({ partial: false });
      }
    });

    it('keeps nothing of a run whose look at the tip contradicts it, like any other contradiction of the node', async () => {
      await confirmingWith(async (...args) => {
        const answer = await narrow(...args);
        return { ...answer, body: answer.body.replace(/"blocks":(\d+)/, '"blocks":1') };
      });
      await woke();
      expect(await nodeState()).toEqual([
        {
          status: 'unavailable',
          reason: expect.stringMatching(/^the node names the block [0-9a-f]{64} at two heights$/),
        },
      ]);
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
      expect(await grant(THIRD)).toMatchObject({ status: 'pending', txid: null });
      expect(log.messages('warn')).not.toContain(NOT_CHECKED);
      // The next one does the same work again, with the blocks read anew.
      through = narrow;
      time += FULL_PAUSE_MS;
      await wokeAndRead();
      expect(await grant(SECOND)).toMatchObject({ status: 'confirmed' });
      await woke();
      expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
      expect(await nodeState()).toEqual([{ status: 'ok', reason: null }]);
    });

    it('commits a confirmation and reads no block when the look at the tip after the proof meets an unknown one', async () => {
      await confirmingWith((...args) => {
        node.mineTxids([]);
        node.calls.push({ method: 'another tip', params: [] });
        return narrow(...args);
      });
      await woke();
      expect(await grant(SECOND)).toMatchObject({ status: 'confirmed' });
      expect(await grant(THIRD)).toMatchObject({ status: 'pending', txid: null });
      // The next step of the run follows, the scan of the live addresses.
      const methods = node.methods();
      expect(methods.slice(methods.indexOf('another tip') + 1).slice(0, 2)).toEqual([
        'getblockchaininfo',
        'scantxoutset',
      ]);
      expect(log.messages('warn')).not.toContain(NOT_CHECKED);
      expect(trigger).toHaveBeenCalledTimes(1);
      through = narrow;
      await woke();
      expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
    });

    it('ends with the stop of the service at the look at the tip after the proof, and keeps nothing', async () => {
      await confirmingWith(() => {
        stopping.abort();
        return Promise.reject(new Error('the call was ended'));
      });
      await woke();
      expect(log.messages('info')).toContain('waystone run ended by the stop of the service');
      expect(log.messages('warn')).not.toContain(NOT_CHECKED);
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
      expect(await grant(THIRD)).toMatchObject({ status: 'pending' });
      // The stop is no missed scan: it makes no balance old.
      expect(
        await owner.query(`SELECT "last_error" FROM "sync_job_state" WHERE "job" = $1`, [WAYSTONE_UTXO_STATE]),
      ).toEqual([{ last_error: null }]);
    });

    it('takes a block into account that spends the change while the blocks are read behind a run', async () => {
      const change = await firstMined();
      await woke();
      await announce(SECOND);
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => {
        node.handlers.getblock = getblock;
        spendOutside('consolidation', change.slice(1));
        return getblock(params);
      };
      await wokeAndRead();
      expect(await grant(SECOND)).toMatchObject({ status: 'pending', txid: null });
      await woke();
      expect(await inputs(SECOND)).toEqual([expect.objectContaining({ txid: change[0].txid, vout: change[0].vout })]);
    });

    it.each([
      ['refuses a block', new MockRpcError('Block not available', -1), 'Block not available'],
      ['is away', new Error('no answer'), 'node answered HTTP 500 without JSON'],
    ])('keeps the run when the node %s behind it, and tries again after the backoff', async (_case, error, reason) => {
      await firstMined();
      await announce(SECOND);
      const { getblock } = node.handlers;
      node.handlers.getblock = async (params) => {
        // The calls of the run itself come before its commit.
        if ((await grant()).status === 'confirmed') {
          throw error;
        }
        return getblock(params);
      };
      const warned = () =>
        log.entries
          .filter((entry) => entry.message === 'waystone grant blocks not read: grants stay pending')
          .map((entry) => entry.fields?.reason);
      timers.setTimeout.mockClear();
      trigger.mockClear();
      await woke();
      await pollUntil(() => warned().length === 1);
      expect((await grant()).status).toBe('confirmed');
      expect(await grant(SECOND)).toMatchObject({ status: 'pending' });
      expect(await owner.query(`SELECT "status", "height", "reason" FROM "waystone_node_state"`)).toEqual([
        { status: 'ok', height: 101, reason: null },
      ]);
      expect(trigger).not.toHaveBeenCalled();
      expect(timers.setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([RETRY_MIN_MS]);
      // While that lasts a full run fails with the reason of the node, and the pause grows.
      time += FULL_PAUSE_MS;
      await expect(woke()).rejects.toThrow(`${GRANT_BLOCKS_NOT_READ} (${reason})`);
      await pollUntil(() => warned().length === 2);
      expect(warned()).toEqual([reason, reason]);
      expect(timers.setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([RETRY_MIN_MS, 2 * RETRY_MIN_MS]);
      node.handlers.getblock = getblock;
      await wokeAndRead();
      time += FULL_PAUSE_MS;
      expect(await woke()).toEqual({ partial: false });
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
    });

    it('logs and tries again after an error behind its run that is none of the node, and keeps what was committed', async () => {
      await firstMined();
      await announce(SECOND);
      const spy = jest.spyOn(ChainSpends.prototype, 'read').mockRejectedValueOnce(new Error('broken'));
      try {
        await woke();
      } finally {
        spy.mockRestore();
      }
      await pollUntil(() => log.messages('warn').includes('waystone grant blocks not read: grants stay pending'));
      expect((await grant()).status).toBe('confirmed');
      expect(timers.setTimeout).toHaveBeenCalledWith(expect.any(Function), RETRY_MIN_MS);
    });

    it('keeps what the blocks spend only while the reserve does not fit an answer', async () => {
      const take = jest.spyOn(ChainSpends.prototype, 'take');
      const forget = jest.spyOn(ChainSpends.prototype, 'forget');
      try {
        await changeProven();
        // So far every scan fit when its run read the blocks.
        expect(take).not.toHaveBeenCalled();
        await woke();
        expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
        node.mineTxids([]);
        await woke();
        expect(take).toHaveBeenCalledTimes(1);
        // The operator puts the reserve together.
        node.unspents = [reserveOutput('cc'.repeat(32), 50, 102, false)];
        await announce(THIRD);
        time += FULL_PAUSE_MS;
        forget.mockClear();
        await woke();
        expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
        expect(forget).toHaveBeenCalledTimes(1);
        node.mineTxids([]);
        await woke();
        expect(take).toHaveBeenCalledTimes(1);
      } finally {
        take.mockRestore();
        forget.mockRestore();
      }
    });

    it('reads the blocks since its change once, and leaves the grant pending when more of them came than are kept', async () => {
      await firstMined();
      node.height += WALK_BLOCKS + 100;
      const scannedTo = async () =>
        (await owner.query(`SELECT max("height") AS "height" FROM "waystone_chain_block"`))[0].height;
      for (let runs = 0; runs < 10 && (await scannedTo()) < node.height; runs++) {
        await woke();
      }
      expect(await scannedTo()).toBe(node.height);
      await addGrant(SECOND, SECOND.replace('0000d0', '0000e0'));
      const blocks = () =>
        node.calls
          .splice(0)
          .filter((call) => call.method === 'getblock')
          .map((call) => call.params[0]);
      blocks();
      // A new process knows none of the blocks: WALK_BLOCKS of them are read at once, and 20 more reach what it keeps.
      const bounds = { scanPauseMs: 0, spendsLimit: WALK_BLOCKS + 20, clock: () => 0 };
      const restarted = job(RESERVE, bounds, undefined, narrow);
      await restarted.run();
      const first = blocks();
      expect(first).toHaveLength(WALK_BLOCKS);
      await restarted.run();
      const second = blocks();
      expect(second).toHaveLength(20);
      await expect(restarted.run()).rejects.toThrow(RESERVE_NOT_READ);
      // Its bounds are reached: the change stays unknown, and no block is read again for it.
      await expect(restarted.run()).rejects.toThrow(RESERVE_NOT_READ);
      expect(blocks()).toEqual([]);
      expect(new Set([...first, ...second]).size).toBe(first.length + second.length);
      expect(notRead().map((fields) => fields?.knownOutputs)).toEqual([0, 0, 0, 0]);
      expect(await grant(SECOND)).toMatchObject({ status: 'pending', txid: null, reason: null });

      // The operator puts the reserve together, and the grant is signed.
      node.unspents = [reserveOutput('cc'.repeat(32), 50, 110, false)];
      await restarted.run();
      expect(await grant(SECOND)).toMatchObject({ status: 'queued' });
    });

    it('fails a grant whose output was spent in a block after its signing, and never signs it again', async () => {
      await firstMined();
      await announce(SECOND);
      await wokeAndRead();
      await woke();
      const signed = await grant(SECOND);
      await knowTxids();
      queue.reject.set(signed.signed_tx, 'bad-txns-inputs-missingorspent');
      spendOutside('consolidation', await inputs(SECOND));
      await woke();
      await woke();
      const failed = { status: 'failed', txid: signed.txid, reason: 'bad-txns-inputs-missingorspent' };
      expect(await grant(SECOND)).toMatchObject(failed);
      // Another grant takes other change.
      await announce(THIRD);
      await woke();
      expect(await grant(THIRD)).toMatchObject({ status: 'queued' });
      expect(await grant(SECOND)).toMatchObject(failed);
      const [spent] = await inputs(SECOND);
      expect(await inputs(THIRD)).not.toContainEqual(spent);
      expect(new Set(queue.submitted()).has(signed.signed_tx)).toBe(true);
    });

    it('knows as its change only what no confirmed grant spent and no failed one named', async () => {
      const store = new WaystoneGrantStore(db);
      for (const id of [GRANT, SECOND, THIRD]) {
        await addGrant(id, id === GRANT ? ACCOUNT : id.replace('0000d0', '0000e0'));
      }
      const record = (id: string, status: string, txid: string, hex: string, height: number | null) =>
        owner.query(
          `UPDATE "waystone_grant" SET "status" = $2, "txid" = $3, "signed_tx" = $4, "height" = $5, "block_hash" = $6
            WHERE "id" = $1`,
          [id, status, txid, hex, height, height === null ? null : node.blockHash(height)],
        );
      // 89,000 sats of change in three parts, the outputs 1 to 3.
      const first = RESERVE.sign([{ txid: 'aa'.repeat(32), vout: 0, amountSats: 100_000 }], SCRIPT, 3);
      const second = RESERVE.sign([{ txid: first.txid, vout: 1, amountSats: 29_668 }], scriptOf(SECOND));
      const third = RESERVE.sign([{ txid: first.txid, vout: 2, amountSats: 29_666 }], scriptOf(THIRD));
      await record(GRANT, 'confirmed', first.txid, first.hex, 99);
      await record(SECOND, 'queued', second.txid, second.hex, null);
      await record(THIRD, 'failed', third.txid, third.hex, null);
      await owner.query(
        `INSERT INTO "waystone_grant_input" ("grant_id", "txid", "vout", "amount_sats")
         VALUES ($1, $4, 0, 100000), ($2, $5, 1, 29668), ($3, $5, 2, 29666)`,
        [GRANT, SECOND, THIRD, 'aa'.repeat(32), first.txid],
      );
      const free = { txid: first.txid, vout: 3, amountSats: 29_666, height: 99, held: false };
      expect(await store.ownChange(RESERVE)).toEqual([{ ...free, vout: 1, amountSats: 29_668, held: true }, free]);
      // Once the second one is in a block its change is known as well, and the output it spent is gone.
      await record(SECOND, 'confirmed', second.txid, second.hex, 100);
      expect(await store.ownChange(RESERVE)).toEqual([
        { txid: second.txid, vout: 1, amountSats: 18_668, height: 100, held: false },
        free,
      ]);
      // The chain of an earlier generation has other outputs.
      await owner.query(`UPDATE "waystone_grant" SET "rules_version" = 2`);
      expect(await store.ownChange(RESERVE)).toEqual([]);
    });
  });

  it('leaves grants pending while the reserve is immature or too small, and says so', async () => {
    await addGrant();
    // A coinbase with 99 confirmations (node at 100), and a confirmed output below 11000 sats.
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 2), reserveOutput('bb'.repeat(32), 0.0001, 50, false)];
    await run();
    expect(await grant()).toMatchObject({ status: 'pending' });
    expect(log.messages('warn')).toEqual(['waystone grant reserve low: grants stay pending']);
    expect(log.entries.at(-1)?.fields).toMatchObject({ reserve: RESERVE.address, spendableSats: 10_000, pending: 1 });
    // One block later the coinbase is mature (100 confirmations).
    node.mineTxids([]);
    await run();
    expect(await grant()).toMatchObject({ status: 'queued' });
    expect(await inputs()).toEqual([{ txid: 'aa'.repeat(32), vout: 0, amount_sats: '5000000000' }]);
  });

  it('spends at most 8 reserve outputs per grant and leaves it pending when 8 are not enough', async () => {
    await addGrant();
    // Nine outputs of 1000 sats of one transaction: 9000 in all, 8000 in the most one grant may spend, both below 11000.
    node.unspents = Array.from({ length: 9 }, (_, n) => reserveOutput('ab'.repeat(32), 0.00001, 50, false, 8 - n));
    await run();
    expect(await grant()).toMatchObject({ status: 'pending' });
    expect(log.entries.at(-1)?.fields).toMatchObject({ spendableSats: 9000, pending: 1 });
  });

  it('puts change below the minimum into the fee, and spends several small outputs largest first', async () => {
    await addGrant();
    node.unspents = [
      reserveOutput('aa'.repeat(32), 0.00006, 50, false),
      reserveOutput('bb'.repeat(32), 0.00005, 50, false),
      reserveOutput('cc'.repeat(32), 0.00001, 50, false),
    ];
    await run();
    const signed = await grant();
    // 6000 + 5000 = 11000 = amount and fee: no change at all.
    expect(signed.fee_sats).toBe(String(GRANT_FEE_SATS));
    expect((await inputs()).map((row: { txid: string }) => row.txid)).toEqual(['aa'.repeat(32), 'bb'.repeat(32)]);
    const tx = btc.Transaction.fromRaw(fromHex(signed.signed_tx), { allowUnknownOutputs: true });
    expect(tx.outputsLength).toBe(1);
    // A rest below the minimum change goes to the fee; the recipient still gets exactly 10000.
    const small = RESERVE.sign(
      [{ txid: 'dd'.repeat(32), vout: 0, amountSats: 11_000 + GRANT_MIN_CHANGE_SATS - 1 }],
      SCRIPT,
    );
    expect([small.changeSats, small.feeSats]).toEqual([0, GRANT_FEE_SATS + GRANT_MIN_CHANGE_SATS - 1]);
    expect(() => RESERVE.sign([], SCRIPT)).toThrow('the reserve outputs do not cover the grant and its fee');
  });

  it('never spends a reserve output a queued or confirmed grant holds, and frees those of a refused grant', async () => {
    const second = '00000000-0000-4000-8000-00000000d002';
    await addGrant();
    await addGrant(second, '00000000-0000-4000-8000-0000000000d2');
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    await run();
    expect([(await grant()).status, (await grant(second)).status]).toEqual(['queued', 'pending']);
    expect(log.messages('warn')).toEqual(['waystone grant reserve low: grants stay pending']);
    // The scan still shows the output (the grant is not in a block yet): it stays held.
    const first = await grant();
    queue.reject.set(first.signed_tx, 'bad-txns-inputs-missingorspent');
    knowTxid(first);
    await run();
    // The producer refused the first one for good: failed, never signed again, its output free for the second in the same
    // run, because nothing else would start one for it.
    expect(await grant()).toMatchObject({
      status: 'failed',
      reason: 'bad-txns-inputs-missingorspent',
      txid: first.txid,
    });
    expect(log.messages('warn')).toContain('waystone grant refused by the block producer: failed, never paid again');
    expect(await grant(second)).toMatchObject({ status: 'queued' });
    expect(await inputs(second)).toEqual([{ txid: 'aa'.repeat(32), vout: 0, amount_sats: '5000000000' }]);
    expect(await grant()).toMatchObject({ status: 'failed' });
  });

  it('confirms a refused grant once a block of the best chain holds it, and holds its reserve output again', async () => {
    await addGrant();
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    await run();
    const signed = await grant();
    queue.reject.set(signed.signed_tx, 'bad-txns-inputs-missingorspent');
    knowTxid(signed);
    await run();
    const locked = () => new WaystoneGrantStore(owner.manager).lockedOutpoints();
    expect([(await grant()).status, await locked()]).toEqual(['failed', new Set()]);
    const hash = node.mineTxids([signed.txid]);
    await run();
    expect(await grant()).toMatchObject({ status: 'confirmed', reason: null, block_hash: hash, height: 101 });
    expect(await locked()).toEqual(new Set([`${'aa'.repeat(32)}:0`]));
  });

  describe('a burst of registrations', () => {
    /** `count` pending grants, each of an account of its own; answers their ids. */
    const addGrants = async (count: number): Promise<string[]> => {
      const ids = Array.from(
        { length: count },
        (_, n) => `00000000-0000-4000-8000-00000000c${`${n}`.padStart(3, '0')}`,
      );
      for (const [n, id] of ids.entries()) {
        await addGrant(id, `00000000-0000-4000-8000-0000000c0${`${n}`.padStart(3, '0')}`);
      }
      return ids;
    };
    const statuses = async (ids: string[]) => Promise.all(ids.map(async (id) => (await grant(id)).status));

    it(`fills the blocks with ${GRANTS_OPEN} grants each from a reserve of one output: none lost, none paid twice`, async () => {
      const ids = await addGrants(2 * GRANTS_OPEN + 3);
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      const mined: number[] = [];
      for (let block = 0; block < 4; block++) {
        // Three runs per block.
        for (let n = 0; n < 3; n++) {
          await run();
          await knowTxids();
          // The rest waits as pending, with nothing that looks like an error.
          const open = (await statuses(ids)).filter((status) => status !== 'confirmed');
          expect(open.filter((status) => status === 'queued').length).toBeLessThanOrEqual(GRANTS_OPEN);
          expect(new Set([...open, 'pending', 'queued'])).toEqual(new Set(['pending', 'queued']));
        }
        mined.push(produce());
      }
      // The first grant splits the one output, so from the second block on the reserve has one for every open grant.
      expect(mined).toEqual([1, GRANTS_OPEN, GRANTS_OPEN, 2]);
      await run();
      expect(await statuses(ids)).toEqual(ids.map(() => 'confirmed'));
      expect(queue.submitted()).toHaveLength(ids.length);
      expect(recipients().sort()).toEqual(ids.map(scriptOf).sort());
      expect(node.unspents).toHaveLength(RESERVE_OUTPUTS);
      expect(Math.round(node.unspents.reduce((sum, output) => sum + output.amount * 1e8, 0))).toBe(
        5_000_000_000 - ids.length * (GRANT_AMOUNT_SATS + GRANT_FEE_SATS),
      );
    });

    it(`one event signs and hands out ${GRANTS_OPEN} grants with no interval between, then stops at that limit`, async () => {
      const ids = await addGrants(GRANTS_OPEN + 3);
      node.unspents = Array.from({ length: GRANTS_OPEN }, (_, n) => reserveOutput(`${n}`.repeat(64), 1, 1, false));
      let woken = true;
      const woke = job(RESERVE, undefined, new WaystoneWake(() => (woken = true), log));
      const signedAfter: number[] = [];
      // Every run here is one the event or the run before it asked for, never one of the interval.
      while (woken) {
        woken = false;
        await woke.run();
        await knowTxids();
        signedAfter.push((await statuses(ids)).filter((status) => status === 'queued').length);
      }
      expect(signedAfter).toEqual([GRANT_SIGN_BATCH, GRANTS_OPEN, GRANTS_OPEN]);
      expect(queue.submitted()).toHaveLength(GRANTS_OPEN);
      expect(log.messages('warn')).toEqual([]);
      // A grant nobody announced is found by the interval, and logged as a failure of the event path.
      await addGrant();
      await woke.run();
      expect(log.messages('warn')).toEqual(['waystone event path failed: the interval found what no event announced']);
      expect(woken).toBe(false);
    });

    it('signs the next grant in the run of a block in which the producer says it refused an open one', async () => {
      const ids = await addGrants(GRANTS_OPEN + 1);
      node.unspents = Array.from({ length: GRANTS_OPEN }, (_, n) => reserveOutput(`${n}`.repeat(64), 1, 1, false));
      let woken = true;
      const wake = new WaystoneWake(() => (woken = true), log);
      const woke = job(RESERVE, undefined, wake);
      // Only the runs an event or the run before asked for, never one of the interval.
      const settle = async () => {
        while (woken) {
          woken = false;
          await woke.run();
          await knowTxids();
        }
      };
      try {
        await settle();
        expect((await statuses(ids)).filter((status) => status === 'queued')).toHaveLength(GRANTS_OPEN);
        const [refused] = queue.entries.values();
        Object.assign(refused, { status: 'rejected', reason: 'bad-txns-inputs-missingorspent' });
        wake.block(node.mineTxids([]));
        await settle();
        expect((await statuses(ids)).sort()).toEqual(['failed', ...Array(GRANTS_OPEN).fill('queued')]);
        expect(queue.submitted()).toHaveLength(GRANTS_OPEN + 1);
      } finally {
        wake.stop();
      }
    });

    it('pays each grant once when a run ends at its time limit after signing and handing out, and the node restarts', async () => {
      const third = '00000000-0000-4000-8000-00000000c002';
      const ids = [...(await addGrants(2)), third];
      node.unspents = [
        reserveOutput('aa'.repeat(32), 50, 1),
        reserveOutput('bb'.repeat(32), 50, 1, false),
        reserveOutput('cc'.repeat(32), 50, 1, false),
      ];
      let time = 0;
      const bounds = { limitMs: WAYSTONE_RUN_LIMIT_MS, clock: () => time };
      await job(RESERVE, bounds).run();
      await knowTxids();
      const first = [await grant(ids[0]), await grant(ids[1])];
      expect(first.map((row) => row.status)).toEqual(['queued', 'queued']);
      await addGrant(third, '00000000-0000-4000-8000-0000000c0002');
      // The next run hands the first one out; with its answer the time of the run is used up, so it signs no third one.
      queue.answer = () => {
        time += WAYSTONE_RUN_LIMIT_MS;
        return undefined;
      };
      await expect(job(RESERVE, bounds).run()).rejects.toThrow(RUN_TIME_USED_UP);
      queue.answer = undefined;
      expect(queue.submitted()).toEqual([first[0].signed_tx]);
      expect(await statuses(ids)).toEqual(['queued', 'queued', 'pending']);
      expect(await owner.query(`SELECT "status", "reason" FROM "waystone_node_state"`)).toEqual([
        { status: 'ok', reason: null },
      ]);
      expect(await grant(ids[0])).toEqual(first[0]);
      expect(await inputs(third)).toEqual([]);
      // The node restarts: one run finds it away and changes nothing.
      await node.close();
      await job().run();
      expect(await statuses(ids)).toEqual(['queued', 'queued', 'pending']);
      nodePort = await node.listen();
      // The producer mined the first one meanwhile.
      expect(produce()).toBe(1);
      const restarted = job();
      for (let n = 0; n < 3; n++) {
        await restarted.run();
        await knowTxids();
      }
      expect(produce()).toBe(2);
      await restarted.run();
      expect(await statuses(ids)).toEqual(['confirmed', 'confirmed', 'confirmed']);
      // The identical bytes of the first two, and each recipient paid by one transaction.
      expect((await grant(ids[0])).signed_tx).toBe(first[0].signed_tx);
      expect((await grant(ids[1])).signed_tx).toBe(first[1].signed_tx);
      expect(recipients().sort()).toEqual(ids.map(scriptOf).sort());
    });

    it('signs nothing more while enough grants wait for their block, but goes on past ones stuck for an hour', async () => {
      const [id] = await addGrants(1);
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      await owner.query(
        `INSERT INTO "waystone_grant" ("id", "address", "script_pubkey", "status", "txid", "signed_tx", "signed_at",
           "rules_version")
         SELECT gen_random_uuid(), 'a', h, 'queued', encode(sha256(convert_to(h, 'UTF8')), 'hex'), h,
             now() - interval '10 minutes', 3
           FROM (SELECT '02' || lpad(n::text, 4, '0') AS h FROM generate_series(1, $1) n) s`,
        [GRANTS_OPEN],
      );
      await run();
      expect(await grant(id)).toMatchObject({ status: 'pending', reason: null });
      expect(log.messages('warn')).toEqual([]);
      // Signed ten minutes ago, they leave the bound in fifty; a bound with room is free now.
      const store = new WaystoneGrantStore(db);
      const freeIn = await store.openFreeIn(GRANTS_OPEN, 3600);
      expect(freeIn).toBeGreaterThan(49 * 60_000);
      expect(freeIn).toBeLessThanOrEqual(50 * 60_000);
      expect(await store.openFreeIn(GRANTS_OPEN + 1, 3600)).toBe(0);
      await owner.query(
        `UPDATE "waystone_grant" SET "signed_at" = now() - interval '61 minutes' WHERE "status" = 'queued'`,
      );
      await run();
      expect(await grant(id)).toMatchObject({ status: 'queued' });
      // The limit counts the grants of the last hour, not all that wait: the older ones stay with the producer, and the
      // new one is handed out beside them.
      await knowTxids();
      await run();
      expect([...queue.entries.values()].filter((entry) => entry.status === 'queued')).toHaveLength(GRANTS_OPEN + 1);
    });
  });

  it(`signs at most ${GRANT_SIGN_BATCH} grants per run and ${GRANTS_PER_HOUR} per hour`, async () => {
    for (let n = 1; n <= GRANT_SIGN_BATCH + 2; n++) {
      await addGrant(
        `00000000-0000-4000-8000-00000000e${String(n).padStart(3, '0')}`,
        `00000000-0000-4000-8000-0000000e0${String(n).padStart(3, '0')}`,
      );
    }
    node.unspents = Array.from({ length: 10 }, (_, n) => reserveOutput(`${n}`.repeat(64), 1, 1, false));
    await run();
    const statuses = async () =>
      (await owner.query(
        `SELECT "status", count(*)::int AS "n" FROM "waystone_grant" GROUP BY "status" ORDER BY 1`,
      )) as {
        status: string;
        n: number;
      }[];
    expect(await statuses()).toEqual([
      { status: 'pending', n: 2 },
      { status: 'queued', n: GRANT_SIGN_BATCH },
    ]);
    // The hourly budget is used up by grants signed within the hour (here as confirmed ones).
    await owner.query(
      `INSERT INTO "waystone_grant" ("id", "address", "script_pubkey", "status", "txid", "signed_tx", "signed_at")
       -- Grants of the earlier generation count too: the budget bounds the reserve, whatever happens.
       SELECT gen_random_uuid(), 'a', md5(n::text), 'confirmed', md5(n::text), '02', now() - interval '10 minutes'
         FROM generate_series(1, $1) n`,
      [GRANTS_PER_HOUR],
    );
    await run();
    expect(log.messages('warn')).toContain('waystone grant hourly budget used: grants stay pending');
    expect((await statuses()).find((row) => row.status === 'pending')).toEqual({ status: 'pending', n: 2 });
    // The oldest one that counts was signed ten minutes ago, so there is room again in fifty.
    const store = new WaystoneGrantStore(db);
    const freeIn = await store.budgetFreeIn(GRANTS_PER_HOUR, 3600);
    expect(freeIn).toBeGreaterThan(49 * 60_000);
    expect(freeIn).toBeLessThanOrEqual(50 * 60_000);
    expect(await store.budgetFreeIn(GRANTS_PER_HOUR, 60)).toBe(0);
    expect(await store.budgetFreeIn(1000, 3600)).toBe(0);
  });

  it('fails a pending grant of a deleted account and signs nothing without a reserve or before the scan caught up', async () => {
    await addGrant(GRANT, null);
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    await run();
    expect(await grant()).toMatchObject({ status: 'failed', reason: GRANT_ACCOUNT_DELETED, txid: null });

    const other = '00000000-0000-4000-8000-00000000d003';
    await addGrant(other);
    await job(null).run();
    expect(await grant(other)).toMatchObject({ status: 'pending' });
    // 60 new blocks: the scan reads 50 in this run and has not caught up, so nothing is signed.
    for (let n = 0; n < 60; n++) {
      node.mineTxids([]);
    }
    await run();
    expect(await grant(other)).toMatchObject({ status: 'pending' });
    await run();
    expect(await grant(other)).toMatchObject({ status: 'queued' });
  });

  it('records the incoming outputs of live addresses, queues a confirmed grant again after a reorg', async () => {
    await addGrant();
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, LIVE.address, SCRIPT],
    );
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    await run();
    const signed = await grant();
    knowTxid(signed);
    await run();
    // The block of the grant pays the live address (output 0, 10000 sats).
    const getblock = node.handlers.getblock;
    node.handlers.getblock = (params) => {
      const block = getblock(params) as { tx: { txid: string; vout: unknown[] }[] };
      return {
        ...block,
        tx: block.tx.map((tx) =>
          tx.txid === signed.txid ? { ...tx, vout: [{ n: 0, value: 0.0001, scriptPubKey: { hex: SCRIPT } }] } : tx,
        ),
      };
    };
    node.mineTxids([signed.txid]);
    await run();
    const incoming = () => owner.query(`SELECT "txid", "vout", "amount_sats", "height" FROM "waystone_incoming"`);
    expect(await incoming()).toEqual([{ txid: signed.txid, vout: 0, amount_sats: '10000', height: 101 }]);
    expect(await grant()).toMatchObject({ status: 'confirmed', height: 101 });
    // invalidateblock of 101: queued again (the identical transaction), its incoming output gone with the block.
    node.invalidate(101);
    node.mineTxids([]);
    await run();
    expect(await grant()).toMatchObject({ status: 'queued', height: null, txid: signed.txid });
    expect(await incoming()).toEqual([]);
    expect(log.messages('warn')).toContain('waystone shared reorg: payments queued again');
    const again = node.mineTxids([signed.txid]);
    await run();
    expect(await grant()).toMatchObject({ status: 'confirmed', block_hash: again, height: 102 });
    expect(await incoming()).toEqual([{ txid: signed.txid, vout: 0, amount_sats: '10000', height: 102 }]);
    expect(await inputs()).toHaveLength(1);
  });

  it('runs the job, its grants and its job state under a dedicated role with exactly the documented rights', async () => {
    const role = 'waystone_sync_narrow_test';
    await owner.query(
      `DO $$ BEGIN
         IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
           EXECUTE 'DROP OWNED BY ${role}';
           EXECUTE 'DROP ROLE ${role}';
         END IF;
       END $$`,
    );
    await owner.query(`CREATE ROLE "${role}" NOLOGIN`);
    for (const statement of waystoneWorkerGrants(role)) {
      await owner.query(statement);
    }
    // No membership in any role: only the rights above.
    expect(
      await owner.query(
        `SELECT count(*)::int AS "n" FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1`,
        [role],
      ),
    ).toEqual([{ n: 0 }]);
    const narrow = SyncDatabase.connect(roleUrl(role), new MemoryLogger());
    try {
      await addGrant();
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
        [ACCOUNT, LIVE.address, SCRIPT],
      );
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "rules_version")
         VALUES ('00000000-0000-4000-8000-00000000f001', $1, 'x', 3)`,
        [ACCOUNT],
      );
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      const job = waystoneSharedJob(
        narrow,
        new WaystoneNodeClient(
          nodePort,
          '/c',
          undefined,
          async () => MOCK_COOKIE,
          NODE_TIMEOUT_MS,
          WAYSTONE_SHARED_NODE_METHODS,
        ),
        new WaystoneSubmitClient(queuePort, '/t', undefined, async () => MOCK_TOKEN),
        log,
        Date.now,
        RESERVE,
        true,
        { tipCheckMs: LOOK_MS },
      );
      await job.run();
      const signed = await grant();
      expect(signed).toMatchObject({ status: 'queued' });
      knowTxid(signed);
      await job.run();
      node.mineTxids([signed.txid]);
      await job.run();
      expect(await grant()).toMatchObject({ status: 'confirmed', txid: signed.txid });
      expect(await owner.query(`SELECT "status" FROM "waystone_faucet_request"`)).toEqual([{ status: 'failed' }]);
      expect(await owner.query(`SELECT "status" FROM "waystone_node_state"`)).toEqual([{ status: 'ok' }]);
      // The change of its own grant, which pays the next one while the reserve does not fit one answer of the node.
      expect(await new WaystoneGrantStore(narrow).ownChange(RESERVE)).toHaveLength(RESERVE_OUTPUTS);
      // The proof that its scan read the live address is written without a right on its table (the function
      // `waystone_scan_covered` of the migration `1799561400000-WaystoneAddressScan`), and so are the notifications.
      expect(
        await owner.query(
          `SELECT count(*)::int AS "n" FROM "waystone_address_scan" s
             JOIN "waystone_live_address" a ON a."registration" = s."registration" WHERE a."wallet_account_id" = $1`,
          [ACCOUNT],
        ),
      ).toEqual([{ n: 1 }]);
      // The job runner's state.
      const state = new JobStateStore(narrow);
      await state.recordRun('waystone.shared');
      await state.recordSuccess('waystone.shared', 0);
      await state.recordFailure('waystone.shared', new Error('x'));
      // Nothing else: no account, no Bitcoin, Spark or portfolio table, no write of wallet-api's columns.
      for (const sql of [
        `SELECT 1 FROM "wallet_account"`,
        `SELECT 1 FROM "btc_utxo"`,
        `SELECT 1 FROM "spark_wallet_state"`,
        `SELECT 1 FROM "portfolio_point"`,
        `SELECT "public_key" FROM "waystone_live_address"`,
        `SELECT "wallet_account_id" FROM "waystone_live_address"`,
        `SELECT "registration" FROM "waystone_live_address"`,
        `SELECT 1 FROM "waystone_address_scan"`,
        `INSERT INTO "waystone_address_scan" ("registration") VALUES (gen_random_uuid())`,
        `DELETE FROM "waystone_address_scan"`,
        `SELECT 1 FROM "waystone_prepare"`,
        `SELECT "amount_sats" FROM "waystone_grant"`,
        `SELECT "amount_sats" FROM "waystone_grant_input"`,
        `SELECT "wallet_account_id" FROM "waystone_live_address"`,
        `SELECT waystone_outputs_changed()`,
        // What the portfolio of the sync service reads of these rows, and the record of the changes its own writes left.
        `SELECT 1 FROM "waystone_balance_change"`,
        `SELECT 1 FROM "waystone_address_read"`,
        `SELECT 1 FROM "waystone_portfolio_mark"`,
        `SELECT "waystone_portfolio_marks"()`,
        `SELECT 1 FROM "waystone_portfolio_wallets"(NULL, 3::smallint)`,
        `SELECT 1 FROM "waystone_portfolio_state"(NULL, 3::smallint)`,
        `SELECT 1 FROM "waystone_portfolio_changes"(NULL, 3::smallint)`,
        `SELECT 1 FROM "waystone_portfolio_current"(3::smallint, now())`,
        `UPDATE "waystone_utxo" SET "amount_sats" = 1`,
        `SELECT "address" FROM "waystone_faucet_request"`,
        `INSERT INTO "waystone_grant" ("id", "address", "script_pubkey") VALUES (gen_random_uuid(), 'a', 's')`,
        `UPDATE "waystone_grant" SET "address" = 'b'`,
        `UPDATE "waystone_payment" SET "signed_tx" = '00'`,
        `DELETE FROM "waystone_grant_input"`,
      ]) {
        await expect(narrow.query(sql)).rejects.toThrow(/permission denied/);
      }
    } finally {
      await narrow.close();
      await owner.query(`DROP OWNED BY "${role}"`);
      await owner.query(`DROP ROLE "${role}"`);
    }
  });

  it('fails the run when a pending grant changed while it was signed (it never does under the row lock)', async () => {
    await addGrant();
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
    const spy = jest.spyOn(WaystoneGrantStore.prototype, 'signed').mockResolvedValueOnce(false);
    try {
      await expect(run()).rejects.toThrow('a pending grant changed while it was signed');
    } finally {
      spy.mockRestore();
    }
    expect(await grant()).toMatchObject({ status: 'pending' });
    // Answered false by the store itself for a grant that is no longer pending to that script.
    // The sync role's own connection (TypeORM's manager answers an UPDATE ... RETURNING as [rows, count]).
    const store = new WaystoneGrantStore(db);
    const sig = RESERVE.sign([{ txid: 'aa'.repeat(32), vout: 0, amountSats: 50_000 }], SCRIPT);
    expect(await store.signed(GRANT, '5220', sig, [], { height: 100, hash: node.blockHash(100) })).toBe(false);
  });
});
