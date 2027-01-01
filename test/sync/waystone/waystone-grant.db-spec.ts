import * as btc from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import {
  GRANT_AMOUNT_SATS,
  GRANT_FEE_SATS,
  GRANT_MIN_CHANGE_SATS,
  GrantReserve,
} from '../../../src/sync/waystone/waystone-grant-reserve';
import { GRANT_ACCOUNT_DELETED, WaystoneGrantStore } from '../../../src/sync/waystone/waystone-grant-store';
import { WaystoneGrantWake } from '../../../src/sync/waystone/waystone-grant-wake';
import {
  NODE_TIMEOUT_MS,
  RUN_TIME_USED_UP,
  WAYSTONE_SHARED_NODE_METHODS,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import {
  FULL_PAUSE_MS,
  GRANTS_OPEN,
  GRANTS_PER_HOUR,
  GRANT_SIGN_BATCH,
  RESERVE_OUTPUTS,
  SCAN_ATTEMPTS,
  SharedJobBounds,
  WAYSTONE_RUN_LIMIT_MS,
  waystoneSharedJob,
} from '../../../src/sync/waystone/waystone-shared-job';
import { WaystoneSyncStore } from '../../../src/sync/waystone/waystone-store';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { waystoneWorkerGrants } from '../support/waystone-worker-grants';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { fromHex, toHex } from '../../../src/waystone/p2mr';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { MOCK_COOKIE, MockRpcError, WaystoneNodeMock } from '../support/waystone-node-mock';
import { MOCK_TOKEN, WaystoneQueueMock } from '../support/waystone-queue-mock';

/**
 * The welcome grant in the shared job (README.md, "Welcome grant"; docs/sync-service.md, "Welcome grant"): signing from
 * the operator reserve, handing out, confirmation, reorg, refusal, the limits of the reserve, and the regression that a
 * rolled-back run after an accepted submission never pays a grant twice.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000d1';
const GRANT = '00000000-0000-4000-8000-00000000d001';
const LIVE = liveOutput('secp521r1', fromHex(`01${'23'.repeat(65)}`));
const SCRIPT = toHex(LIVE.scriptPubKey);
// A test scalar only, never an operator key.
const RESERVE = GrantReserve.fromHex('01'.repeat(32));

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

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

  const job = (reserve: GrantReserve | null = RESERVE, bounds?: SharedJobBounds, wake?: WaystoneGrantWake) =>
    waystoneSharedJob(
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
      reserve,
      reserve !== null,
      bounds,
      wake,
    );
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
      `TRUNCATE "wallet_account", "waystone_grant", "waystone_utxo", "waystone_node_state", "waystone_chain_block",
         "waystone_incoming" CASCADE`,
    );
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
      await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [account]);
    }
    await owner.query(
      `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey") VALUES ($1, $2, $3, $4)`,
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
      for (let index = 0; index < tx.inputsLength; index++) {
        const input = tx.getInput(index);
        const txid = toHex(input.txid as Uint8Array);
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
    node.unspents = [reserveOutput('aa'.repeat(32), 50, 1), reserveOutput('bb'.repeat(32), 50, 1)];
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

  it('regression: an accepted submission in a rolled-back run, then a block and the next run pay exactly once', async () => {
    await addGrant();
    // The recipient's live address, so the run's UTXO scan can fail after the submission.
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version") VALUES ($1, 'secp521r1', 'aa', $2, $3, 'bb', 'cc', 161)`,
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
         "leaf_script", "control_block", "key_version") VALUES ($1, 'secp521r1', 'aa', $2, $3, 'bb', 'cc', 161)`,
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
         "leaf_script", "control_block", "key_version") VALUES ($1, 'secp521r1', 'aa', $2, $3, 'bb', 'cc', 161)`,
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
    const woke = job(RESERVE, { scanPauseMs: 0 }, new WaystoneGrantWake(trigger, log, { distanceMs: 0 }));
    await expect(woke.run()).rejects.toThrow('the UTXOs of the live addresses were not read');
    // The run was committed before it failed: the grant is signed, and its hand-over does not wait for the interval.
    expect(await grant()).toMatchObject({ status: 'queued' });
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  describe('the runs an event starts between two full runs', () => {
    const SECOND = '00000000-0000-4000-8000-00000000d002';
    const SECOND_ACCOUNT = '00000000-0000-4000-8000-0000000000d2';
    let time: number;
    let wake: WaystoneGrantWake;
    let woke: () => Promise<unknown>;

    beforeEach(async () => {
      await owner.query(
        `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
           "leaf_script", "control_block", "key_version") VALUES ($1, 'secp521r1', 'aa', $2, $3, 'bb', 'cc', 161)`,
        [ACCOUNT, LIVE.address, SCRIPT],
      );
      time = 0;
      wake = new WaystoneGrantWake(() => undefined, log, { distanceMs: 0 });
      const paced = job(RESERVE, { clock: () => time, scanPauseMs: 0 }, wake);
      woke = () => paced.run();
    });

    /** The scans since the last look, each as the one it was for. */
    const scans = () =>
      node.calls
        .splice(0)
        .filter((call) => call.method === 'scantxoutset')
        .map((call) => (JSON.stringify(call.params).includes(SCRIPT) ? 'live' : 'reserve'));

    it('do only the work of the grants: no scan of the live addresses, and none at all with nothing to sign', async () => {
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1), reserveOutput('bb'.repeat(32), 50, 1)];
      await woke();
      expect(scans()).toEqual(['live']);
      await addGrant();
      wake.wake();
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

    it('log a grant they leave to the interval: the scan is behind the node, or the node is busy', async () => {
      const left = () =>
        log.entries
          .splice(0)
          .filter((entry) => entry.message === 'waystone grant event path: a woken run left its grants to the interval')
          .map((entry) => entry.fields?.reason);
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      await woke();
      await addGrant();
      for (let n = 0; n < 60; n++) {
        node.mineTxids([]);
      }
      // The new blocks make it a full run, which reads 50 of the 60; the next one finds the scan still behind.
      for (let n = 0; n < 2; n++) {
        wake.wake();
        await woke();
        expect(await grant()).toMatchObject({ status: 'pending' });
        expect(left()).toEqual(['the scan has not caught up with the node']);
      }
      time += FULL_PAUSE_MS;
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = () => {
        throw new MockRpcError('Scan already in progress');
      };
      wake.wake();
      await expect(woke()).rejects.toThrow('the UTXOs of the live addresses were not read');
      expect(left()).toEqual(['Scan already in progress']);
      node.handlers.scantxoutset = scan;
      // The run of the interval signs it, with no further line.
      time += FULL_PAUSE_MS;
      await woke();
      expect(await grant()).toMatchObject({ status: 'queued' });
      expect(left()).toEqual([]);
    });

    it('hand a grant out also after a run that could not write the state of the node', async () => {
      await addGrant();
      node.unspents = [reserveOutput('aa'.repeat(32), 50, 1)];
      const trigger = jest.fn();
      const paced = job(RESERVE, undefined, new WaystoneGrantWake(trigger, log, { distanceMs: 0 }));
      const spy = jest.spyOn(WaystoneSyncStore.prototype, 'writeNodeState').mockRejectedValueOnce(new Error('broken'));
      try {
        await expect(paced.run()).rejects.toThrow('broken');
      } finally {
        spy.mockRestore();
      }
      // The run is committed: the grant is signed, and its hand-over does not wait for the interval.
      const signed = await grant();
      expect(signed).toMatchObject({ status: 'queued' });
      expect(trigger).toHaveBeenCalledTimes(1);
      knowTxid(signed);
      await paced.run();
      expect(queue.submitted()).toEqual([signed.signed_tx]);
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
    // The producer refused the first one for good: failed, never signed again, its output free for the second.
    expect(await grant()).toMatchObject({
      status: 'failed',
      reason: 'bad-txns-inputs-missingorspent',
      txid: first.txid,
    });
    expect(log.messages('warn')).toContain('waystone grant refused by the block producer: failed, never paid again');
    await run();
    expect(await grant(second)).toMatchObject({ status: 'queued' });
    expect(await inputs(second)).toEqual([{ txid: 'aa'.repeat(32), vout: 0, amount_sats: '5000000000' }]);
    expect(await grant()).toMatchObject({ status: 'failed' });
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
      node.unspents = Array.from({ length: GRANTS_OPEN }, (_, n) => reserveOutput(`${n}`.repeat(64), 1, 1));
      let woken = true;
      const woke = job(RESERVE, undefined, new WaystoneGrantWake(() => (woken = true), log, { distanceMs: 0 }));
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
      expect(log.messages('warn')).toEqual([
        'waystone grant event path failed: the interval found a grant no event announced',
      ]);
      expect(woken).toBe(false);
    });

    it('pays each grant once when a run ends at its time limit after signing and handing out, and the node restarts', async () => {
      const third = '00000000-0000-4000-8000-00000000c002';
      const ids = [...(await addGrants(2)), third];
      node.unspents = [
        reserveOutput('aa'.repeat(32), 50, 1),
        reserveOutput('bb'.repeat(32), 50, 1),
        reserveOutput('cc'.repeat(32), 50, 1),
      ];
      let time = 0;
      const bounds = { limitMs: WAYSTONE_RUN_LIMIT_MS, clock: () => time };
      await job(RESERVE, bounds).run();
      await knowTxids();
      const first = [await grant(ids[0]), await grant(ids[1])];
      expect(first.map((row) => row.status)).toEqual(['queued', 'queued']);
      await addGrant(third, '00000000-0000-4000-8000-0000000c0002');
      // The next run signs the third and hands the first one out; with its answer the time of the run is used up.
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
        `INSERT INTO "waystone_grant" ("id", "address", "script_pubkey", "status", "txid", "signed_tx", "signed_at")
         SELECT gen_random_uuid(), 'a', h, 'queued', encode(sha256(convert_to(h, 'UTF8')), 'hex'), h,
             now() - interval '10 minutes'
           FROM (SELECT '02' || lpad(n::text, 4, '0') AS h FROM generate_series(1, $1) n) s`,
        [GRANTS_OPEN],
      );
      await run();
      expect(await grant(id)).toMatchObject({ status: 'pending', reason: null });
      expect(log.messages('warn')).toEqual([]);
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
    node.unspents = Array.from({ length: 10 }, (_, n) => reserveOutput(`${n}`.repeat(64), 1, 1));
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
       SELECT gen_random_uuid(), 'a', md5(n::text), 'confirmed', md5(n::text), '02', now() - interval '10 minutes'
         FROM generate_series(1, $1) n`,
      [GRANTS_PER_HOUR],
    );
    await run();
    expect(log.messages('warn')).toContain('waystone grant hourly budget used: grants stay pending');
    expect((await statuses()).find((row) => row.status === 'pending')).toEqual({ status: 'pending', n: 2 });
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
         "leaf_script", "control_block", "key_version") VALUES ($1, 'secp521r1', 'aa', $2, $3, 'bb', 'cc', 161)`,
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
          tx.txid === signed.txid ? { ...tx, vout: [{ value: 0.0001, scriptPubKey: { hex: SCRIPT } }] } : tx,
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
           "leaf_script", "control_block", "key_version") VALUES ($1, 'secp521r1', 'aa', $2, $3, 'bb', 'cc', 161)`,
        [ACCOUNT, LIVE.address, SCRIPT],
      );
      await owner.query(
        `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address")
         VALUES ('00000000-0000-4000-8000-00000000f001', $1, 'x')`,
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
      // The proof that its scan read the live address is written without a right of its own (the function
      // `waystone_scan_covered` of the migration `1799561300000-WaystoneAddressScan`), and so are the notifications.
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
    expect(await store.signed(GRANT, '5220', sig, [], 100)).toBe(false);
  });
});
