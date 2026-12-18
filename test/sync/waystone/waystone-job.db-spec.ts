import { DataSource } from 'typeorm';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { SyncDatabase } from '../../../src/sync/database';
import {
  FAUCET_MATURING_BLOCKS,
  WAYSTONE_JOB,
  nodeMismatch,
  satsOf,
  waystoneJob,
} from '../../../src/sync/waystone/waystone-job';
import { WaystoneNodeClient } from '../../../src/sync/waystone/waystone-node-client';
import { WaystoneSyncStore } from '../../../src/sync/waystone/waystone-store';
import { BURN_ADDRESS } from '../../../src/waystone/live/live-keys';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { MOCK_COOKIE, MockRpcError, WaystoneNodeMock } from '../support/waystone-node-mock';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const SCRIPT = `5220${'11'.repeat(32)}`;
const ADDRESS = 'bcrt1zexample';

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

  beforeAll(async () => {
    owner = await freshSchema();
    db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
  });

  afterAll(async () => {
    await db?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    node = new WaystoneNodeMock();
    port = await node.listen();
    log = new MemoryLogger();
    cookie = async () => MOCK_COOKIE;
    const job = waystoneJob(
      new WaystoneSyncStore(db),
      new WaystoneNodeClient(port, '/c', undefined, () => cookie()),
      log,
    );
    expect(job.name).toBe(WAYSTONE_JOB);
    run = () => job.run();
  });

  afterEach(() => node.close());

  const nodeState = async () =>
    (await owner.query(`SELECT "status", "height", "reason" FROM "waystone_node_state"`)) as unknown[];

  async function storeAddress(): Promise<void> {
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version") VALUES ($1, 'secp521r1', 'aa', $2, $3, 'bb', 'cc', 161)`,
      [ACCOUNT, ADDRESS, SCRIPT],
    );
  }

  async function storeFaucet(id: string, createdAt: string): Promise<void> {
    await owner.query(
      `INSERT INTO "waystone_faucet_request" ("id", "wallet_account_id", "address", "created_at") VALUES ($1, $2, $3, $4)`,
      [id, ACCOUNT, ADDRESS, createdAt],
    );
  }

  async function storePayment(id: string, signedTx: string): Promise<void> {
    await owner.query(
      `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
         "amount_sats", "fee_sats", "change_sats", "expires_at") VALUES ($1, $2, '00', 'bb', 'cc', 1000, 1000, 0, now())`,
      [id, ACCOUNT],
    );
    await owner.query(
      `INSERT INTO "waystone_payment" ("id", "prepare_id", "wallet_account_id", "txid", "signed_tx")
       VALUES ($1, $1, $2, 'tx', $3)`,
      [id, ACCOUNT, signedTx],
    );
  }

  it('checks the node: regtest and patched, else unavailable with the reason and nothing else; then recovers', async () => {
    node.chain = 'main';
    await run();
    expect(await nodeState()).toEqual([
      { status: 'unavailable', height: null, reason: 'node chain is main, not regtest' },
    ]);
    node.chain = 'regtest';
    node.patched = undefined;
    await run();
    expect(await nodeState()).toEqual([
      { status: 'unavailable', height: null, reason: 'node is not the patched Waystone regtest node' },
    ]);
    expect(node.methods()).toEqual(['getblockchaininfo', 'getblockchaininfo']);
    node.patched = true;
    await run();
    expect(await nodeState()).toEqual([{ status: 'ok', height: 100, reason: null }]);
    expect(log.messages('warn')).toEqual(['waystone regtest node unavailable', 'waystone regtest node unavailable']);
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
        throw new MockRpcError('Error: Invalid address');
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
        txid: `coinbase-of-${node.blockHash(101)}`,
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

  it('mines each queued payment alone into a block, or rejects it with the reason of the node', async () => {
    await storePayment('00000000-0000-4000-8000-00000000a001', '02aa');
    await storePayment('00000000-0000-4000-8000-00000000a002', '02bb');
    node.rejects.set('02bb', 'block-script-verify-flag-failed (Invalid Schnorr signature)');
    await run();
    expect(
      await owner.query(
        `SELECT "id", "status", "block_hash", "height", "reason" FROM "waystone_payment" ORDER BY "id"`,
      ),
    ).toEqual([
      {
        id: '00000000-0000-4000-8000-00000000a001',
        status: 'confirmed',
        block_hash: node.blockHash(101),
        height: 101,
        reason: null,
      },
      {
        id: '00000000-0000-4000-8000-00000000a002',
        status: 'rejected',
        block_hash: null,
        height: null,
        reason: 'block-script-verify-flag-failed (Invalid Schnorr signature)',
      },
    ]);
    expect(node.calls.filter((call) => call.method === 'generateblock').map((call) => call.params)).toEqual([
      [BURN_ADDRESS, ['02aa']],
      [BURN_ADDRESS, ['02bb']],
    ]);
  });

  it('replaces the UTXOs with the ones the node has for the live addresses, and scans nothing without one', async () => {
    await owner.query(`INSERT INTO "waystone_utxo" VALUES ('old', 0, $1, 5, 1, false)`, [SCRIPT]);
    await run();
    expect(node.methods()).not.toContain('scantxoutset');
    expect(await owner.query(`SELECT * FROM "waystone_utxo"`)).toEqual([]);

    await storeAddress();
    node.unspents = [
      { txid: 'aa', vout: 0, scriptPubKey: SCRIPT, amount: 50, height: 101, coinbase: true },
      { txid: 'bb', vout: 1, scriptPubKey: SCRIPT, amount: 0.00012345, height: 150 },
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
      { txid: 'aa', vout: 0, amount_sats: '5000000000', height: 101, coinbase: true },
      { txid: 'bb', vout: 1, amount_sats: '12345', height: 150, coinbase: false },
    ]);
  });

  it('records an error answer of a check as an unavailable node', async () => {
    node.handlers.getblockchaininfo = () => {
      throw new MockRpcError('Loading block index');
    };
    await run();
    expect(await nodeState()).toEqual([{ status: 'unavailable', height: null, reason: 'Loading block index' }]);
  });

  it('fails the run on an error that is not the node, so the job state shows it', async () => {
    const store = new WaystoneSyncStore(db);
    jest.spyOn(store, 'queuedFaucetRequests').mockRejectedValue(new Error('database gone'));
    const job = waystoneJob(store, new WaystoneNodeClient(port, '/c', undefined, async () => MOCK_COOKIE), log);
    await expect(job.run()).rejects.toThrow('database gone');
    const failing = new WaystoneSyncStore(db);
    jest.spyOn(failing, 'queuedPayments').mockResolvedValue([{ id: 'x', signed_tx: '00' }]);
    jest.spyOn(failing, 'paymentConfirmed').mockRejectedValue(new Error('write refused'));
    await expect(
      waystoneJob(failing, new WaystoneNodeClient(port, '/c', undefined, async () => MOCK_COOKIE), log).run(),
    ).rejects.toThrow('write refused');
    const faucet = new WaystoneSyncStore(db);
    jest.spyOn(faucet, 'queuedFaucetRequests').mockResolvedValue([{ id: 'y', address: ADDRESS }]);
    jest.spyOn(faucet, 'faucetPaid').mockRejectedValue(new Error('faucet write refused'));
    await expect(
      waystoneJob(faucet, new WaystoneNodeClient(port, '/c', undefined, async () => MOCK_COOKIE), log).run(),
    ).rejects.toThrow('faucet write refused');
  });

  it('knows a fitting node and converts amounts of the node to sats', () => {
    expect(nodeMismatch({ chain: 'regtest', waystone_experimental: true })).toBeNull();
    expect(nodeMismatch({ chain: 'regtest', waystone_experimental: 'true' })).toBe(
      'node is not the patched Waystone regtest node',
    );
    expect(nodeMismatch({ chain: 'test' })).toBe('node chain is test, not regtest');
    expect([satsOf(0.1), satsOf(50), satsOf(0.00000001), satsOf(20999999.9769)]).toEqual([
      10_000_000, 5_000_000_000, 1, 2_099_999_997_690_000,
    ]);
  });
});
