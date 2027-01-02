import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import { SyncDatabase } from '../../../src/sync/database';
import {
  FAUCET_MATURING_BLOCKS,
  SUBSIDY_EXHAUSTED,
  WAYSTONE_JOB,
  nodeMismatch,
  waystoneJob,
} from '../../../src/sync/waystone/waystone-job';
import {
  NodeAnswerTooLargeError,
  RUN_TIME_USED_UP,
  RunOverError,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import { STATEMENT_LIMIT_MS } from '../../../src/sync/waystone/waystone-statements';
import {
  WAYSTONE_BATCH,
  WAYSTONE_RUN_LOCK,
  WaystoneSyncStore,
  waystoneTransactions,
} from '../../../src/sync/waystone/waystone-store';
import { WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { WAYSTONE_GENESIS_HASH, WAYSTONE_HALVING_INTERVAL } from '../../../src/waystone/drafts';
import { WAYSTONE_UTXO_STATE } from '../../../src/waystone/live/live-config';
import { BURN_ADDRESS, liveOutput } from '../../../src/waystone/live/live-keys';
import { fromHex, toHex } from '../../../src/waystone/p2mr';
import { pollUntil } from '../../support/poll';
import { TRIPLE_KEY } from '../../waystone/live/live.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { waystoneRows } from '../support/waystone-rows';
import {
  MOCK_COOKIE,
  MockRpcError,
  REGTEST_GENESIS_HASH,
  WaystoneNodeMock,
  mockTxid,
} from '../support/waystone-node-mock';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const LIVE = liveOutput(fromHex(TRIPLE_KEY));
const SCRIPT = toHex(LIVE.scriptPubKey);
const ADDRESS = LIVE.address;

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('the Waystone regtest job of the sync service (README, "Live regtest path")', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let node: WaystoneNodeMock;
  let port: number;
  let log: MemoryLogger;
  let cookie: () => Promise<string>;
  let run: () => Promise<unknown>;
  let store: WaystoneSyncStore;

  beforeAll(async () => {
    owner = await freshSchema();
    db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
  });

  afterAll(async () => {
    await db?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "sync_job_state" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    node = new WaystoneNodeMock();
    port = await node.listen();
    log = new MemoryLogger();
    cookie = async () => MOCK_COOKIE;
    store = new WaystoneSyncStore(db);
    let asked = false;
    // Only the runs a run asks for itself, none of a timer.
    const timers = { setTimeout: () => undefined, clearTimeout: () => undefined };
    const wake = new WaystoneWake(() => (asked = true), undefined, { timers });
    const client = new WaystoneNodeClient(port, '/c', undefined, () => cookie());
    const job = waystoneJob(waystoneTransactions(db), client, log, wake);
    expect(job.name).toBe(WAYSTONE_JOB);
    // As the service does: the run that recorded an attempt asks for the one that mines.
    run = async () => {
      do {
        asked = false;
        await job.run();
      } while (asked);
    };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await node.close();
  });

  const nodeState = async () =>
    (await owner.query(`SELECT "status", "height", "reason" FROM "waystone_node_state"`)) as unknown[];

  async function storeAddress(): Promise<void> {
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
         VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', $2, $3, 'bb', 'cc', 67, 3)`,
      [ACCOUNT, ADDRESS, SCRIPT],
    );
  }

  async function storeFaucet(id: string, createdAt: string): Promise<void> {
    await owner.query(
      `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "created_at", "rules_version")
       VALUES ($1, $2, $3, $4, 3)`,
      [id, ACCOUNT, ADDRESS, createdAt],
    );
  }

  async function storePayment(id: string, signedTx: string): Promise<void> {
    await owner.query(
      `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
         "amount_sats", "fee_sats", "change_sats", "expires_at") VALUES ($1, $2, '00', 'bb', 'cc', 1000, 1000, 0, now())`,
      [id, ACCOUNT],
    );
    // The txid the mock gives the transaction of a raw `<raw>`.
    await owner.query(
      `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx", "rules_version")
       VALUES ($1, $1, $2, $3, $4, 3)`,
      [id, ACCOUNT, mockTxid(`txid-of-${signedTx}`), signedTx],
    );
  }

  const payments = () =>
    owner.query(
      `SELECT "id", "status", "block_hash", "height", "reason", "attempt_height" FROM "waystone_payment" ORDER BY "id"`,
    );
  const faucets = () =>
    owner.query(
      `SELECT "id", "status", "txid", "block_hash", "height", "reason" FROM "waystone_faucet_request" ORDER BY "id"`,
    );
  const calls = (method: string) => node.calls.filter((call) => call.method === method).map((call) => call.params);
  /** The payouts the job asked for, told by their address: a maturing call may be one block as well. */
  const payouts = () => calls('generatetoaddress').filter(([, address]) => address === ADDRESS);

  it('checks the node: regtest, the rules version and the genesis block, else unavailable and nothing else', async () => {
    node.chain = 'main';
    await run();
    expect(await nodeState()).toEqual([
      { status: 'unavailable', height: null, reason: 'node chain is main, not regtest' },
    ]);
    node.chain = 'regtest';
    for (const rules of [{}, { waystone_rules_version: 2 }, { waystone_rules_version: '3' }]) {
      node.rules = rules;
      await run();
      expect(await nodeState()).toEqual([
        { status: 'unavailable', height: null, reason: 'node does not enforce Waystone rules version 3' },
      ]);
    }
    expect(node.methods()).toEqual(Array(4).fill('getblockchaininfo'));
    node.rules = { waystone_rules_version: 3 };
    node.genesis = REGTEST_GENESIS_HASH;
    await run();
    expect(await nodeState()).toEqual([
      {
        status: 'unavailable',
        height: null,
        reason: `node chain has the genesis block ${REGTEST_GENESIS_HASH}, another network`,
      },
    ]);
    expect(node.methods().slice(4)).toEqual(['getblockchaininfo', 'getblockhash']);
    node.genesis = WAYSTONE_GENESIS_HASH;
    await run();
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    expect(log.messages('warn')).toEqual(Array(5).fill('waystone regtest node unavailable'));
  });

  it('changes no payment, faucet request or output while the node is the one of the earlier generation', async () => {
    await storeAddress();
    await storeFaucet('00000000-0000-4000-8000-00000000f001', '2026-12-18T10:00:00Z');
    await storePayment('00000000-0000-4000-8000-00000000a001', '02aa');
    await owner.query(`INSERT INTO "waystone_utxo" VALUES ('u', 0, $1, 5, 1, false, 3), ('u', 0, $1, 6, 1, false, 2)`, [
      SCRIPT,
    ]);
    const before = await waystoneRows(owner);
    node.asEarlierGeneration();
    await run();
    await run();
    expect(node.methods()).toEqual(['getblockchaininfo', 'getblockchaininfo']);
    expect(await waystoneRows(owner)).toEqual(before);
    expect(await nodeState()).toEqual([
      { status: 'unavailable', height: null, reason: 'node does not enforce Waystone rules version 3' },
    ]);
  });

  it('works off only rows of this generation, and keeps the ones of the earlier chain as they are', async () => {
    await storeAddress();
    await storeFaucet('00000000-0000-4000-8000-00000000f001', '2026-12-18T10:00:00Z');
    await storePayment('00000000-0000-4000-8000-00000000a001', '02aa');
    await owner.query(`UPDATE "waystone_faucet_request" SET "rules_version" = 2`);
    await owner.query(`UPDATE "waystone_payment" SET "rules_version" = 2`);
    await owner.query(`INSERT INTO "waystone_utxo" VALUES ('old', 0, $1, 5, 1, false, 2)`, [SCRIPT]);
    // The state an earlier sync service wrote last: its height is one of the earlier chain.
    await owner.query(`INSERT INTO "waystone_node_state" ("id", "status", "height") VALUES (1, 'ok', 900)`);
    const before = await waystoneRows(owner);
    cookie = async () => {
      throw new Error('no cookie');
    };
    await run();
    expect(await nodeState()).toEqual([{ status: 'unavailable', height: null, reason: 'node unreachable: no cookie' }]);
    cookie = async () => MOCK_COOKIE;
    await run();
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    expect(await waystoneRows(owner)).toEqual(before);
    expect(node.methods().filter((method) => method.startsWith('generate'))).toEqual([]);
  });

  it('keeps the last height while the node is unreachable, and the queued work for the next run', async () => {
    await storeAddress();
    await run();
    await storeFaucet('00000000-0000-4000-8000-00000000f001', '2026-12-18T10:00:00Z');
    await storePayment('00000000-0000-4000-8000-00000000a001', '0201');
    cookie = async () => {
      throw new Error('no cookie');
    };
    await run();
    expect(await nodeState()).toEqual([{ status: 'unavailable', height: 100, reason: 'node unreachable: no cookie' }]);
    // An unreachable node in the middle of the work: everything stays queued.
    cookie = async () => MOCK_COOKIE;
    node.handlers.generatetoaddress = () => {
      throw new Error('crash');
    };
    await run();
    expect(await nodeState()).toEqual([
      { status: 'unavailable', height: 100, reason: 'node answered HTTP 500 without JSON' },
    ]);
    expect(await owner.query(`SELECT "status" FROM "waystone_faucet_request"`)).toEqual([{ status: 'queued' }]);
    expect(await owner.query(`SELECT "status" FROM "waystone_payment"`)).toEqual([{ status: 'queued' }]);
  });

  it('pays the queued faucet requests and lets the coinbase mature, or records the reason of the node', async () => {
    await storeAddress();
    await storeFaucet('00000000-0000-4000-8000-00000000f001', '2026-12-18T10:00:00Z');
    await storeFaucet('00000000-0000-4000-8000-00000000f002', '2026-12-18T10:00:01Z');
    let first = true;
    const generate = node.handlers.generatetoaddress;
    node.handlers.generatetoaddress = (params) => {
      if (params[0] === 1 && !first) {
        throw new MockRpcError('Error: Invalid address', -5);
      }
      first = false;
      return generate(params);
    };
    await run();
    expect(
      await owner.query(
        `SELECT "id", "status", "txid", "block_hash", "height", "reason" FROM "waystone_faucet_request" ORDER BY "id"`,
      ),
    ).toEqual([
      {
        id: '00000000-0000-4000-8000-00000000f001',
        status: 'paid',
        txid: mockTxid(`coinbase-of-${node.blockHash(101)}`),
        block_hash: node.blockHash(101),
        height: 101,
        reason: null,
      },
      {
        id: '00000000-0000-4000-8000-00000000f002',
        status: 'failed',
        txid: null,
        block_hash: null,
        height: null,
        reason: 'Error: Invalid address',
      },
    ]);
    expect(node.calls.filter((call) => call.method === 'generatetoaddress').map((call) => call.params)).toEqual([
      [1, ADDRESS],
      [FAUCET_MATURING_BLOCKS, BURN_ADDRESS],
      [1, ADDRESS],
    ]);
    expect(await nodeState()).toEqual([{ status: 'ok', height: 201, reason: null }]);
  });

  it('keeps a mined faucet payout when a later step fails, and never pays a request twice', async () => {
    await storeAddress();
    const id = '00000000-0000-4000-8000-00000000f001';
    await storeFaucet(id, '2026-01-18T10:00:00Z');
    const payout = node.blockHash(101);

    // 1. Reading the mined block fails: nothing proves the payout, so the request stays queued without its block.
    node.failBlock(101, new MockRpcError('Block not available', -1));
    await run();
    expect(await faucets()).toEqual([
      { id, status: 'queued', txid: null, block_hash: null, height: null, reason: null },
    ]);

    // 2. The maturing blocks fail: the payout is found and recorded, still queued, still no second payout.
    const generate = node.handlers.generatetoaddress;
    node.handlers.generatetoaddress = (params) => {
      if (params[0] === FAUCET_MATURING_BLOCKS) {
        throw new MockRpcError('maturing refused');
      }
      return generate(params);
    };
    await run();
    expect((await faucets())[0]).toMatchObject({ status: 'queued', block_hash: payout });
    node.handlers.generatetoaddress = generate;

    // 3. Writing `paid` fails once: the next run reads the recorded block instead of paying again.
    jest.spyOn(WaystoneSyncStore.prototype, 'faucetPaid').mockRejectedValueOnce(new Error('write refused'));
    await expect(run()).rejects.toThrow('write refused');
    await run();
    expect(await faucets()).toEqual([
      { id, status: 'paid', txid: mockTxid(`coinbase-of-${payout}`), block_hash: payout, height: 101, reason: null },
    ]);
    expect(payouts()).toEqual([[1, ADDRESS]]);
    expect(log.messages('warn')).toEqual([
      'waystone faucet request stays queued',
      'waystone faucet request stays queued',
    ]);
  });

  it('finds a payout mined before its block was written, and pays the request exactly once', async () => {
    await storeAddress();
    const id = '00000000-0000-4000-8000-00000000f001';
    await storeFaucet(id, '2026-01-18T10:00:00Z');
    // The process stops after generatetoaddress answered, before the block hash is written. The attempt is committed by
    // the run before, so it survives the rollback.
    jest.spyOn(WaystoneSyncStore.prototype, 'faucetMined').mockRejectedValueOnce(new Error('process stopped'));
    await expect(run()).rejects.toThrow('process stopped');
    expect(await owner.query(`SELECT "status", "block_hash", "attempt_height" FROM "waystone_faucet_request"`)).toEqual(
      [{ status: 'queued', block_hash: null, attempt_height: 100 }],
    );
    await run();
    const payout = node.blockHash(101);
    expect(await faucets()).toEqual([
      { id, status: 'paid', txid: mockTxid(`coinbase-of-${payout}`), block_hash: payout, height: 101, reason: null },
    ]);
    expect(payouts()).toEqual([[1, ADDRESS]]);
  });

  it('finds a payout whose block the node did not name, and pays the request exactly once', async () => {
    await storeAddress();
    const id = '00000000-0000-4000-8000-00000000f001';
    await storeFaucet(id, '2026-01-18T10:00:00Z');
    const generate = node.handlers.generatetoaddress;
    node.handlers.generatetoaddress = (params) => {
      generate(params);
      return [null];
    };
    await run();
    expect((await faucets())[0]).toMatchObject({ status: 'queued', block_hash: null, reason: null });
    node.handlers.generatetoaddress = generate;
    await run();
    expect((await faucets())[0]).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
    expect(payouts()).toEqual([[1, ADDRESS]]);
  });

  it('finds a payout and a payment mined on a chain that became shorter after the attempt, by its recorded hash', async () => {
    await storeAddress();
    const id = '00000000-0000-4000-8000-00000000f001';
    await storeFaucet(id, '2026-01-18T10:00:00Z');
    const generate = node.handlers.generatetoaddress;
    const attempted = node.blockHash(100);
    node.handlers.generatetoaddress = (params) => {
      node.invalidate(99);
      generate(params);
      return [null];
    };
    await run();
    const [row] = await owner.query(`SELECT * FROM "waystone_faucet_request"`);
    expect(row).toMatchObject({ status: 'queued', attempt_height: 100, attempt_hash: attempted });
    node.handlers.generatetoaddress = generate;
    await run();
    expect((await faucets())[0]).toMatchObject({ status: 'paid', block_hash: node.blockHash(99), height: 99 });
    expect(payouts()).toEqual([[1, ADDRESS]]);

    await storePayment('00000000-0000-4000-8000-00000000a001', '02aa');
    const mine = node.handlers.generateblock;
    const tip = node.height;
    node.handlers.generateblock = (params) => {
      node.invalidate(tip - 1);
      mine(params);
      throw new Error('crash');
    };
    await run();
    node.handlers.generateblock = mine;
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', attempt_height: tip, height: tip - 1 });
    expect(calls('generateblock')).toHaveLength(1);
  });

  it('mines the payout again only when no block after the attempt pays the request and is not taken by another', async () => {
    await storeAddress();
    // Block 101 pays the same address for another request; block 102 pays the burn address.
    const other = node.handlers.generatetoaddress([1, ADDRESS]) as string[];
    node.handlers.generatetoaddress([1, BURN_ADDRESS]);
    await owner.query(
      `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "status", "block_hash", "created_at",
         "rules_version")
       VALUES ('00000000-0000-4000-8000-00000000f001', $1, $2, 'paid', $3, '2026-01-18T09:00:00Z', 3)`,
      [ACCOUNT, ADDRESS, other[0]],
    );
    const id = '00000000-0000-4000-8000-00000000f002';
    await storeFaucet(id, '2026-01-18T10:00:00Z');
    await owner.query(
      `UPDATE "waystone_faucet_request" SET "attempt_height" = 100, "attempt_hash" = $2 WHERE "id" = $1`,
      [id, node.blockHash(100)],
    );
    await run();
    const payout = node.blockHash(103);
    expect((await faucets())[1]).toEqual({
      id,
      status: 'paid',
      txid: mockTxid(`coinbase-of-${payout}`),
      block_hash: payout,
      height: 103,
      reason: null,
    });
    expect(payouts()).toEqual([[1, ADDRESS]]);
  });

  it('gives the block of a payout to one request only, also when two processes claim it', async () => {
    const [first, second] = ['00000000-0000-4000-8000-00000000f001', '00000000-0000-4000-8000-00000000f002'];
    await storeFaucet(first, '2026-01-18T10:00:00Z');
    await storeFaucet(second, '2026-01-18T10:00:01Z');
    expect(await store.faucetMined(first, 'b1')).toBe(true);
    expect(await store.faucetMined(first, 'b1')).toBe(true);
    expect(await store.faucetMined(second, 'b1')).toBe(false);
    expect((await faucets()).map((row: any) => row.block_hash)).toEqual(['b1', null]);
    await expect(
      owner.query(`UPDATE "waystone_faucet_request" SET "block_hash" = 'b1' WHERE "id" = $1`, [second]),
    ).rejects.toThrow('UQ_waystone_faucet_request_block');
    // A request whose block left the chain takes another one, and the first is free again.
    expect(await store.faucetMined(first, 'b2')).toBe(true);
    expect(await store.faucetMined(second, 'b1')).toBe(true);
  });

  it('queues a confirmed payment again when its block leaves the chain, and keeps the others', async () => {
    const [first, second] = ['00000000-0000-4000-8000-00000000a001', '00000000-0000-4000-8000-00000000a002'];
    await storePayment(first, '02aa');
    await storePayment(second, '02bb');
    // A row of the earlier chain in the same block hash is history.
    await storePayment('00000000-0000-4000-8000-00000000a003', '02cc');
    await owner.query(
      `UPDATE "waystone_payment" SET "rules_version" = 2, "status" = 'confirmed', "block_hash" = $2, "height" = 102
        WHERE "id" = $1`,
      ['00000000-0000-4000-8000-00000000a003', node.blockHash(102)],
    );
    await run();
    const [kept, lost, earlier] = await payments();
    expect([kept.height, lost.height]).toEqual([101, 102]);
    node.invalidate(102);
    node.rejects.set('02bb', 'bad-txns-inputs-missingorspent');
    await run();
    // Its input is missing while the chain is replaced: no reason to reject it. Up to 101 it is proven to be in no block.
    expect(await payments()).toEqual([
      kept,
      { ...lost, status: 'queued', block_hash: null, height: null, reason: null, attempt_height: 101 },
      earlier,
    ]);
    expect(log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', message: 'waystone reorg: payments queued again', fields: { payments: [second] } },
      {
        level: 'warn',
        message: 'waystone payment waits for the chain',
        fields: { id: second, reason: 'bad-txns-inputs-missingorspent' },
      },
    ]);
    // The chain has its input again.
    node.rejects.clear();
    await run();
    expect((await payments())[1]).toMatchObject({
      status: 'confirmed',
      block_hash: node.blockHash(102),
      height: 102,
      reason: null,
    });
  });

  it('takes the rows tried before after all others, the least recently tried one first', async () => {
    const [first, second, third] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000a00${n}`);
    await storePayment(first, '02aa');
    await storePayment(second, '02bb');
    await storePayment(third, '02cc');
    const payment = async (tried?: string[]) => (await store.queuedPayments(tried)).map((row) => row.id);
    expect(await payment()).toEqual([first, second, third]);
    expect(await payment([first])).toEqual([second, third, first]);
    expect(await payment([second, first])).toEqual([third, second, first]);
    expect((await store.queuedIds('payment')).sort()).toEqual([first, second, third]);
    await storeFaucet(first, '2026-01-18T10:00:00Z');
    await storeFaucet(second, '2026-01-18T10:00:01Z');
    const faucet = async (tried?: string[]) => (await store.queuedFaucetRequests(tried)).map((row) => row.id);
    expect(await faucet()).toEqual([first, second]);
    expect(await faucet([first])).toEqual([second, first]);
    expect((await store.queuedIds('faucet request')).sort()).toEqual([first, second]);
  });

  it('tries every waiting payment: a full batch the node refuses holds no later one back', async () => {
    const id = (n: number) => `00000000-0000-4000-8000-00000000a0${String(n).padStart(2, '0')}`;
    const raw = (n: number) => `02${String(n).padStart(2, '0')}`;
    for (let n = 0; n <= WAYSTONE_BATCH; n++) {
      await storePayment(id(n), raw(n));
      if (n < WAYSTONE_BATCH) {
        node.rejects.set(raw(n), 'bad-txns-inputs-missingorspent');
      }
    }
    await run();
    expect((await payments()).map((row: any) => [row.id, row.status])).toEqual([
      ...Array.from({ length: WAYSTONE_BATCH }, (_, n) => [id(n), 'queued']),
      [id(WAYSTONE_BATCH), 'confirmed'],
    ]);
    // Once its input is there, the oldest one is mined as well.
    node.rejects.delete(raw(0));
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', height: 102 });
  });

  it('fails a faucet request whose coinbase pays nothing: the regtest chain needs a reset', async () => {
    await storeAddress();
    await storeFaucet('00000000-0000-4000-8000-00000000f001', '2026-01-18T10:00:00Z');
    // After 33 halvings nothing is left.
    node.height = 33 * WAYSTONE_HALVING_INTERVAL;
    node.subsidy = 0;
    await run();
    expect(await faucets()).toEqual([
      {
        id: '00000000-0000-4000-8000-00000000f001',
        status: 'failed',
        txid: null,
        block_hash: node.blockHash(33 * WAYSTONE_HALVING_INTERVAL + 1),
        height: null,
        reason: SUBSIDY_EXHAUSTED,
      },
    ]);
    expect(SUBSIDY_EXHAUSTED).toBe('subsidy exhausted, reset the regtest chain');
    expect(calls('generatetoaddress')).toEqual([[1, ADDRESS]]);
  });

  it('mines each queued payment alone into a block, or rejects it with the reason of the node', async () => {
    await storePayment('00000000-0000-4000-8000-00000000a001', '02aa');
    await storePayment('00000000-0000-4000-8000-00000000a002', '02bb');
    node.rejects.set('02bb', 'block-script-verify-flag-failed (Invalid Schnorr signature)');
    await run();
    expect(await payments()).toEqual([
      {
        id: '00000000-0000-4000-8000-00000000a001',
        status: 'confirmed',
        block_hash: node.blockHash(101),
        height: 101,
        reason: null,
        attempt_height: 100,
      },
      {
        id: '00000000-0000-4000-8000-00000000a002',
        status: 'rejected',
        block_hash: null,
        height: null,
        reason: 'block-script-verify-flag-failed (Invalid Schnorr signature)',
        attempt_height: 100,
      },
    ]);
    expect(calls('generateblock')).toEqual([
      [BURN_ADDRESS, ['02aa']],
      [BURN_ADDRESS, ['02bb']],
    ]);
  });

  it('confirms a payment on the next run when writing the confirmation failed, without mining it again', async () => {
    const id = '00000000-0000-4000-8000-00000000a001';
    await storePayment(id, '02aa');
    jest.spyOn(WaystoneSyncStore.prototype, 'paymentConfirmed').mockRejectedValueOnce(new Error('write refused'));
    await expect(run()).rejects.toThrow('write refused');
    expect((await payments())[0]).toMatchObject({ status: 'queued', attempt_height: 100 });
    // Blocks of others come after it; the lookup walks from the block of the attempt towards the tip.
    node.mine('02cc');
    const read = calls('getblock').length;
    const confirmed = jest.spyOn(WaystoneSyncStore.prototype, 'paymentConfirmed').mockImplementation(async () => {
      // The block of the payment is asked for on the best chain right before the payment is confirmed.
      expect(calls('getblockhash').at(-1)).toEqual([101]);
      confirmed.mockRestore();
      await store.paymentConfirmed(id, node.blockHash(101), 101);
    });
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', block_hash: node.blockHash(101), height: 101 });
    expect(calls('generateblock')).toEqual([[BURN_ADDRESS, ['02aa']]]);
    // No block is read below the one of the attempt.
    const lookup = calls('getblock').slice(read);
    expect(new Set(lookup.map(([hash]) => hash))).toEqual(
      new Set([102, 101, 100].map((height) => node.blockHash(height))),
    );
  });

  it('keeps the place of the event path beside the state of the node, without an event to the app', async () => {
    const place = () => owner.query(`SELECT "linked_hash", "linked_height" FROM "waystone_node_state"`);
    await storeAddress();
    expect(await store.linkedBlock()).toBeUndefined();
    await run();
    expect(await place()).toEqual([{ linked_hash: node.blockHash(100), linked_height: 100 }]);
    const [first, second] = [node.mineTxids([]), node.mineTxids([])];
    await run();
    expect(await store.linkedBlock()).toEqual({ hash: second, height: 102 });
    const listener = new Client({ connectionString: testDatabaseUrl() });
    await listener.connect();
    try {
      const heard: string[] = [];
      listener.on('notification', ({ payload }) => heard.push(String(payload)));
      await listener.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
      await store.linkedUpTo({ hash: first, height: 101 });
      await listener.query('SELECT 1');
      expect(heard).toEqual([]);
      // The next height of the node is heard, so the silence above is none of the connection.
      await store.writeNodeState('ok', 103, null);
      await pollUntil(() => heard.length > 0);
      expect(heard).toEqual([`${ACCOUNT}:chain`]);
    } finally {
      await listener.end();
    }
    // The place of an earlier generation is one of another chain.
    await owner.query(`UPDATE "waystone_node_state" SET "rules_version" = 2`);
    expect(await store.linkedBlock()).toBeUndefined();
  });

  it('moves the attempt of a request and a payment up to the block a search has reached, while they are queued', async () => {
    const [request, payment] = ['00000000-0000-4000-8000-00000000f001', '00000000-0000-4000-8000-00000000a001'];
    await storeFaucet(request, '2026-01-18T10:00:00Z');
    await storePayment(payment, '02aa');
    for (const height of [100, 300]) {
      await store.faucetAttempt(request, { hash: `h${height}`, height });
      await store.paymentAttempt(payment, { hash: `h${height}`, height });
      const attempt = { attempt_hash: `h${height}`, attempt_height: height };
      expect(await store.queuedFaucetRequests()).toEqual([expect.objectContaining(attempt)]);
      expect(await store.queuedPayments()).toEqual([expect.objectContaining(attempt)]);
    }
    await store.faucetFailed(request, 'refused');
    await store.faucetAttempt(request, { hash: 'h400', height: 400 });
    expect(await owner.query(`SELECT "attempt_height" FROM "waystone_faucet_request"`)).toEqual([
      { attempt_height: 300 },
    ]);
  });

  it('never rejects a payment that may be mined: an error answer after mining or during the lookup keeps it queued', async () => {
    const id = '00000000-0000-4000-8000-00000000a001';
    await storePayment(id, '02aa');
    // The block was mined, but reading it fails: queued, not rejected.
    node.failBlock(101, new MockRpcError('Block not available', -1));
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', reason: null });
    // The next run finds it after the attempt height.
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', height: 101 });
    expect(calls('generateblock')).toHaveLength(1);
    expect(log.messages('warn')).toEqual(['waystone payment stays queued']);
  });

  it('keeps a payment queued when the node cannot be reached while mining it', async () => {
    await storePayment('00000000-0000-4000-8000-00000000a001', '02aa');
    node.handlers.generateblock = () => {
      throw new Error('crash');
    };
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'queued', reason: null, attempt_height: 100 });
    expect(await nodeState()).toEqual([
      { status: 'unavailable', height: 100, reason: 'node answered HTTP 500 without JSON' },
    ]);
  });

  it('confirms a refused payment that is already in a block, and keeps it queued while the lookup fails', async () => {
    const mined = '00000000-0000-4000-8000-00000000a001';
    const unknown = '00000000-0000-4000-8000-00000000a002';
    await storePayment(mined, '02aa');
    await storePayment(unknown, '02bb');
    // The node mined 02aa but answered with an error (an answer lost on the way); it refuses 02bb, while a block of
    // another transaction came in, which the lookup of 02bb cannot read.
    node.handlers.generateblock = ([, transactions]) => {
      const raw = (transactions as string[])[0];
      node.mine(raw === '02aa' ? raw : '02ff');
      if (raw === '02bb') {
        node.failBlock(102, new MockRpcError('Block not available', -1));
      }
      throw new MockRpcError('bad-txns-inputs-missingorspent');
    };
    await run();
    expect((await payments()).map((row: any) => [row.status, row.height, row.reason])).toEqual([
      ['confirmed', 101, null],
      ['queued', null, null],
    ]);
  });

  it('replaces the UTXOs with the ones the node has for the live addresses, and scans nothing without one', async () => {
    await owner.query(`INSERT INTO "waystone_utxo" VALUES ('old', 0, $1, 5, 1, false, 3)`, [SCRIPT]);
    await run();
    expect(node.methods()).not.toContain('scantxoutset');
    expect(await owner.query(`SELECT * FROM "waystone_utxo"`)).toEqual([]);
    // The scan is recorded, so wallet-api answers the balances as current.
    expect(
      await owner.query(
        `SELECT "last_success_at" IS NOT NULL AS "synced", "last_error" FROM "sync_job_state" WHERE "job" = $1`,
        [WAYSTONE_UTXO_STATE],
      ),
    ).toEqual([{ synced: true, last_error: null }]);

    await storeAddress();
    node.unspents = [
      { txid: 'aa'.repeat(32), vout: 0, scriptPubKey: SCRIPT, amount: 50, height: 90, coinbase: true },
      { txid: 'bb'.repeat(32), vout: 1, scriptPubKey: SCRIPT, amount: 0.00012345, height: 100, coinbase: false },
    ];
    await run();
    expect(node.calls.find((call) => call.method === 'scantxoutset')?.params).toEqual([
      'start',
      [{ desc: `raw(${SCRIPT})` }],
    ]);
    expect(
      await owner.query(
        `SELECT "txid", "vout", "amount_sats", "height", "coinbase" FROM "waystone_utxo" ORDER BY "txid"`,
      ),
    ).toEqual([
      { txid: 'aa'.repeat(32), vout: 0, amount_sats: '5000000000', height: 90, coinbase: true },
      { txid: 'bb'.repeat(32), vout: 1, amount_sats: '12345', height: 100, coinbase: false },
    ]);
    // The scan read the address: the proof wallet-api needs to answer its balance as current, written once.
    const proofs = () =>
      owner.query(
        `SELECT count(*)::int AS "n" FROM "waystone_address_scan" s
           JOIN "waystone_live_address" a ON a."registration" = s."registration" WHERE a."wallet_account_id" = $1`,
        [ACCOUNT],
      );
    expect(await proofs()).toEqual([{ n: 1 }]);
    await run();
    expect(await proofs()).toEqual([{ n: 1 }]);
  });

  it('records a missed scan of the live addresses with its reason, until one gets through', async () => {
    const state = async () =>
      (
        await owner.query(
          `SELECT "last_success_at" AS "success", "last_error" AS "error", "last_error_at" IS NOT NULL AS "missed"
             FROM "sync_job_state" WHERE "job" = $1`,
          [WAYSTONE_UTXO_STATE],
        )
      )[0];
    await storeAddress();
    await run();
    const before = await state();
    expect(before).toEqual({ success: expect.any(Date), error: null, missed: false });
    const scan = node.handlers.scantxoutset;
    node.handlers.scantxoutset = () => {
      throw new MockRpcError('Scan already in progress');
    };
    await expect(run()).rejects.toThrow('the UTXOs of the live addresses were not read: Scan already in progress');
    // Committed although the run failed; the time of the last scan that got through stays.
    expect(await state()).toEqual({ success: before.success, error: 'Scan already in progress', missed: true });
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    node.handlers.scantxoutset = scan;
    await run();
    const after = await state();
    expect(after).toEqual({ success: expect.any(Date), error: null, missed: false });
    expect(after.success.getTime()).toBeGreaterThan(before.success.getTime());
  });

  it('leaves out a scan whose answer is larger than one call takes, and keeps the node available', async () => {
    await storeAddress();
    await run();
    const scan = jest
      .spyOn(WaystoneNodeClient.prototype, 'scanScripts')
      .mockRejectedValueOnce(new NodeAnswerTooLargeError('the answer is larger than 5 bytes'));
    try {
      await expect(run()).rejects.toThrow('the UTXOs of the live addresses were not read: the answer is larger');
    } finally {
      scan.mockRestore();
    }
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
  });

  it('records the scan of a run that is rolled back as missed, and fails with the error of the run', async () => {
    const missed = async () =>
      (await owner.query(`SELECT "last_error" FROM "sync_job_state" WHERE "job" = $1`, [WAYSTONE_UTXO_STATE]))[0]
        .last_error;
    await storeAddress();
    await run();
    const broken = jest.spyOn(WaystoneSyncStore.prototype, 'replaceUtxos');
    const record = jest.spyOn(WaystoneSyncStore.prototype, 'utxosMissed');
    try {
      for (const error of [new Error('broken'), new RunOverError(RUN_TIME_USED_UP)]) {
        broken.mockRejectedValueOnce(error);
        await expect(run()).rejects.toThrow(error.message);
        expect(await missed()).toBe(error.message);
        expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
        await run();
        expect(await missed()).toBeNull();
      }
      broken.mockRejectedValueOnce(new Error('broken'));
      record.mockRejectedValueOnce(new Error('the database is away'));
      await expect(run()).rejects.toThrow('broken');
      expect(await missed()).toBeNull();
      expect(log.messages('warn')).toContain('waystone regtest run rolled back without a record');
    } finally {
      broken.mockRestore();
      record.mockRestore();
    }
  });

  it('gives all statements after a run that was rolled back the time of one together', async () => {
    await storeAddress();
    let time = 0;
    const client = new WaystoneNodeClient(port, '/c', undefined, () => cookie());
    const job = waystoneJob(waystoneTransactions(db), client, log, undefined, { clock: () => time });
    await job.run();
    const broken = jest
      .spyOn(WaystoneSyncStore.prototype, 'replaceUtxos')
      .mockRejectedValueOnce(new RunOverError(RUN_TIME_USED_UP));
    const utxosMissed = WaystoneSyncStore.prototype.utxosMissed;
    const record = jest.spyOn(WaystoneSyncStore.prototype, 'utxosMissed').mockImplementation(async function (
      this: WaystoneSyncStore,
      reason: string,
    ) {
      await utxosMissed.call(this, reason);
      time += STATEMENT_LIMIT_MS;
    });
    try {
      await expect(job.run()).rejects.toThrow(RUN_TIME_USED_UP);
    } finally {
      broken.mockRestore();
      record.mockRestore();
    }
    // The first statement took all of the time, so the second was not sent and neither is stored.
    expect(log.messages('warn')).toContain('waystone regtest run rolled back without a record');
    expect(
      await owner.query(`SELECT "last_error" FROM "sync_job_state" WHERE "job" = $1`, [WAYSTONE_UTXO_STATE]),
    ).toEqual([{ last_error: null }]);
  });

  it('stores the outputs and the height they were scanned at together, or neither of them', async () => {
    await storeAddress();
    const output = (name: string, height: number) => ({
      txid: name.repeat(32),
      vout: 0,
      scriptPubKey: SCRIPT,
      amount: 1,
      height,
      coinbase: false,
    });
    const outputs = () => owner.query(`SELECT "txid", "height" FROM "waystone_utxo" ORDER BY "txid"`);
    node.unspents = [output('aa', 100)];
    await run();
    const before = [{ txid: 'aa'.repeat(32), height: 100 }];
    expect(await outputs()).toEqual(before);
    node.mineTxids([]);
    node.unspents.push(output('bb', 101));
    jest.spyOn(WaystoneSyncStore.prototype, 'writeNodeState').mockRejectedValueOnce(new Error('write refused'));
    await expect(run()).rejects.toThrow('write refused');
    expect(await outputs()).toEqual(before);
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    await run();
    expect(await outputs()).toEqual([...before, { txid: 'bb'.repeat(32), height: 101 }]);
    expect(await nodeState()).toEqual([{ status: 'ok', height: 101, reason: null }]);
  });

  it('skips the run while another process holds the lock of the run', async () => {
    await storePayment('00000000-0000-4000-8000-00000000a001', '02aa');
    await owner.transaction(async (holder) => {
      await holder.query(`SELECT pg_advisory_xact_lock($1)`, [WAYSTONE_RUN_LOCK]);
      await run();
    });
    expect((await payments())[0]).toMatchObject({ status: 'queued', attempt_height: null });
    expect(await nodeState()).toEqual([]);
    expect(log.messages('info')).toEqual(['waystone regtest run skipped: another run holds the lock']);
    await run();
    expect((await payments())[0]).toMatchObject({ status: 'confirmed', height: 101 });
  });

  it('records an error answer of a check as an unavailable node', async () => {
    node.handlers.getblockchaininfo = () => {
      throw new MockRpcError('Loading block index');
    };
    await run();
    expect(await nodeState()).toEqual([{ status: 'unavailable', height: null, reason: 'Loading block index' }]);
  });

  it('fails the run on an error that is not the node, so the job state shows it', async () => {
    const rows = WaystoneSyncStore.prototype;
    jest.spyOn(rows, 'queuedFaucetRequests').mockRejectedValue(new Error('database gone'));
    await expect(run()).rejects.toThrow('database gone');
    jest.restoreAllMocks();
    const attempt = { attempt_height: 100, attempt_hash: node.blockHash(100) };
    jest
      .spyOn(rows, 'queuedPayments')
      .mockResolvedValue([
        { id: '00000000-0000-4000-8000-00000000a0ff', txid: mockTxid('txid-of-00'), signed_tx: '00', ...attempt },
      ]);
    jest.spyOn(rows, 'paymentConfirmed').mockRejectedValue(new Error('write refused'));
    await expect(run()).rejects.toThrow('write refused');
    jest.restoreAllMocks();
    jest
      .spyOn(rows, 'queuedFaucetRequests')
      .mockResolvedValue([
        { id: '00000000-0000-4000-8000-00000000f0ff', address: ADDRESS, block_hash: null, ...attempt },
      ]);
    jest.spyOn(rows, 'faucetMined').mockResolvedValue(true);
    jest.spyOn(rows, 'faucetPaid').mockRejectedValue(new Error('faucet write refused'));
    await expect(run()).rejects.toThrow('faucet write refused');
  });

  it('knows a fitting node', async () => {
    const client = new WaystoneNodeClient(port, '/c', undefined, async () => MOCK_COOKIE);
    const info = { blocks: 1, waystone_rules_version: 3 };
    expect(await nodeMismatch(client, { chain: 'regtest', ...info })).toBeNull();
    expect(await nodeMismatch(client, { chain: 'test', ...info })).toBe('node chain is test, not regtest');
  });
});
