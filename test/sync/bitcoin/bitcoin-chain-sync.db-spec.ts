import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import {
  REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
  REQUESTED_ADDRESSES_WINDOW_DAYS,
} from '../../../src/bitcoin/bitcoin-limits';
import {
  BitcoinChainSync,
  EXPIRE_INTERVAL_MS,
  FEE_TARGETS,
  MAX_GAP_ROUNDS,
  MAX_REQUESTED_ADDRESS_HISTORY,
  Mutex,
} from '../../../src/sync/bitcoin/bitcoin-chain-sync';
import { HISTORY_TOO_LONG } from '../../../src/bitcoin/chain/address-request';
import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';
import { HistoryItem, electrumStatus, scripthash } from '../../../src/sync/bitcoin/chain-data';
import { ElectrumConnection } from '../../../src/sync/bitcoin/electrum-connection';
import { SyncDatabase } from '../../../src/sync/database';
import { SyncMetrics } from '../../../src/sync/metrics';
import {
  Block,
  Tx,
  fixtureAccountKeySql,
  fundingTx,
  makeChain,
  makeHeader,
  spendTx,
  testAccount,
} from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { ElectrumMock } from '../support/electrum-mock';
import { MemoryLogger } from '../support/fakes';

const REGTEST = BITCOIN_NETWORKS.BitcoinRegtest;
const GAP = 3;
const DEPTH = 6;

/** The database as the sync service's role sees it. */
function syncRoleDatabase(): SyncDatabase {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', '-c role=wallet_sync');
  return SyncDatabase.connect(url.toString(), new MemoryLogger());
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('BitcoinChainSync (Electrum mock, Postgres)', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let mock: ElectrumMock;
  let connection: ElectrumConnection;
  let sync: BitcoinChainSync;
  let chain: Block[];
  let triggers: string[];
  let log: MemoryLogger;
  let metrics: SyncMetrics;
  const histories = new Map<string, HistoryItem[]>();
  const unspent = new Map<string, { tx_hash: string; tx_pos: number; height: number; value: number }[]>();
  const txs = new Map<string, string>();
  const account = testAccount(Buffer.alloc(32, 3));
  const hashOf = (chainIndex: number, index: number) => scripthash(account.script(chainIndex, index));
  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await source.query(sql, params))[0];
  const watched = (address: string) =>
    one<Record<string, unknown>>(`SELECT * FROM "btc_watched_address" WHERE "address" = $1`, [address]);

  /** How many blocks the node behind the mock index is ahead of it. */
  let nodeAhead: number;
  const GENESIS = makeChain(0)[0].hash;

  /**
   * Sets what the server knows about an address and notifies its subscribers. The server answers in order, so once a
   * ping after the notification is answered, the notification has arrived.
   */
  const setAddress = async (
    hash: string,
    history: HistoryItem[],
    utxos: typeof unspent extends Map<string, infer V> ? V : never,
  ) => {
    histories.set(hash, history);
    unspent.set(hash, utxos);
    mock.notify(hash, electrumStatus(history));
    await connection.request('server.ping');
  };
  const addTx = (tx: Tx) => txs.set(tx.txid, tx.hex);
  /** Replaces the chain of node and server and waits until the connection knows the new tip. */
  const setChain = async (blocks: Block[]) => {
    chain = blocks;
    const tip = blocks[blocks.length - 1];
    mock.newTip(tip.height, tip.hex);
    if (connection.connected) {
      await until(() => connection.tip?.hex === tip.hex);
    }
  };

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(async () => {
    await source.destroy();
  });

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "btc_utxo", "btc_address_transaction", "btc_transaction", "btc_watched_address", ' +
        '"btc_wallet_descriptor", "btc_block", "btc_chain_tip", "btc_fee_estimate", "btc_address_request"',
    );
    histories.clear();
    unspent.clear();
    txs.clear();
    triggers = [];
    log = new MemoryLogger();
    metrics = new SyncMetrics();
    nodeAhead = 0;
    chain = makeChain(100);
    mock = new ElectrumMock();
    mock.tip = { height: 100, hex: chain[100].hex };
    mock.handlers['blockchain.block.header'] = ([height]) => chain[height as number].hex;
    mock.handlers['blockchain.block.headers'] = ([start, count]) => {
      const slice = chain.slice(start as number, (start as number) + (count as number));
      return { count: slice.length, hex: slice.map((block) => block.hex).join(''), max: 2016 };
    };
    mock.handlers['blockchain.scripthash.get_history'] = ([hash]) => histories.get(hash as string) ?? [];
    mock.handlers['blockchain.scripthash.listunspent'] = ([hash]) => unspent.get(hash as string) ?? [];
    // Like electrs: the coinbase of a block, and verbose transactions as the node's getrawtransaction.
    mock.handlers['blockchain.transaction.id_from_pos'] = ([height, position]) => `coinbase:${height}:${position}`;
    mock.handlers['blockchain.transaction.get'] = ([txid, verbose]) => {
      const coinbase = /^coinbase:(\d+):0$/.exec(txid as string);
      if (verbose && coinbase) {
        return { txid, confirmations: chain.length - 1 + nodeAhead - Number(coinbase[1]) + 1 };
      }
      const hex = txs.get(txid as string);
      if (!hex) {
        throw new Error('unknown transaction');
      }
      return hex;
    };
    mock.handlers['blockchain.estimatefee'] = ([target]) => ((target as number) <= 6 ? 0.00012345 : -1);
    await mock.listen();
    db = syncRoleDatabase();
    sync = new BitcoinChainSync(
      { network: REGTEST, genesisHash: GENESIS, electrum: { host: '127.0.0.1', port: mock.port } },
      { gapLimit: GAP, reorgDepth: DEPTH, maxIndexLag: 2 },
      new BitcoinStore(db, 'BitcoinRegtest'),
      () => connection,
      metrics,
      log,
      (job) => triggers.push(job),
    );
    connection = new ElectrumConnection(
      'BitcoinRegtest',
      { host: '127.0.0.1', port: mock.port },
      GENESIS,
      sync,
      log,
      metrics,
      { requestTimeoutMs: 1000, pingIntervalMs: 10_000, minBackoffMs: 10, maxBackoffMs: 20 },
    );
  });

  afterEach(async () => {
    await connection.stop();
    await mock.close();
    await db.close();
  });

  const connect = async () => {
    connection.start();
    await until(() => connection.connected);
  };

  const addDescriptor = async (descriptor = account.descriptor) =>
    (
      await source.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key")
         VALUES ('BitcoinRegtest', $1, ${fixtureAccountKeySql('$1')}) RETURNING "id"`,
        [descriptor],
      )
    )[0].id as string;

  describe('tip, headers, and fees', () => {
    it('stores the tip of the index, the height of its node, and the newest headers', async () => {
      await connect();
      expect(sync.blockchain).toBe('BitcoinRegtest');
      expect(sync.indexHealth()).toEqual({
        name: 'bitcoin.BitcoinRegtest.index',
        status: 'degraded',
        reason: 'index not reached yet',
      });
      await sync.syncTip();
      expect(await one(`SELECT "height", "hash", "node_height" FROM "btc_chain_tip"`)).toEqual({
        height: 100,
        hash: chain[100].hash,
        node_height: 100,
      });
      expect(sync.indexHealth()).toEqual({
        name: 'bitcoin.BitcoinRegtest.index',
        status: 'ok',
        indexHeight: 100,
        nodeHeight: 100,
        lagBlocks: 0,
      });
      const blocks = await source.query(`SELECT "height", "hash", "time" FROM "btc_block" ORDER BY "height"`);
      expect(blocks.map((block: { height: number }) => block.height)).toEqual([95, 96, 97, 98, 99, 100]);
      expect(blocks[5]).toEqual({ height: 100, hash: chain[100].hash, time: new Date(chain[100].time * 1000) });
      // The next blocks follow; nothing to do without a new one.
      await setChain(makeChain(102, 0, 0, chain));
      expect(triggers).toContain('tip');
      await sync.syncTip();
      await sync.syncTip();
      expect((await one<{ count: string }>(`SELECT count(*) FROM "btc_block"`)).count).toBe('8');
      expect(metrics.get('wallet_sync_bitcoin_index_lag_blocks', { blockchain: 'BitcoinRegtest' })).toBe(0);
      // The genesis header is checked once per connect, by the connection.
      expect(
        mock.calls.filter((call) => call.method === 'blockchain.block.header' && call.params[0] === 0),
      ).toHaveLength(1);
    });

    it('reports a degraded index while it is more than maxIndexLag blocks behind its node', async () => {
      await connect();
      nodeAhead = 2;
      await sync.syncTip();
      expect(sync.indexHealth()).toMatchObject({ status: 'ok', lagBlocks: 2 });
      nodeAhead = 3;
      await sync.syncTip();
      expect(sync.indexHealth()).toEqual({
        name: 'bitcoin.BitcoinRegtest.index',
        status: 'degraded',
        reason: 'index behind node',
        indexHeight: 100,
        nodeHeight: 103,
        lagBlocks: 3,
      });
      expect(await one(`SELECT "height", "node_height" FROM "btc_chain_tip"`)).toEqual({
        height: 100,
        node_height: 103,
      });
      expect(metrics.get('wallet_sync_bitcoin_tip_height', { blockchain: 'BitcoinRegtest', source: 'node' })).toBe(103);
    });

    it('reports a degraded index when the node height cannot be measured', async () => {
      await connect();
      mock.handlers['blockchain.transaction.get'] = () => ({ txid: 'x' });
      await sync.syncTip();
      expect(sync.indexHealth()).toMatchObject({
        status: 'degraded',
        reason: 'node height unknown',
        nodeHeight: null,
        lagBlocks: null,
      });
      expect(await one(`SELECT "node_height" FROM "btc_chain_tip"`)).toEqual({ node_height: null });
      delete mock.handlers['blockchain.transaction.id_from_pos'];
      await sync.syncTip();
      expect(log.messages('warn').filter((message) => message === 'node height unknown')).toHaveLength(2);
    });

    it('writes nothing at all from an Electrum server of another chain', async () => {
      // A server of another chain answers every query normally (a scripthash is the same on every network).
      chain[0] = { ...chain[0], ...makeHeader('22'.repeat(32), 1) };
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      const funding = fundingTx([[address, 1_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      unspent.set(hashOf(0, 0), [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 1_000 }]);
      connection.start();
      await until(() => mock.connections >= 2);
      expect(connection.connected).toBe(false);
      // Every job of the blockchain stops at the connection.
      await expect(sync.syncTip()).rejects.toThrow('BitcoinRegtest Electrum not connected');
      await expect(sync.syncFees()).rejects.toThrow('BitcoinRegtest Electrum not connected');
      await expect(sync.syncAddresses()).rejects.toThrow('BitcoinRegtest Electrum not connected');
      for (const table of ['btc_chain_tip', 'btc_fee_estimate', 'btc_block', 'btc_transaction', 'btc_utxo']) {
        expect(await source.query(`SELECT * FROM "${table}"`)).toEqual([]);
      }
      expect(await watched(address)).toMatchObject({ status: 'pending', scripthash: null });
      const failure = log.entries.find((entry) => entry.message === 'Electrum connect failed');
      expect(String(failure?.fields.error)).toContain('Electrum serves another chain than BitcoinRegtest');
    });

    it('starts at height 0 on a short chain', async () => {
      chain = makeChain(2);
      mock.tip = { height: 2, hex: chain[2].hex };
      await connect();
      await sync.syncTip();
      expect((await one<{ count: string }>(`SELECT count(*) FROM "btc_block"`)).count).toBe('3');
    });

    it('fails while Electrum is down and forgets the index state', async () => {
      await connect();
      await sync.syncTip();
      await connection.stop();
      // At once, not only after the next tip run.
      expect(sync.indexHealth()).toEqual({
        name: 'bitcoin.BitcoinRegtest.index',
        status: 'degraded',
        reason: 'Electrum not connected',
      });
      await expect(sync.syncTip()).rejects.toThrow('BitcoinRegtest Electrum not connected');
      await expect(sync.syncFees()).rejects.toThrow('BitcoinRegtest Electrum not connected');
    });

    it('stops at a header that does not link and waits for the next run', async () => {
      await connect();
      await sync.syncTip();
      const broken = makeChain(102, 0, 0, chain);
      broken[102] = { ...broken[102], ...makeHeader('11'.repeat(32), broken[102].time) };
      await setChain(broken);
      await sync.syncTip();
      const top = await one<{ height: number }>(`SELECT max("height") AS "height" FROM "btc_block"`);
      expect(top.height).toBe(101);
    });

    it('stores fee estimates of blockchain.estimatefee in sat/vB for the targets the node can estimate', async () => {
      await connect();
      await sync.syncFees();
      const row = await one<{ estimates: Record<string, number> }>(`SELECT "estimates" FROM "btc_fee_estimate"`);
      expect(row.estimates).toEqual({ '1': 12.345, '2': 12.345, '3': 12.345, '6': 12.345 });
      expect(FEE_TARGETS).toEqual(expect.arrayContaining([1, 6, 144]));
    });
  });

  describe('addresses and the gap limit', () => {
    it('derives receive and change addresses up to the gap, subscribes them, and finishes the scan', async () => {
      const id = await addDescriptor();
      await connect();
      await sync.syncAddresses();
      const rows = await source.query(
        `SELECT "chain", "derivation_index", "address", "scripthash", "status" FROM "btc_watched_address"
         ORDER BY "chain", "derivation_index"`,
      );
      expect(rows).toHaveLength(2 * GAP);
      expect(rows[0]).toEqual({
        chain: 0,
        derivation_index: 0,
        address: account.address(0, 0),
        scripthash: hashOf(0, 0),
        status: 'synced',
      });
      expect(connection.isSubscribed(hashOf(1, GAP - 1))).toBe(true);
      let descriptor = await one<{ scanned_at: Date | null; next_receive_index: number }>(
        `SELECT * FROM "btc_wallet_descriptor" WHERE "id" = $1`,
        [id],
      );
      expect(descriptor).toMatchObject({ scanned_at: null, next_receive_index: GAP });
      await sync.syncAddresses();
      descriptor = await one(`SELECT * FROM "btc_wallet_descriptor" WHERE "id" = $1`, [id]);
      expect(descriptor.scanned_at).toBeInstanceOf(Date);
      await sync.syncAddresses();
      expect(metrics.get('wallet_sync_bitcoin_watched_addresses', { blockchain: 'BitcoinRegtest' })).toBe(2 * GAP);
    });

    it('follows a payment from the mempool into a block, then a spend, and extends the gap', async () => {
      await addDescriptor();
      await connect();
      await sync.syncAddresses();

      const address = account.address(0, 0);
      const hash = hashOf(0, 0);
      const funding = fundingTx([[address, 50_000n]]);
      addTx(funding);
      await setAddress(
        hash,
        [{ tx_hash: funding.txid, height: 0, fee: 150 }],
        [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 50_000 }],
      );
      await until(() => triggers.includes('addresses'));
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({
        status: 'synced',
        confirmed_balance: '0',
        unconfirmed_balance: '50000',
        electrum_status: electrumStatus(histories.get(hash) as HistoryItem[]),
        synced_tip_height: 100,
      });
      expect(await one(`SELECT "status", "fee", "block_height" FROM "btc_transaction"`)).toEqual({
        status: 'mempool',
        fee: '150',
        block_height: null,
      });
      expect(await one(`SELECT "value", "block_height", "spent_by_txid" FROM "btc_utxo"`)).toEqual({
        value: '50000',
        block_height: null,
        spent_by_txid: null,
      });
      // Used: the gap behind index 0 grows to index 3.
      expect(await one(`SELECT "next_receive_index", "next_change_index" FROM "btc_wallet_descriptor"`)).toEqual({
        next_receive_index: GAP + 1,
        next_change_index: GAP,
      });

      // Confirmed in block 101.
      await setChain(makeChain(101, 0, 0, chain));
      await setAddress(
        hash,
        [{ tx_hash: funding.txid, height: 101 }],
        [{ tx_hash: funding.txid, tx_pos: 0, height: 101, value: 50_000 }],
      );
      await sync.syncTip();
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ confirmed_balance: '50000', unconfirmed_balance: '0' });
      expect(await one(`SELECT "status", "block_hash", "block_time", "fee" FROM "btc_transaction"`)).toEqual({
        status: 'confirmed',
        block_hash: chain[101].hash,
        block_time: new Date(chain[101].time * 1000),
        fee: '150',
      });

      // A spend in the mempool: the output stays, reserved by the spend.
      const spend = spendTx(funding, 0, 50_000n, account.key(0, 0), [
        [account.address(1, 0), 30_000n],
        [testAccount(Buffer.alloc(32, 4)).address(0, 0), 19_000n],
      ]);
      addTx(spend);
      await setAddress(
        hash,
        [
          { tx_hash: funding.txid, height: 101 },
          { tx_hash: spend.txid, height: 0 },
        ],
        [],
      );
      await setAddress(
        hashOf(1, 0),
        [{ tx_hash: spend.txid, height: 0 }],
        [{ tx_hash: spend.txid, tx_pos: 0, height: 0, value: 30_000 }],
      );
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ confirmed_balance: '50000', unconfirmed_balance: '-50000' });
      expect(
        await one(`SELECT "spent_by_txid", "block_height" FROM "btc_utxo" WHERE "txid" = $1`, [funding.txid]),
      ).toEqual({
        spent_by_txid: spend.txid,
        block_height: 101,
      });
      expect(await one(`SELECT "fee", "vsize" FROM "btc_transaction" WHERE "txid" = $1`, [spend.txid])).toEqual({
        fee: '1000',
        vsize: expect.any(Number),
      });
      expect(
        await one(`SELECT "received", "sent" FROM "btc_address_transaction" WHERE "address" = $1 AND "txid" = $2`, [
          address,
          spend.txid,
        ]),
      ).toEqual({ received: '0', sent: '50000' });
      expect(await one(`SELECT "next_change_index" FROM "btc_wallet_descriptor"`)).toEqual({
        next_change_index: GAP + 1,
      });

      // Confirmed: the spent output is gone.
      await setChain(makeChain(102, 0, 0, chain));
      await setAddress(
        hash,
        [
          { tx_hash: funding.txid, height: 101 },
          { tx_hash: spend.txid, height: 102 },
        ],
        [],
      );
      await sync.syncTip();
      await sync.syncAddresses();
      expect(await source.query(`SELECT * FROM "btc_utxo" WHERE "address" = $1`, [address])).toEqual([]);
      expect(await watched(address)).toMatchObject({ confirmed_balance: '0', unconfirmed_balance: '0' });
      // The stored transactions are read from the database, not fetched again.
      const fetches = mock.calls.filter((call) => call.method === 'blockchain.transaction.get').length;
      await setAddress(
        hash,
        [
          { tx_hash: funding.txid, height: 101 },
          { tx_hash: spend.txid, height: 102 },
          { tx_hash: funding.txid, height: 101 },
        ],
        [],
      );
      await sync.syncAddresses();
      expect(mock.calls.filter((call) => call.method === 'blockchain.transaction.get').length).toBe(fetches);
    });

    it('marks a mempool transaction dropped when no address shows it any more', async () => {
      await connect();
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      const funding = fundingTx([[address, 1_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      await sync.syncAddresses();
      // wallet-api added the address without scripthash; the sync filled it in.
      expect(await watched(address)).toMatchObject({ scripthash: hashOf(0, 0), unconfirmed_balance: '1000' });
      await setAddress(hashOf(0, 0), [], []);
      await sync.syncAddresses();
      expect(await one(`SELECT "status" FROM "btc_transaction"`)).toEqual({ status: 'dropped' });
      expect(await watched(address)).toMatchObject({ electrum_status: null, unconfirmed_balance: '0' });
    });

    it('reads the header of an old block and keeps a chain of unconfirmed transactions', async () => {
      await connect();
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      const old = fundingTx([[address, 4_000n]]);
      const parent = fundingTx([[address, 6_000n]]);
      const child = spendTx(parent, 0, 6_000n, account.key(0, 0), [[account.address(1, 9), 5_000n]]);
      [old, parent, child].forEach(addTx);
      histories.set(hashOf(0, 0), [
        { tx_hash: old.txid, height: 20 },
        { tx_hash: parent.txid, height: 0 },
        { tx_hash: child.txid, height: 0 },
      ]);
      unspent.set(hashOf(0, 0), [{ tx_hash: old.txid, tx_pos: 0, height: 20, value: 4_000 }]);
      await sync.syncAddresses();
      // Block 20 is far below the stored window; its header was read from the server and cached.
      expect(await one(`SELECT "block_time" FROM "btc_transaction" WHERE "txid" = $1`, [old.txid])).toEqual({
        block_time: new Date(chain[20].time * 1000),
      });
      expect(await one(`SELECT "hash" FROM "btc_block" WHERE "height" = 20`)).toEqual({ hash: chain[20].hash });
      // The unconfirmed parent's output is reserved by the unconfirmed child.
      expect(
        await one(`SELECT "block_height", "spent_by_txid" FROM "btc_utxo" WHERE "txid" = $1`, [parent.txid]),
      ).toEqual({ block_height: null, spent_by_txid: child.txid });
      expect(await watched(address)).toMatchObject({ confirmed_balance: '4000', unconfirmed_balance: '0' });
    });

    it('marks an address of another network as an error and syncs the others', async () => {
      await connect();
      const valid = account.address(0, 0);
      // BIP-173 example, a mainnet address: no address of regtest.
      const foreign = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
      for (const address of [foreign, valid]) {
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`,
          [address],
        );
      }
      const funding = fundingTx([[valid, 1_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      await sync.syncAddresses();
      expect(await watched(foreign)).toMatchObject({
        status: 'error',
        scripthash: null,
        last_error: 'Error: not an address of BitcoinRegtest',
      });
      expect(await watched(valid)).toMatchObject({ status: 'synced', unconfirmed_balance: '1000' });
      expect(log.messages('warn')).toContain('address refused');
      // It is not tried again on every run.
      await sync.syncAddresses();
      expect(
        metrics.get('wallet_sync_bitcoin_address_syncs_total', { blockchain: 'BitcoinRegtest', result: 'invalid' }),
      ).toBe(1);
    });

    it('subscribes and syncs an address again on the next run when its subscription failed', async () => {
      await connect();
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      const funding = fundingTx([[address, 1_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      const original = mock.handlers['blockchain.scripthash.subscribe'];
      let refuse = true;
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
        if (refuse) {
          // A notification that arrives while the run fails is newer than the one the run took and is kept.
          sync.onStatus('kept', 'during');
          throw new Error('busy');
        }
        return original(params, socket);
      };
      sync.onStatus('kept', 'before');
      sync.onStatus('restored', 'before');
      await expect(sync.syncAddresses()).rejects.toThrow('1 of 1 scripthash subscriptions failed');
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(false);
      expect(await watched(address)).toMatchObject({ status: 'pending' });
      refuse = false;
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(true);
      expect(await watched(address)).toMatchObject({ status: 'synced', unconfirmed_balance: '1000' });
    });

    it('links an address wallet-api added before to the descriptor', async () => {
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        account.address(0, 1),
      ]);
      const id = await addDescriptor();
      await connect();
      await sync.syncAddresses();
      expect(await watched(account.address(0, 1))).toMatchObject({ descriptor_id: id, chain: 0, derivation_index: 1 });
    });

    it('extends the gap at most MAX_GAP_ROUNDS times per run, then triggers itself', async () => {
      await addDescriptor();
      const addresses = Array.from({ length: GAP * (MAX_GAP_ROUNDS + 2) }, (_, index) => account.address(0, index));
      const funding = fundingTx(addresses.map((address) => [address, 1_000n]));
      addTx(funding);
      addresses.forEach((_, index) => histories.set(hashOf(0, index), [{ tx_hash: funding.txid, height: 0 }]));
      await connect();
      await sync.syncAddresses();
      expect(triggers).toContain('addresses');
      expect(await one(`SELECT "next_receive_index" FROM "btc_wallet_descriptor"`)).toEqual({
        next_receive_index: GAP * MAX_GAP_ROUNDS,
      });
    });

    it('records a descriptor it cannot read and goes on', async () => {
      const bad = await addDescriptor(account.body.replace('<0;1>', '0'));
      await addDescriptor();
      await connect();
      await sync.syncAddresses();
      expect(await one(`SELECT "last_error" FROM "btc_wallet_descriptor" WHERE "id" = $1`, [bad])).toEqual({
        last_error: expect.stringContaining('not a BIP-84 account descriptor'),
      });
      expect(log.messages('warn')).toContain('descriptor refused');
      expect((await one<{ count: string }>(`SELECT count(*) FROM "btc_watched_address"`)).count).toBe(String(2 * GAP));
    });

    it('records an address that fails and reports the run as failed', async () => {
      await connect();
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      histories.set(hashOf(0, 0), [{ tx_hash: 'ab'.repeat(32), height: 0 }]);
      await expect(sync.syncAddresses()).rejects.toThrow('1 address(es) of BitcoinRegtest failed to sync');
      expect(await watched(address)).toMatchObject({
        status: 'error',
        last_error: expect.stringContaining('unknown transaction'),
      });
      expect(
        metrics.get('wallet_sync_bitcoin_address_syncs_total', { blockchain: 'BitcoinRegtest', result: 'error' }),
      ).toBe(1);
      // An address in error is tried again on the next run.
      histories.set(hashOf(0, 0), []);
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', last_error: null });
    });

    it('fails while Electrum is down', async () => {
      await expect(sync.syncAddresses()).rejects.toThrow('BitcoinRegtest Electrum not connected');
    });
  });

  describe('bounded requested addresses', () => {
    const method = (name: string) => mock.calls.filter((call) => call.method === name);

    it('leaves out a requested address with a too long history and follows it once a descriptor derives it', async () => {
      await connect();
      const address = account.address(0, 1);
      const hash = hashOf(0, 1);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      const funding = fundingTx([[address, 1_000n]]);
      addTx(funding);
      // One entry more than followed (the same transaction again and again: only the count matters).
      histories.set(
        hash,
        Array.from({ length: MAX_REQUESTED_ADDRESS_HISTORY + 1 }, () => ({ tx_hash: funding.txid, height: 0 })),
      );
      // Not a failure of the run.
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
      // No transaction read or written, no subscription kept, and the server asked to stop notifying.
      expect(method('blockchain.transaction.get')).toEqual([]);
      expect(await source.query(`SELECT * FROM "btc_transaction"`)).toEqual([]);
      expect(connection.isSubscribed(hash)).toBe(false);
      expect(method('blockchain.scripthash.unsubscribe')).toEqual([
        { method: 'blockchain.scripthash.unsubscribe', params: [hash] },
      ]);
      expect(log.messages('warn')).toContain('address refused');
      expect(
        metrics.get('wallet_sync_bitcoin_address_syncs_total', {
          blockchain: 'BitcoinRegtest',
          result: 'history_too_long',
        }),
      ).toBe(1);
      // Not read again: neither on the next run, nor on a notification, nor after a restart of the sync.
      sync.onStatus(hash, 'changed');
      await sync.syncAddresses();
      expect(method('blockchain.scripthash.get_history')).toHaveLength(1);
      const store = new BitcoinStore(db, 'BitcoinRegtest');
      expect((await store.allAddresses()).map((row) => row.address)).not.toContain(address);
      expect(await store.addressesByScripthash([hash])).toEqual([]);

      // The wallet's own descriptor derives it: it is synced again, whatever its history.
      await addDescriptor();
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', last_error: null, unconfirmed_balance: '1000' });
      expect(connection.isSubscribed(hash)).toBe(true);
    });

    it('drops the rows an address had before it was refused for its long history', async () => {
      await connect();
      const address = account.address(0, 1);
      const hash = hashOf(0, 1);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      const funding = fundingTx([[address, 1_000n]]);
      addTx(funding);
      histories.set(hash, [{ tx_hash: funding.txid, height: 0 }]);
      unspent.set(hash, [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 1_000 }]);
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', unconfirmed_balance: '1000' });
      // It grows past the limit.
      await setAddress(
        hash,
        Array.from({ length: MAX_REQUESTED_ADDRESS_HISTORY + 1 }, () => ({ tx_hash: funding.txid, height: 0 })),
        [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 1_000 }],
      );
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({
        status: 'error',
        last_error: HISTORY_TOO_LONG,
        confirmed_balance: '0',
        unconfirmed_balance: '0',
        electrum_status: null,
      });
      expect(await source.query(`SELECT * FROM "btc_address_transaction" WHERE "address" = $1`, [address])).toEqual([]);
      expect(await source.query(`SELECT * FROM "btc_utxo" WHERE "address" = $1`, [address])).toEqual([]);
      expect(await one(`SELECT count(*)::int AS "n" FROM "btc_transaction"`)).toEqual({ n: 1 });
    });

    it('syncs an address again when an account asked for it after its last sync, once', async () => {
      const ACCOUNT = '00000000-0000-4000-8000-0000000000a2';
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [ACCOUNT]);
      await connect();
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      const funding = fundingTx([[address, 1_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      await sync.syncAddresses();
      await sync.syncAddresses();
      expect(method('blockchain.scripthash.get_history')).toHaveLength(1);
      // An account asks for it (wallet-api answers it as not synced to that account until the next pass).
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('BitcoinRegtest', $1, $2)`,
        [ACCOUNT, address],
      );
      await sync.syncAddresses();
      expect(method('blockchain.scripthash.get_history')).toHaveLength(2);
      expect(
        await one(
          `SELECT w."synced_at" >= r."first_requested_at" AS "seen" FROM "btc_watched_address" w
           JOIN "btc_address_request" r ON r."address" = w."address"`,
        ),
      ).toEqual({ seen: true });
      // Once is enough.
      await sync.syncAddresses();
      expect(method('blockchain.scripthash.get_history')).toHaveLength(2);
    });

    it('stops watching requested addresses nobody asked for within their window, at most once per interval', async () => {
      const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [ACCOUNT]);
      await addDescriptor();
      // `used` and `abandoned` have a payment, `empty` an empty history, `never` was never synced, `current` is asked
      // for.
      const [used, current, never, empty, abandoned] = [10, 11, 12, 13, 14].map((index) => account.address(0, index));
      for (const address of [used, current, never, empty, abandoned]) {
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, now())`,
          [address, ACCOUNT],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('BitcoinRegtest', $1, $2)`,
          [ACCOUNT, address],
        );
      }
      const funding = fundingTx([
        [used, 3_000n],
        [abandoned, 4_000n],
      ]);
      addTx(funding);
      histories.set(hashOf(0, 10), [{ tx_hash: funding.txid, height: 0 }]);
      unspent.set(hashOf(0, 10), [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 3_000 }]);
      histories.set(hashOf(0, 14), [{ tx_hash: funding.txid, height: 0 }]);
      unspent.set(hashOf(0, 14), [{ tx_hash: funding.txid, tx_pos: 1, height: 0, value: 4_000 }]);
      await connect();
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 13))).toBe(true);

      // A month later nobody asked for `used`, `never`, and `empty` again; `never` has no scripthash. Nobody asked for
      // `abandoned` for longer than the window of addresses with activity.
      const ago = (days: number) => `now() - make_interval(days => ${days} + 1)`;
      const old = ago(REQUESTED_ADDRESSES_WINDOW_DAYS);
      const stale = [used, never, empty];
      for (const table of ['btc_watched_address', 'btc_address_request']) {
        await source.query(`UPDATE "${table}" SET "last_requested_at" = ${old} WHERE "address" = ANY($1::text[])`, [
          stale,
        ]);
        await source.query(
          `UPDATE "${table}" SET "last_requested_at" = ${ago(REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS)}
           WHERE "address" = $1`,
          [abandoned],
        );
      }
      await source.query(`UPDATE "btc_watched_address" SET "scripthash" = NULL WHERE "address" = $1`, [never]);
      // Within the interval nothing expires.
      await sync.syncAddresses();
      expect(await watched(empty)).toBeDefined();

      const later = Date.now() + EXPIRE_INTERVAL_MS + 1;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        await sync.syncAddresses();
      } finally {
        clock.mockRestore();
      }
      expect(await watched(empty)).toBeUndefined();
      expect(await watched(never)).toBeUndefined();
      expect(await watched(current)).toMatchObject({ status: 'synced' });
      // An address with activity stays within its longer window, with its balance and outputs: a wallet that comes
      // back after a month finds them at once.
      expect(await watched(used)).toMatchObject({ status: 'synced', unconfirmed_balance: '3000' });
      expect(await source.query(`SELECT "value" FROM "btc_utxo" WHERE "address" = $1`, [used])).toEqual([
        { value: '3000' },
      ]);
      expect(connection.isSubscribed(hashOf(0, 10))).toBe(true);
      // Past that window it goes as well, with its transactions and outputs (the transaction itself stays).
      expect(await watched(abandoned)).toBeUndefined();
      expect(await source.query(`SELECT * FROM "btc_utxo" WHERE "address" = $1`, [abandoned])).toEqual([]);
      expect(await source.query(`SELECT * FROM "btc_address_transaction" WHERE "address" = $1`, [abandoned])).toEqual(
        [],
      );
      expect(await one(`SELECT count(*)::int AS "n" FROM "btc_transaction" WHERE "txid" = $1`, [funding.txid])).toEqual(
        {
          n: 1,
        },
      );
      // The descriptor's own addresses stay, whenever they were requested.
      expect(await watched(account.address(0, 0))).toMatchObject({ status: 'synced' });
      expect(connection.isSubscribed(hashOf(0, 13))).toBe(false);
      expect(connection.isSubscribed(hashOf(0, 14))).toBe(false);
      expect(
        method('blockchain.scripthash.unsubscribe')
          .map((call) => call.params[0])
          .sort(),
      ).toEqual([hashOf(0, 13), hashOf(0, 14)].sort());
      // The expired requests of the deleted addresses go; the one of `used` stays with its first request time.
      expect(await source.query(`SELECT "address" FROM "btc_address_request" ORDER BY "address"`)).toEqual(
        [current, used].sort().map((address) => ({ address })),
      );
      expect(log.entries.find((entry) => entry.message === 'requested addresses expired')?.fields).toMatchObject({
        addresses: 2,
      });
    });
  });

  describe('reorgs', () => {
    async function confirmedPayment() {
      await connect();
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      await setChain(makeChain(101, 0, 0, chain));
      const funding = fundingTx([[address, 7_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 101 }]);
      unspent.set(hashOf(0, 0), [{ tx_hash: funding.txid, tx_pos: 0, height: 101, value: 7_000 }]);
      await sync.syncTip();
      await sync.syncAddresses();
      return { address, funding };
    }

    it('rolls back above the fork point and follows the new chain', async () => {
      const { address, funding } = await confirmedPayment();
      // Block 101 is replaced; the payment is now in block 102 of the new branch.
      const fork = makeChain(102, 5, 101, chain);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 102 }]);
      unspent.set(hashOf(0, 0), [{ tx_hash: funding.txid, tx_pos: 0, height: 102, value: 7_000 }]);
      await setChain(fork);
      await sync.syncTip();
      expect(log.messages('warn')).toContain('reorg rolled back');
      expect(log.entries.find((entry) => entry.message === 'reorg rolled back')?.fields).toMatchObject({
        forkHeight: 100,
        previousTip: 101,
        depth: 1,
        addresses: 1,
      });
      expect(metrics.get('wallet_sync_bitcoin_reorgs_total', { blockchain: 'BitcoinRegtest' })).toBe(1);
      expect(await watched(address)).toMatchObject({ status: 'pending', electrum_status: null });
      expect(await one(`SELECT "status", "block_height" FROM "btc_transaction"`)).toEqual({
        status: 'mempool',
        block_height: null,
      });
      expect(await one(`SELECT "block_height" FROM "btc_utxo"`)).toEqual({ block_height: null });
      expect(await one(`SELECT "hash" FROM "btc_block" WHERE "height" = 101`)).toEqual({ hash: fork[101].hash });
      await sync.syncAddresses();
      expect(await one(`SELECT "status", "block_height", "block_hash" FROM "btc_transaction"`)).toEqual({
        status: 'confirmed',
        block_height: 102,
        block_hash: fork[102].hash,
      });
      expect(await watched(address)).toMatchObject({ status: 'synced', confirmed_balance: '7000' });
    });

    it('rolls back the whole window when no stored block matches', async () => {
      await confirmedPayment();
      const deep = makeChain(103, 8, 50, chain);
      await setChain(deep);
      await sync.syncTip();
      const entry = log.entries.find((item) => item.message === 'reorg rolled back');
      expect(entry?.fields).toMatchObject({ forkHeight: 101 - DEPTH, previousTip: 101 });
      const blocks = await source.query(`SELECT "height", "hash" FROM "btc_block" ORDER BY "height"`);
      expect(blocks[blocks.length - 1]).toEqual({ height: 103, hash: deep[103].hash });
    });

    it('waits while the Electrum tip is below every stored block', async () => {
      await confirmedPayment();
      mock.newTip(50, chain[50].hex);
      await until(() => connection.tip?.height === 50);
      await sync.syncTip();
      expect(log.messages('warn')).not.toContain('reorg rolled back');
    });
  });

  describe('reconnect', () => {
    it('subscribes again after a lost connection and syncs what changed meanwhile', async () => {
      await connect();
      const address = account.address(0, 0);
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', electrum_status: null });
      mock.dropAll();
      await until(() => !connection.connected);
      const funding = fundingTx([[address, 2_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      mock.statuses.set(hashOf(0, 0), electrumStatus(histories.get(hashOf(0, 0)) as HistoryItem[]));
      triggers = [];
      await until(() => connection.connected && triggers.includes('addresses'));
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ unconfirmed_balance: '2000' });
      // A status equal to the stored one causes no new sync.
      const before = mock.calls.length;
      sync.onStatus(hashOf(0, 0), electrumStatus(histories.get(hashOf(0, 0)) as HistoryItem[]));
      await sync.syncAddresses();
      expect(mock.calls.slice(before).map((call) => call.method)).not.toContain('blockchain.scripthash.get_history');
    });
  });
});

describe('Mutex', () => {
  it('runs tasks one after the other, also after a failure', async () => {
    const mutex = new Mutex();
    const order: string[] = [];
    const first = mutex.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push('first');
      throw new Error('first failed');
    });
    const second = mutex.run(async () => {
      order.push('second');
      return 2;
    });
    await expect(first).rejects.toThrow('first failed');
    await expect(second).resolves.toBe(2);
    expect(order).toEqual(['first', 'second']);
  });
});
