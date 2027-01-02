import { Socket } from 'node:net';
import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import {
  MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
  REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS,
  REQUESTED_ADDRESSES_WINDOW_DAYS,
} from '../../../src/bitcoin/bitcoin-limits';
import {
  BitcoinChainSync,
  CONTROL_SCRIPTHASH,
  EXPIRE_INTERVAL_MS,
  FEE_TARGETS,
  MAX_GAP_ROUNDS,
  MAX_REQUESTED_ADDRESS_HISTORY,
  Mutex,
  PROBE_BATCH,
  REQUEST_CURSOR_MARGIN_MS,
} from '../../../src/sync/bitcoin/bitcoin-chain-sync';
import { HISTORY_TOO_LONG } from '../../../src/bitcoin/chain/address-request';
import { BitcoinSendStore } from '../../../src/bitcoin/bitcoin-send.store';
import { MAX_TIP_AGE_MS, buildChainAccountView } from '../../../src/bitcoin/chain/chain-account';
import { ChainStore, requestWatchedAddresses } from '../../../src/bitcoin/chain/chain.store';
import { AddressReloads, RELOADS_PER_PASS, RELOAD_ADDRESSES_PER_PASS } from '../../../src/sync/bitcoin/address-reloads';
import {
  BitcoinStore,
  QUARANTINE_MAX_SECONDS,
  QUARANTINE_MIN_SECONDS,
  QUARANTINE_TIMEOUT_SECONDS,
} from '../../../src/sync/bitcoin/bitcoin-store';
import { HistoryItem, electrumStatus, scripthash } from '../../../src/sync/bitcoin/chain-data';
import {
  Connector,
  ElectrumClient,
  ElectrumTimeoutError,
  socketConnector,
} from '../../../src/sync/bitcoin/electrum-client';
import { ElectrumConnection, SUBSCRIPTIONS_AT_ONCE } from '../../../src/sync/bitcoin/electrum-connection';
import type { PendingReload } from '../../../src/sync/balances/balance-reloads';
import { SyncDatabase } from '../../../src/sync/database';
import { JobRunner } from '../../../src/sync/job-runner';
import type { JobStateStore } from '../../../src/sync/job-state.store';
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
import { pollUntil } from '../../support/poll';
import { ultraAccountKey, ultraAddress, ultraDescriptor } from '../../ultra.fixtures';

const REGTEST = BITCOIN_NETWORKS.BitcoinRegtest;
const GAP = 3;
const DEPTH = 6;

/** The database as the sync service's role sees it. */
function syncRoleDatabase(): SyncDatabase {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', '-c role=wallet_sync');
  return SyncDatabase.connect(url.toString(), new MemoryLogger());
}

/** Polls until the check holds; no deadline of its own, and it ends with the test (test/support/poll.ts). */
const until = (check: () => boolean | Promise<boolean>) => pollUntil(check);

/** What the tests see of a client's request timer. */
type TimedClient = {
  pending: Map<number, { method: string; params: readonly unknown[]; timer?: NodeJS.Timeout }>;
  requestTimeoutMs: number;
  socket: Socket;
  startHeadTimer(): void;
};

/** Connects without the short request timeout of these tests, which bounds the connect as well. */
const connector: Connector = (endpoint) => socketConnector(endpoint, 60_000);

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
  /** The reloads of the balances that are open, and those the sync answered. */
  let reloading: PendingReload[];
  let answered: string[];
  const histories = new Map<string, HistoryItem[]>();
  const unspent = new Map<string, { tx_hash: string; tx_pos: number; height: number; value: number }[]>();
  const txs = new Map<string, string>();
  const account = testAccount(Buffer.alloc(32, 3));
  const hashOf = (chainIndex: number, index: number) => scripthash(account.script(chainIndex, index));
  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await source.query(sql, params))[0];
  const watched = (address: string) =>
    one<Record<string, unknown>>(`SELECT * FROM "btc_watched_address" WHERE "address" = $1`, [address]);
  /** Adds addresses as wallet-api does, one after the other (so they are requested in this order). */
  const insertAddresses = async (...addresses: string[]) => {
    for (const address of addresses) {
      await source.query(`INSERT INTO "btc_watched_address" ("blockchain", "address") VALUES ('BitcoinRegtest', $1)`, [
        address,
      ]);
    }
  };
  const endQuarantine = (address: string) =>
    source.query(
      `UPDATE "btc_watched_address" SET "next_retry_at" = now() - interval '1 second' WHERE "address" = $1`,
      [address],
    );
  /** The time of the database's clock when the test began. */
  let testStart: Date;
  /** Whether the quarantine of the address ends `seconds` after a moment of this test. */
  const quarantinedFor = async (address: string, seconds: number) =>
    (
      await one<{ holds: boolean }>(
        `SELECT "next_retry_at" BETWEEN $2::timestamptz + make_interval(secs => $3)
           AND clock_timestamp() + make_interval(secs => $3) AS "holds"
         FROM "btc_watched_address" WHERE "address" = $1`,
        [address, testStart, seconds],
      )
    ).holds;

  /** The connections whose request the server holds back until `release`, and the answers it then gives. */
  const held = new Set<Socket>();
  const releases: (() => void)[] = [];
  /**
   * An answer the server holds back until `release`: only such a request times out, and, on a serial server, a request
   * of another connection behind it that the test named with `timesOutBehindHeld`.
   */
  const hold = (socket: Socket, answer: () => unknown) =>
    new Promise((resolve) => {
      held.add(socket);
      releases.push(() => {
        held.delete(socket);
        resolve(answer());
      });
    });
  const release = () => releases.splice(0).forEach((end) => end());
  /** Requests (method and scripthash) that time out while they wait behind a held request of another connection. */
  const behindHeld: { method: string; hash: string }[] = [];
  const timesOutBehindHeld = (method: string, hash: string) => behindHeld.push({ method, hash });
  /** While set, no held request times out yet: the test lets it time out by clearing it. */
  let heldTimeoutsWait = false;
  /**
   * Whether the server holds back the oldest open request of the client: the held request itself, or one the test
   * named behind it. A reconnect handshake or a resubscription that merely queues behind a held request waits.
   */
  const holdsBack = (client: TimedClient, head: { method: string; params: readonly unknown[] }) =>
    mock.silent.has(head.method) ||
    [...held].some((socket) => !socket.destroyed && socket.remotePort === client.socket.localPort) ||
    (mock.serial &&
      held.size > 0 &&
      behindHeld.some(({ method, hash }) => method === head.method && hash === head.params[0]));
  /**
   * Lets the request timeout end only a request the server holds back: one that is merely slow on a busy machine waits
   * on (A38: a test never fails for a time). Answers that are on their way when the time is up are read first. The
   * client has no public setting that decides per request whether its timer ends it (only one fixed duration), so this
   * wraps its head timer.
   */
  const timeOnlyHeldRequests = () => {
    const client = ElectrumClient.prototype as unknown as TimedClient;
    const startHeadTimer = client.startHeadTimer;
    return jest.spyOn(client, 'startHeadTimer').mockImplementation(function (this: TimedClient) {
      const [entry] = this.pending;
      if (!entry || entry[1].timer) {
        return;
      }
      const [id, head] = entry;
      const expire = () => {
        if (this.pending.get(id) !== head) {
          return;
        }
        if (heldTimeoutsWait || !holdsBack(this, head)) {
          wait(5);
          return;
        }
        // The client's own timer ends the request, now without a further wait.
        const requestTimeoutMs = this.requestTimeoutMs;
        head.timer = undefined;
        this.requestTimeoutMs = 0;
        startHeadTimer.call(this);
        this.requestTimeoutMs = requestTimeoutMs;
      };
      const wait = (ms: number) => {
        head.timer = setTimeout(() => setImmediate(expire), ms);
      };
      wait(this.requestTimeoutMs);
    });
  };
  let timers: jest.SpyInstance;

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
        '"btc_wallet_descriptor", "btc_block", "btc_chain_tip", "btc_fee_estimate", "btc_address_request", ' +
        '"btc_address_owner", "btc_probe_turn"',
    );
    testStart = (await one<{ now: Date }>(`SELECT clock_timestamp() AS "now"`)).now;
    timers = timeOnlyHeldRequests();
    held.clear();
    releases.length = 0;
    behindHeld.length = 0;
    heldTimeoutsWait = false;
    histories.clear();
    unspent.clear();
    txs.clear();
    triggers = [];
    reloading = [];
    answered = [];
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
      undefined,
      undefined,
      {
        pending: () => reloading.filter(({ key }) => !answered.includes(key)),
        answered: (key) => void answered.push(key),
      },
    );
    connection = new ElectrumConnection(
      'BitcoinRegtest',
      { host: '127.0.0.1', port: mock.port },
      GENESIS,
      sync,
      log,
      metrics,
      { requestTimeoutMs: 1000, pingIntervalMs: 60_000, minBackoffMs: 10, maxBackoffMs: 20 },
      connector,
    );
  });

  afterEach(async () => {
    await connection.stop();
    await mock.close();
    await db.close();
    timers.mockRestore();
  });

  const connect = async () => {
    connection.start();
    await until(() => connection.connected);
  };
  /**
   * Waits until the connection is back after `mock.dropAll()` and has resubscribed every wanted scripthash. A refused
   * resubscription triggers a run at once (`onSubscribeFailed`), while the ones after it are still open: a run started
   * then is held (`WaitForResubscription`), and a scripthash not answered yet is not subscribed.
   */
  const reconnected = () =>
    until(
      () =>
        mock.connections === 2 && connection.connected && !connection.resubscribing && triggers.includes('addresses'),
    );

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

    it('stores the top of the mempool fee histogram with the estimates, and null for none or a damaged one', async () => {
      const histogram = () =>
        one<{ mempool_histogram: unknown }>(`SELECT "mempool_histogram" FROM "btc_fee_estimate"`).then(
          (row) => row.mempool_histogram,
        );
      await connect();
      // This mock does not know the method yet: the estimates are stored, the histogram is null.
      await sync.syncFees();
      expect(await histogram()).toBeNull();
      mock.handlers['mempool.get_fee_histogram'] = () => [
        [20.5, 3_000_000],
        [10, 2_000_000],
        [1, 50_000_000],
      ];
      await sync.syncFees();
      expect(await histogram()).toEqual([
        [20.5, 3_000_000],
        [10, 2_000_000],
      ]);
      mock.handlers['mempool.get_fee_histogram'] = () => [
        [1, 10],
        [2, 10],
      ];
      await sync.syncFees();
      expect(await histogram()).toBeNull();
      delete mock.handlers['mempool.get_fee_histogram'];
    });

    it('logs no warning when the server does not know the histogram method, and one for any other failure', async () => {
      const warnings = () => log.entries.filter((entry) => entry.message === 'mempool fee histogram not read');
      await connect();
      // Unknown method (JSON-RPC -32601): expected of a server without it, nothing logged.
      await sync.syncFees();
      expect(warnings()).toHaveLength(0);
      // Another error answer of the server: logged with the method and the error's name, the estimates still stored.
      mock.handlers['mempool.get_fee_histogram'] = () => {
        throw new Error('internal error');
      };
      await sync.syncFees();
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0].fields).toEqual({
        blockchain: 'BitcoinRegtest',
        method: 'mempool.get_fee_histogram',
        error: 'ElectrumError',
      });
      const row = await one<{ estimates: Record<string, number>; mempool_histogram: unknown }>(
        `SELECT "estimates", "mempool_histogram" FROM "btc_fee_estimate"`,
      );
      expect(row.estimates).toEqual({ '1': 12.345, '2': 12.345, '3': 12.345, '6': 12.345 });
      expect(row.mempool_histogram).toBeNull();
      delete mock.handlers['mempool.get_fee_histogram'];
    });

    describe('the lowest fee rate the node relays', () => {
      type Stored = { rate: number | null; readAt: Date };
      const stored = () => one<Stored | undefined>(`SELECT "rate", "read_at" AS "readAt" FROM "btc_relay_fee"`);
      /** The stored row after a run of the tip job and the refresh it started. */
      const run = async (): Promise<Stored | undefined> => {
        await sync.syncTip();
        await sync.relayFeeSettled();
        return stored();
      };
      const warnings = () => log.entries.filter((entry) => entry.message === 'relay fee not read');
      const gives = (answer: unknown) => {
        mock.handlers['blockchain.relayfee'] = () => {
          if (answer instanceof Error) {
            throw answer;
          }
          return answer;
        };
      };

      beforeEach(() => source.query('DELETE FROM "btc_relay_fee"'));

      it('is read with every run of the tip job: at the start, with a new block header, and after a reconnect', async () => {
        // BTC/kvB to sat/vB.
        gives(0.00001);
        await connect();
        expect(triggers.splice(0)).toContain('tip');
        const first = await run();
        expect(first?.rate).toBe(1);
        expect(first?.readAt.getTime()).toBeGreaterThanOrEqual(testStart.getTime());

        gives(0.000001);
        await setChain(makeChain(101, 0, 0, chain));
        expect(triggers.splice(0)).toContain('tip');
        expect((await run())?.rate).toBe(0.1);

        gives(0.00005);
        mock.dropAll();
        await until(() => mock.connections === 2 && connection.connected);
        expect(triggers).toContain('tip');
        expect((await run())?.rate).toBe(5);
        // The fee job does not read it.
        const reads = () => mock.calls.filter((call) => call.method === 'blockchain.relayfee').length;
        expect(reads()).toBe(3);
        await sync.syncFees();
        expect(reads()).toBe(3);
      });

      it('stays as it was read when a read fails, which is logged once and does not fail the tip', async () => {
        await connect();
        // The server refuses the method (electrs whose node user may not call `getnetworkinfo`), from the start on.
        gives(new Error('daemon error'));
        expect([await run(), await run()]).toEqual([undefined, undefined]);
        expect(warnings().map((entry) => entry.fields)).toEqual([
          { blockchain: 'BitcoinRegtest', method: 'blockchain.relayfee', error: 'ElectrumError' },
        ]);
        expect(await one(`SELECT "height" FROM "btc_chain_tip"`)).toEqual({ height: 100 });
        expect(sync.indexHealth()).toMatchObject({ status: 'ok' });

        gives(0.00001);
        const good = await run();
        expect(good?.rate).toBe(1);
        // A failure after a good read is logged again; the rate keeps the time it was read.
        gives(new Error('daemon error'));
        expect(await run()).toEqual(good);
        expect(warnings()).toHaveLength(2);
      });

      it('is stored as null with its time when the node answers without a positive number', async () => {
        await connect();
        for (const odd of ['0.00001', null, 0, -1]) {
          gives(0.00001);
          const good = (await run()) as Stored;
          gives(odd);
          const none = (await run()) as Stored;
          expect(none.rate).toBeNull();
          expect(none.readAt.getTime()).toBeGreaterThanOrEqual(good.readAt.getTime());
        }
        expect(warnings()).toEqual([]);
      });

      it('survives a failed write, which is logged once and does not fail the tip', async () => {
        await connect();
        gives(0.00001);
        const good = await run();
        const save = jest.spyOn(BitcoinStore.prototype, 'saveRelayFee').mockRejectedValue(new Error('write failed'));
        try {
          expect([await run(), await run()]).toEqual([good, good]);
        } finally {
          save.mockRestore();
        }
        expect(log.entries.filter((entry) => entry.message === 'relay fee not stored')).toEqual([
          expect.objectContaining({
            level: 'warn',
            fields: { blockchain: 'BitcoinRegtest', method: 'blockchain.relayfee', error: 'Error' },
          }),
        ]);
        expect(sync.indexHealth()).toMatchObject({ status: 'ok' });
        gives(0.00005);
        expect((await run())?.rate).toBe(5);
      });

      it('keeps the time of its answer when its write has to wait for a connection of the database', async () => {
        await connect();
        gives(0.00001);
        const WAIT = 61_000;
        const databaseNow = async () => (await one<{ now: Date }>(`SELECT clock_timestamp() AS "now"`)).now.getTime();
        const now = performance.now.bind(performance);
        let waited = 0;
        const clock = jest.spyOn(performance, 'now').mockImplementation(() => now() + waited);
        // Every transaction waits that long before the pool gives it a connection; after the answer there is only the one
        // that stores the rate.
        const transaction = db.transaction.bind(db);
        const pool = jest.spyOn(db, 'transaction').mockImplementation((work) => {
          waited += WAIT;
          return transaction(work);
        });
        try {
          const before = await databaseNow();
          const row = (await run()) as Stored;
          const after = await databaseNow();
          expect(row.rate).toBe(1);
          expect(row.readAt.getTime()).toBeLessThanOrEqual(after - WAIT);
          expect(row.readAt.getTime()).toBeGreaterThanOrEqual(before - WAIT - (after - before) - 1);
        } finally {
          pool.mockRestore();
          clock.mockRestore();
        }
        // Older than the bound of wallet-api from the start: it refuses nothing.
        const rate = (maxAgeMs: number) =>
          new BitcoinSendStore(source).underReadSnapshot('BitcoinRegtest', (tx) => tx.relayFeeRate(maxAgeMs));
        expect(await rate(MAX_TIP_AGE_MS)).toBeUndefined();
        expect(await rate(3_600_000)).toBe(1);
      });

      describe('read on a connection of its own, as the module builds it', () => {
        let feeConnection: ElectrumConnection;
        let runner: JobRunner;
        /** The height of the tip at the end of each run of the tip job. */
        let finished: number[];
        const reads = () => mock.calls.filter((call) => call.method === 'blockchain.relayfee').length;
        const disconnects = (role: string) =>
          metrics.get('wallet_sync_electrum_disconnects_total', { blockchain: 'BitcoinRegtest', connection: role });
        const open = (role: 'chain' | 'relayFee', requestTimeoutMs: number) =>
          new ElectrumConnection(
            'BitcoinRegtest',
            { host: '127.0.0.1', port: mock.port },
            GENESIS,
            sync,
            log,
            metrics,
            { requestTimeoutMs, pingIntervalMs: 60_000, minBackoffMs: 10, maxBackoffMs: 20 },
            connector,
            role,
          );
        /** The server holds back every answer to the read until `release`. */
        const holdReads = () => {
          mock.handlers['blockchain.relayfee'] = (_params, socket) => hold(socket, () => 0.00001);
        };

        beforeEach(() => {
          finished = [];
          // The interval never passes in a test: every run after the first one comes from an event.
          runner = new JobRunner(
            [
              {
                name: 'tip',
                intervalMs: 3_600_000,
                run: async () => {
                  await sync.syncTip();
                  finished.push((await one<{ height: number }>(`SELECT "height" FROM "btc_chain_tip"`)).height);
                },
              },
            ],
            {
              recordRun: async () => undefined,
              recordSuccess: async () => undefined,
              recordFailure: async () => undefined,
            } as unknown as JobStateStore,
            metrics,
            log,
            60_000,
          );
          sync = new BitcoinChainSync(
            { network: REGTEST, genesisHash: GENESIS, electrum: { host: '127.0.0.1', port: mock.port } },
            { gapLimit: GAP, reorgDepth: DEPTH, maxIndexLag: 2 },
            new BitcoinStore(db, 'BitcoinRegtest'),
            () => connection,
            metrics,
            log,
            (job) => runner.trigger(job),
            undefined,
            undefined,
            undefined,
            () => feeConnection,
          );
          connection = open('chain', 1000);
          feeConnection = open('relayFee', 200);
        });

        afterEach(async () => {
          await runner.stop();
          await feeConnection.stop();
          await sync.relayFeeSettled();
        });

        const startAll = async () => {
          feeConnection.start();
          await connect();
          await until(() => feeConnection.connected);
          runner.start();
          await until(() => finished.includes(100));
        };
        /** A new block header arrives, and a run of the tip job stores its tip and ends. */
        const nextBlock = async () => {
          const height = chain.length;
          await setChain(makeChain(height, 0, 0, chain));
          await until(() => finished.includes(height));
        };

        it('lets new headers through while the server holds back the answer, with one read under way', async () => {
          heldTimeoutsWait = true;
          holdReads();
          await startAll();
          await until(() => reads() === 1);
          await nextBlock();
          await nextBlock();
          expect(finished).toContain(102);
          expect(reads()).toBe(1);
          expect(await stored()).toBeUndefined();

          gives(0.00005);
          release();
          await until(async () => (await stored()) !== undefined);
          await nextBlock();
          await until(async () => (await stored())?.rate === 5);
        });

        it('lets new headers through while the write of the rate is blocked, with one refresh under way', async () => {
          gives(0.00001);
          const blocker = source.createQueryRunner();
          await blocker.startTransaction();
          try {
            await blocker.query('LOCK TABLE "btc_relay_fee" IN ACCESS EXCLUSIVE MODE');
            await startAll();
            await until(async () => {
              const { count } = await one<{ count: string }>(
                `SELECT count(*) FROM pg_locks WHERE "relation" = 'btc_relay_fee'::regclass AND NOT "granted"`,
              );
              return count === '1';
            });
            await nextBlock();
            await nextBlock();
            expect(reads()).toBe(1);
          } finally {
            await blocker.rollbackTransaction();
            await blocker.release();
          }
          await until(async () => (await stored())?.rate === 1);
          gives(0.00005);
          await nextBlock();
          await until(async () => (await stored())?.rate === 5);
        });

        it('closes only its own connection when the server does not answer, and reads again after it', async () => {
          gives(0.00001);
          await startAll();
          await sync.relayFeeSettled();
          const good = await stored();
          expect(good?.rate).toBe(1);

          holdReads();
          await nextBlock();
          // The reconnect brings the header again, and with it the next read, which times out as well.
          await until(() => (disconnects('relayFee') ?? 0) >= 2);
          await nextBlock();
          expect(connection.connected).toBe(true);
          expect(disconnects('chain')).toBeUndefined();
          expect(log.messages('error')).toEqual([]);
          expect(await stored()).toEqual(good);
          expect(warnings().map((entry) => entry.fields)).toEqual([
            { blockchain: 'BitcoinRegtest', method: 'blockchain.relayfee', error: 'ElectrumTimeoutError' },
          ]);

          gives(0.00005);
          await until(async () => (await stored())?.rate === 5);
        });

        it('ends no address run when it times out: a notified address is read in the same run', async () => {
          const address = account.address(0, 0);
          await insertAddresses(address);
          gives(0.00001);
          await startAll();
          await sync.relayFeeSettled();
          await sync.syncAddresses();
          expect(await watched(address)).toMatchObject({ status: 'synced', unconfirmed_balance: '0' });

          heldTimeoutsWait = true;
          holdReads();
          const before = reads();
          await nextBlock();
          await until(() => reads() > before);
          const funding = fundingTx([[address, 2_000n]]);
          addTx(funding);
          await setAddress(
            hashOf(0, 0),
            [{ tx_hash: funding.txid, height: 0 }],
            [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 2_000 }],
          );
          // The run has taken the notification and looks for its address when the read of the rate times out.
          const lookUp = BitcoinStore.prototype.addressesByScripthash;
          const spy = jest
            .spyOn(BitcoinStore.prototype, 'addressesByScripthash')
            .mockImplementationOnce(async function (this: BitcoinStore, hashes: readonly string[]) {
              heldTimeoutsWait = false;
              await until(() => (disconnects('relayFee') ?? 0) > 0);
              return lookUp.call(this, hashes);
            });
          try {
            await sync.syncAddresses();
          } finally {
            spy.mockRestore();
          }
          expect(await watched(address)).toMatchObject({ status: 'synced', unconfirmed_balance: '2000' });
        });

        it('ends with its connection when the service stops, and nothing is stored', async () => {
          heldTimeoutsWait = true;
          holdReads();
          await startAll();
          await until(() => reads() === 1);
          await runner.stop();
          await feeConnection.stop();
          await sync.relayFeeSettled();
          expect(await stored()).toBeUndefined();
        });
      });
    });

    it('stores payments in the mempool although the histogram call fails or times out on the shared connection', async () => {
      // One connection for the tip, the fees and the addresses: the case where the fee job shares the most with the
      // address sync.
      const mempoolRows = () =>
        source.query(`SELECT "txid", "status", "block_height" FROM "btc_transaction" ORDER BY "txid"`) as Promise<
          { txid: string; status: string; block_height: number | null }[]
        >;
      await addDescriptor();
      await connect();
      await sync.syncAddresses();

      // An error answer of the histogram: the fee run ends normally, the next address run stores the payment.
      mock.handlers['mempool.get_fee_histogram'] = () => {
        throw new Error('internal error');
      };
      await sync.syncFees();
      const first = fundingTx([[account.address(0, 0), 50_000n]]);
      addTx(first);
      await setAddress(
        hashOf(0, 0),
        [{ tx_hash: first.txid, height: 0, fee: 150 }],
        [{ tx_hash: first.txid, tx_pos: 0, height: 0, value: 50_000 }],
      );
      await until(() => triggers.includes('addresses'));
      await sync.syncAddresses();
      expect(await mempoolRows()).toEqual([{ txid: first.txid, status: 'mempool', block_height: null }]);

      // A timeout of the histogram closes the shared connection; the fee run still stores the estimates, and after
      // the reconnect the next address run stores the next payment in the mempool.
      delete mock.handlers['mempool.get_fee_histogram'];
      mock.silent.add('mempool.get_fee_histogram');
      triggers = [];
      await sync.syncFees();
      expect(
        (await one<{ estimates: Record<string, number> }>(`SELECT "estimates" FROM "btc_fee_estimate"`)).estimates,
      ).toEqual({ '1': 12.345, '2': 12.345, '3': 12.345, '6': 12.345 });
      expect(
        log.entries
          .filter((entry) => entry.message === 'mempool fee histogram not read')
          .map((entry) => entry.fields.error),
      ).toEqual(['ElectrumError', 'ElectrumTimeoutError']);
      await reconnected();
      const second = fundingTx([[account.address(0, 1), 20_000n]]);
      addTx(second);
      triggers = [];
      await setAddress(
        hashOf(0, 1),
        [{ tx_hash: second.txid, height: 0, fee: 120 }],
        [{ tx_hash: second.txid, tx_pos: 0, height: 0, value: 20_000 }],
      );
      await until(() => triggers.includes('addresses'));
      await sync.syncAddresses();
      expect(await mempoolRows()).toEqual(
        [
          { txid: first.txid, status: 'mempool', block_height: null },
          { txid: second.txid, status: 'mempool', block_height: null },
        ].sort((a, b) => a.txid.localeCompare(b.txid)),
      );
      expect(await watched(account.address(0, 1))).toMatchObject({ status: 'synced', unconfirmed_balance: '20000' });
      mock.silent.delete('mempool.get_fee_histogram');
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

    it('derives and watches the P2WSH addresses of a DFX Ultra 2-of-3 descriptor like any other descriptor', async () => {
      const [{ id }] = await source.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key")
         VALUES ('BitcoinRegtest', $1, $2) RETURNING "id"`,
        [ultraDescriptor(), ultraAccountKey(ultraDescriptor())],
      );
      await connect();
      await sync.syncAddresses();
      const rows = await source.query(
        `SELECT "chain", "derivation_index", "address", "scripthash", "status" FROM "btc_watched_address"
         ORDER BY "chain", "derivation_index"`,
      );
      expect(rows).toHaveLength(2 * GAP);
      for (const row of rows) {
        const derived = ultraAddress(row.chain, row.derivation_index);
        expect(row).toEqual({
          chain: row.chain,
          derivation_index: row.derivation_index,
          address: derived.address,
          scripthash: scripthash(derived.script),
          status: 'synced',
        });
      }
      // A payment to the first receive address extends the gap of the receive chain.
      const first = ultraAddress(0, 0);
      const funding = fundingTx([[first.address, 70_000n]]);
      addTx(funding);
      await setAddress(
        scripthash(first.script),
        [{ tx_hash: funding.txid, height: 0, fee: 150 }],
        [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 70_000 }],
      );
      await until(() => triggers.includes('addresses'));
      await sync.syncAddresses();
      expect(await watched(first.address)).toMatchObject({ status: 'synced', unconfirmed_balance: '70000' });
      expect(
        await one(`SELECT "next_receive_index", "next_change_index" FROM "btc_wallet_descriptor" WHERE "id" = $1`, [
          id,
        ]),
      ).toEqual({ next_receive_index: GAP + 1, next_change_index: GAP });
      await sync.syncAddresses();
      expect(await watched(ultraAddress(0, GAP).address)).toMatchObject({ status: 'synced' });
    });

    it('stops following the addresses of a descriptor deleted with its imported seed', async () => {
      const settle = async () => {
        await sync.syncAddresses();
        await sync.syncAddresses();
        expect(connection.watched()).toHaveLength(2 * GAP);
      };
      const id = await addDescriptor();
      await connect();
      await settle();
      // Deleting an imported seed cascades to its descriptor and their watched addresses. Without a notification the
      // hourly pass ends their subscriptions.
      await source.query(`DELETE FROM "btc_wallet_descriptor" WHERE "id" = $1`, [id]);
      await sync.syncAddresses();
      expect(connection.watched()).toHaveLength(2 * GAP);
      (sync as unknown as { nextExpiry: number }).nextExpiry = 0;
      await sync.syncAddresses();
      expect(connection.watched()).toEqual([]);
      expect(log.messages('info')).toContain('addresses without row unsubscribed');

      // A new descriptor of the same key is derived and followed again; a notification of one of its addresses after
      // the next deletion finds no row and books nothing, and the next hourly pass ends the subscriptions.
      const again = await addDescriptor();
      await settle();
      await source.query(`DELETE FROM "btc_wallet_descriptor" WHERE "id" = $1`, [again]);
      await setAddress(hashOf(0, 0), [], []);
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(true);
      expect(await source.query(`SELECT 1 FROM "btc_watched_address"`)).toEqual([]);
      (sync as unknown as { nextExpiry: number }).nextExpiry = 0;
      await sync.syncAddresses();
      expect(connection.watched()).toEqual([]);
    });

    it('sends no unsubscribe of addresses without row after a timeout of the run or while a reconnect resubscribes', async () => {
      const id = await addDescriptor();
      await connect();
      await sync.syncAddresses();
      await source.query(`DELETE FROM "btc_wallet_descriptor" WHERE "id" = $1`, [id]);
      const state = sync as unknown as { nextExpiry: number; runTimedOut: boolean };
      const resubscribing = jest.spyOn(connection, 'resubscribing', 'get').mockReturnValue(true);
      try {
        state.nextExpiry = 0;
        await sync.syncAddresses();
        expect(connection.watched()).toHaveLength(2 * GAP);
      } finally {
        resubscribing.mockRestore();
      }
      const orphans = (
        sync as unknown as { unsubscribeOrphans(hashes: readonly string[]): Promise<void> }
      ).unsubscribeOrphans.bind(sync);
      state.runTimedOut = true;
      await orphans(connection.watched());
      expect(connection.watched()).toHaveLength(2 * GAP);
      state.runTimedOut = false;
      await orphans(connection.watched());
      expect(connection.watched()).toEqual([]);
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

    it('shows an unconfirmed incoming payment with unconfirmed parents in history and balance, then confirmed', async () => {
      // The sender's transaction spends an output that is not confirmed and not stored here (Electrum height -1):
      // wallet-api does not spend it until it confirms, but history and balance show it at once, as pending.
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      const incoming = fundingTx([[address, 7_000n]]);
      addTx(incoming);
      histories.set(hashOf(0, 0), [{ tx_hash: incoming.txid, height: -1 }]);
      unspent.set(hashOf(0, 0), [{ tx_hash: incoming.txid, tx_pos: 0, height: -1, value: 7_000 }]);
      await sync.syncAddresses();
      expect(await one(`SELECT "status", "block_height", "unconfirmed_parents" FROM "btc_transaction"`)).toEqual({
        status: 'mempool',
        block_height: null,
        unconfirmed_parents: true,
      });
      expect(await watched(address)).toMatchObject({ confirmed_balance: '0', unconfirmed_balance: '7000' });

      // What the account route answers (the passkey wallet's history and balance).
      const store = new ChainStore(source);
      const view = async () =>
        buildChainAccountView({
          blockchain: 'BitcoinRegtest',
          addresses: [address],
          tip: await store.tip('BitcoinRegtest'),
          rows: await store.addresses('BitcoinRegtest', [address]),
          utxos: await store.utxos('BitcoinRegtest', [address]),
          history: await store.history('BitcoinRegtest', [address], 50),
          historyLimit: 50,
          now: Date.now(),
        });
      const pending = await view();
      expect(pending.balance).toEqual({ confirmed: 0, unconfirmed: 7_000, total: 7_000 });
      expect(pending.history).toEqual([
        expect.objectContaining({
          txid: incoming.txid,
          confirmed: false,
          height: null,
          direction: 'incoming',
          netAmount: 7_000,
        }),
      ]);
      expect(pending.utxos).toEqual([expect.objectContaining({ txid: incoming.txid, confirmed: false })]);

      // Confirmed in block 101: the same row turns confirmed.
      await setChain(makeChain(101, 0, 0, chain));
      await setAddress(
        hashOf(0, 0),
        [{ tx_hash: incoming.txid, height: 101 }],
        [{ tx_hash: incoming.txid, tx_pos: 0, height: 101, value: 7_000 }],
      );
      await sync.syncTip();
      await sync.syncAddresses();
      expect(await one(`SELECT "status", "block_height", "unconfirmed_parents" FROM "btc_transaction"`)).toEqual({
        status: 'confirmed',
        block_height: 101,
        unconfirmed_parents: false,
      });
      const confirmed = await view();
      expect(confirmed.balance).toEqual({ confirmed: 7_000, unconfirmed: 0, total: 7_000 });
      expect(confirmed.history).toEqual([
        expect.objectContaining({
          txid: incoming.txid,
          confirmed: true,
          height: 101,
          confirmations: 1,
          direction: 'incoming',
          netAmount: 7_000,
        }),
      ]);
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

    it('quarantines an address whose subscription the server refuses, syncs the others, and tries it again later', async () => {
      await connect();
      const address = account.address(0, 0);
      const other = account.address(0, 1);
      await insertAddresses(address, other);
      const funding = fundingTx([
        [address, 1_000n],
        [other, 2_000n],
      ]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      histories.set(hashOf(0, 1), [{ tx_hash: funding.txid, height: 0 }]);
      const original = mock.handlers['blockchain.scripthash.subscribe'];
      let refuse = true;
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
        if (refuse && params[0] === hashOf(0, 0)) {
          throw new Error('busy');
        }
        return original(params, socket);
      };
      // Both are read on probation; the subscription alone that confirms them is refused for one, and booked on it,
      // since the server answers the control request.
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(false);
      expect(connection.isSubscribed(hashOf(0, 1))).toBe(true);
      expect(await watched(address)).toMatchObject({
        status: 'error',
        failed_attempts: 1,
        last_error: 'ElectrumError: busy',
      });
      expect(await watched(other)).toMatchObject({ status: 'synced', unconfirmed_balance: '2000' });
      expect(metrics.get('wallet_sync_bitcoin_failing_addresses', { blockchain: 'BitcoinRegtest' })).toBe(1);
      // Not before its time.
      refuse = false;
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'error' });
      await endQuarantine(address);
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(true);
      expect(await watched(address)).toMatchObject({
        status: 'synced',
        unconfirmed_balance: '1000',
        failed_attempts: 0,
        next_retry_at: null,
      });
      expect(metrics.get('wallet_sync_bitcoin_failing_addresses', { blockchain: 'BitcoinRegtest' })).toBe(0);
    });

    it('quarantines an address whose resubscription fails at a reconnect, without losing the connection', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address, account.address(0, 1));
      await sync.syncAddresses();
      const original = mock.handlers['blockchain.scripthash.subscribe'];
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
        if (params[0] === hashOf(0, 0)) {
          throw new Error('history too large');
        }
        return original(params, socket);
      };
      triggers = [];
      mock.dropAll();
      await reconnected();
      expect(connection.isSubscribed(hashOf(0, 1))).toBe(true);
      // Back on probation without a failure counted, read alone, and its subscription alone refused: now it is booked.
      const reads = () =>
        mock.calls.filter((call) => call.method.endsWith('get_history') && call.params[0] === hashOf(0, 0));
      const before = reads().length;
      await sync.syncAddresses();
      expect(reads().length).toBe(before + 1);
      expect(log.messages('warn')).toContain('Electrum subscriptions failed, addresses back on probation');
      expect(await watched(address)).toMatchObject({
        status: 'error',
        failed_attempts: 1,
        last_error: 'ElectrumError: history too large',
      });
      expect(await quarantinedFor(address, QUARANTINE_MIN_SECONDS)).toBe(true);
      // A successful read after the pause does not reset the count: the refused subscription doubles the pause.
      await endQuarantine(address);
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'error', failed_attempts: 2 });
      expect(await quarantinedFor(address, 2 * QUARANTINE_MIN_SECONDS)).toBe(true);
      expect(mock.connections).toBe(2);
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

    // Finding wallet-api:bitcoin-chain:descriptor-registration-overrides-address-owner: a descriptor proves no control
    // of its keys, so the gap extension must not hand addresses another account owns to the account that registered it.
    it('neither links nor adds an address another account owns, and links one the descriptor’s account owns', async () => {
      const [holder, registrant] = ['00000000-0000-4000-8000-0000000000a5', '00000000-0000-4000-8000-0000000000a6'];
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2) ON CONFLICT DO NOTHING`, [
        holder,
        registrant,
      ]);
      const [watchedByHolder, expiredOfHolder, ownedByRegistrant] = [0, 1, 2].map((index) => account.address(0, index));
      // `holder` spent from the first two (the watch row of the second has expired since); `registrant` from the third.
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id") VALUES ('BitcoinRegtest', $1, $2)`,
        [watchedByHolder, holder],
      );
      await source.query(
        `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id")
         VALUES ('BitcoinRegtest', $1, $4), ('BitcoinRegtest', $2, $4), ('BitcoinRegtest', $3, $5)`,
        [watchedByHolder, expiredOfHolder, ownedByRegistrant, holder, registrant],
      );
      const id = (
        await source.query(
          `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
           VALUES ('BitcoinRegtest', $1, $2, ${fixtureAccountKeySql('$2')}) RETURNING "id"`,
          [registrant, account.descriptor],
        )
      )[0].id as string;
      await connect();
      await sync.syncAddresses();
      expect(await watched(watchedByHolder)).toMatchObject({ descriptor_id: null, wallet_account_id: holder });
      expect(
        await one(`SELECT count(*)::int AS "n" FROM "btc_watched_address" WHERE "address" = $1`, [expiredOfHolder]),
      ).toEqual({ n: 0 });
      expect(await watched(ownedByRegistrant)).toMatchObject({ descriptor_id: id, chain: 0, derivation_index: 2 });
      expect(await watched(account.address(1, 0))).toMatchObject({ descriptor_id: id, chain: 1, derivation_index: 0 });
      // The indexes move on past the addresses left out.
      expect(await one(`SELECT "next_receive_index" FROM "btc_wallet_descriptor" WHERE "id" = $1`, [id])).toEqual({
        next_receive_index: GAP,
      });
    });

    // README.md of wallet-api, "Hardware wallets": the coins of a key are read by the key alone, so each sync marks them.
    it('marks the coins of an address of an xpub wallet and stores what its account sees of the address', async () => {
      const holder = '00000000-0000-4000-8000-0000000000a7';
      const keyId = '00000000-0000-4000-8000-0000000000a9';
      const [address, plain] = [account.address(0, 0), account.address(0, 1)];
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [holder]);
      const wallet = await one<{ id: string }>(
        `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
         VALUES ($1, 'xpub', 'BitcoinRegtest', $2, 'key') RETURNING "id"`,
        [holder, account.descriptor],
      );
      await insertAddresses(address, plain);
      await source.query(`UPDATE "btc_watched_address" SET "key_id" = $1 WHERE "address" = $2`, [keyId, address]);
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('BitcoinRegtest', $1, $2)`,
        [holder, address],
      );
      await source.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
           "descriptor", "chain", "derivation_index") VALUES ($1, $2, 'BitcoinRegtest', $3, 'wpkh', $4, 0, 0)`,
        [wallet.id, holder, address, account.descriptor],
      );
      const state = () =>
        one(
          `SELECT "sync_state" AS "state", "used", "unconfirmed_balance"::int AS "unconfirmed" FROM "account_wallet_address"`,
        );
      const coins = () => source.query(`SELECT "address", "key_id" AS "keyId" FROM "btc_utxo" ORDER BY "vout"`);
      await connect();
      await sync.syncAddresses();
      expect(await state()).toEqual({ state: 'synced', used: false, unconfirmed: 0 });
      const funding = fundingTx([
        [address, 1_000n],
        [plain, 2_000n],
      ]);
      addTx(funding);
      [address, plain].forEach((_, index) => {
        histories.set(hashOf(0, index), [{ tx_hash: funding.txid, height: 0 }]);
        unspent.set(hashOf(0, index), [
          { tx_hash: funding.txid, tx_pos: index, height: 0, value: (index + 1) * 1_000 },
        ]);
      });
      await source.query(`UPDATE "btc_watched_address" SET "status" = 'pending'`);
      expect(await state()).toEqual({ state: 'pending', used: false, unconfirmed: 0 });
      await sync.syncAddresses();
      expect(await state()).toEqual({ state: 'synced', used: true, unconfirmed: 1_000 });
      expect(await coins()).toEqual([
        { address, keyId },
        { address: plain, keyId: null },
      ]);
      expect(
        await source.query(`SELECT "address" FROM "btc_address_transaction" WHERE "key_id" = $1`, [keyId]),
      ).toEqual([{ address }]);
      await source.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'history too long' WHERE "address" = $1`,
        [address],
      );
      expect(await state()).toMatchObject({ state: 'refused', used: false });
      await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [wallet.id]);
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
        // The sync service reads all four script types an imported seed registers (M-03 part B).
        last_error: expect.stringContaining('not an account descriptor of the types wpkh, tr, sh-wpkh, pkh'),
      });
      expect(log.messages('warn')).toContain('descriptor refused');
      expect((await one<{ count: string }>(`SELECT count(*) FROM "btc_watched_address"`)).count).toBe(String(2 * GAP));
    });

    it('quarantines a poison address with a growing pause and keeps the run successful', async () => {
      await connect();
      const address = account.address(0, 0);
      const other = account.address(0, 1);
      await insertAddresses(address, other);
      histories.set(hashOf(0, 0), [{ tx_hash: 'ab'.repeat(32), height: 0 }]);
      // The job does not fail on one address: /health stays healthy while the other addresses sync.
      await expect(sync.syncAddresses()).resolves.toBeUndefined();
      expect(await watched(address)).toMatchObject({
        status: 'error',
        failed_attempts: 1,
        last_error: expect.stringContaining('unknown transaction'),
      });
      expect(await watched(other)).toMatchObject({ status: 'synced' });
      expect(await quarantinedFor(address, QUARANTINE_MIN_SECONDS)).toBe(true);
      expect(
        metrics.get('wallet_sync_bitcoin_address_syncs_total', { blockchain: 'BitcoinRegtest', result: 'error' }),
      ).toBe(1);
      expect(metrics.get('wallet_sync_bitcoin_failing_addresses', { blockchain: 'BitcoinRegtest' })).toBe(1);
      expect(log.messages('warn')).toContain('address sync failed');
      // It is neither watched nor read again during its quarantine, also not on a notification.
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(false);
      const reads = () => mock.calls.filter((call) => call.method === 'blockchain.scripthash.get_history').length;
      const before = reads();
      sync.onStatus(hashOf(0, 0), 'changed');
      await sync.syncAddresses();
      expect(reads()).toBe(before);
      // Failing again doubles the pause.
      await endQuarantine(address);
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ failed_attempts: 2 });
      expect(await quarantinedFor(address, 2 * QUARANTINE_MIN_SECONDS)).toBe(true);
      // A successful sync ends the quarantine.
      histories.set(hashOf(0, 0), []);
      await endQuarantine(address);
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', last_error: null, failed_attempts: 0 });
    });

    it('caps the quarantine pause', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      await source.query(`UPDATE "btc_watched_address" SET "failed_attempts" = 40`);
      histories.set(hashOf(0, 0), [{ tx_hash: 'ab'.repeat(32), height: 0 }]);
      await sync.syncAddresses();
      expect(await quarantinedFor(address, QUARANTINE_MAX_SECONDS)).toBe(true);
    });

    it('fails the run, not the address, when the database fails', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      histories.set(hashOf(0, 0), [{ tx_hash: 'ab'.repeat(32), height: 0 }]);
      const store = new BitcoinStore(db, 'BitcoinRegtest');
      jest.spyOn(store, 'quarantine').mockRejectedValue(new Error('database down'));
      const broken = new BitcoinChainSync(
        { network: REGTEST, genesisHash: GENESIS, electrum: { host: '127.0.0.1', port: mock.port } },
        { gapLimit: GAP, reorgDepth: DEPTH, maxIndexLag: 2 },
        store,
        () => connection,
        metrics,
        log,
        (job) => triggers.push(job),
      );
      await expect(broken.syncAddresses()).rejects.toThrow('database down');
    });

    it('fails the run, not the address, when only the database fails while the address is written', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      const store = new BitcoinStore(db, 'BitcoinRegtest');
      jest.spyOn(store, 'saveAddressSync').mockRejectedValueOnce(new Error('database down'));
      const quarantine = jest.spyOn(store, 'quarantine');
      const broken = new BitcoinChainSync(
        { network: REGTEST, genesisHash: GENESIS, electrum: { host: '127.0.0.1', port: mock.port } },
        { gapLimit: GAP, reorgDepth: DEPTH, maxIndexLag: 2 },
        store,
        () => connection,
        metrics,
        log,
        (job) => triggers.push(job),
      );
      // The quarantine would work; the address is still not blamed for the database.
      await expect(broken.syncAddresses()).rejects.toThrow('database failed: Error: database down');
      expect(quarantine).not.toHaveBeenCalled();
      const row = await watched(address);
      expect(row).toMatchObject({ failed_attempts: 0, next_retry_at: null, last_error: null });
      expect(row.status).not.toBe('error');
      await broken.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
    });

    it('lets the tip sync run between two addresses of a long address run', async () => {
      await connect();
      const addresses = [0, 1, 2].map((index) => account.address(0, index));
      await insertAddresses(...addresses);
      // The second address is still read, outside the chain lock, until the tip run is done.
      let tipDone: () => void = () => undefined;
      const afterTip = new Promise<void>((resolve) => (tipDone = resolve));
      const transactions = BitcoinStore.prototype.transactions;
      let started = 0;
      const spy = jest.spyOn(BitcoinStore.prototype, 'transactions').mockImplementation(async function (
        this: BitcoinStore,
        txids: readonly string[],
      ) {
        if (++started === 2) {
          await afterTip;
        }
        return transactions.call(this, txids);
      });
      const reads = () => mock.calls.filter((call) => call.method === 'blockchain.scripthash.get_history').length;
      let runDone = false;
      const run = sync.syncAddresses().then(() => {
        runDone = true;
      });
      try {
        await until(() => started === 2);
        await sync.syncTip();
        // The tip waited for one address at most, not for the whole run.
        expect(runDone).toBe(false);
        expect(reads()).toBeLessThan(3);
        expect(await one(`SELECT "height" FROM "btc_chain_tip"`)).toEqual({ height: 100 });
      } finally {
        tipDone();
        spy.mockRestore();
      }
      await run;
      for (const address of addresses) {
        expect(await watched(address)).toMatchObject({ status: 'synced' });
      }
    });

    it('syncs the confirmed addresses first, the longest unsynced first, then those on probation', async () => {
      await connect();
      const [fresh, old, never] = [0, 1, 2].map((index) => account.address(0, index));
      await insertAddresses(fresh, old, never);
      await sync.syncAddresses();
      await source.query(
        `UPDATE "btc_watched_address" SET "status" = 'pending', "synced_at" = now() - make_interval(secs => $2)
         WHERE "address" = $1`,
        [old, 600],
      );
      await source.query(
        `UPDATE "btc_watched_address" SET "status" = 'pending', "synced_at" = now() WHERE "address" = $1`,
        [fresh],
      );
      await source.query(
        `UPDATE "btc_watched_address" SET "status" = 'pending', "synced_at" = NULL WHERE "address" = $1`,
        [never],
      );
      const before = mock.calls.length;
      await sync.syncAddresses();
      const order = mock.calls
        .slice(before)
        .filter((call) => call.method === 'blockchain.scripthash.get_history')
        .map((call) => call.params[0]);
      expect(order).toEqual([hashOf(0, 1), hashOf(0, 0), hashOf(0, 2)]);
    });

    describe('requested addresses of many accounts', () => {
      const FLOODERS = [1, 2, 3].map((n) => `00000000-0000-4000-8000-0000000000f${n}`);
      const VICTIM = '00000000-0000-4000-8000-0000000000fa';
      /** The account asked for the address `minutesAgo` minutes ago, as wallet-api records it. */
      const askedFor = async (walletAccountId: string, address: string, minutesAgo: number) => {
        const at = `now() - make_interval(mins => $3::int)`;
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "first_requested_at",
             "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, ${at}, ${at}) ON CONFLICT DO NOTHING`,
          [address, walletAccountId, minutesAgo],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id", "first_requested_at",
             "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, ${at}, ${at})`,
          [address, walletAccountId, minutesAgo],
        );
      };
      const probation = async () =>
        (await new BitcoinStore(db, 'BitcoinRegtest').probationAddresses(100)).map((row) => row.address);

      beforeEach(async () => {
        for (const id of [...FLOODERS, VICTIM]) {
          await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
        }
      });

      it("reads an account's first address within one pass while other accounts keep asking for theirs", async () => {
        await connect();
        // Each flooding account asked for 30 addresses an hour ago: 90 in all, more than four passes of the probe.
        const flooded = FLOODERS.map((_, n) => Array.from({ length: 30 }, (__, i) => account.address(0, n * 30 + i)));
        for (const [n, addresses] of flooded.entries()) {
          for (const address of addresses) {
            await askedFor(FLOODERS[n], address, 60);
          }
        }
        // The victim asks for one new address, through the same path as account, balance-history, and prepare.
        const victim = account.address(1, 0);
        await requestWatchedAddresses(source, 'BitcoinRegtest', VICTIM, [victim], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        // Then the flooding accounts ask for all their addresses again, which put them first before this change.
        for (const [n, addresses] of flooded.entries()) {
          await requestWatchedAddresses(
            source,
            'BitcoinRegtest',
            FLOODERS[n],
            addresses,
            MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
          );
        }
        await sync.syncAddresses();
        // Here (no descriptors, no failed addresses, no timeouts) the first turn holds one address of each of the four
        // accounts, which fits in one probe batch: the victim's first address is read in the first pass, however many
        // addresses the others asked for, or how often.
        expect(FLOODERS.length + 1).toBeLessThanOrEqual(PROBE_BATCH);
        expect(await watched(victim)).toMatchObject({ status: 'synced' });
        const synced = await source.query(
          `SELECT "wallet_account_id" AS "account", count(*)::int AS "n" FROM "btc_watched_address"
           WHERE "synced_at" IS NOT NULL GROUP BY "wallet_account_id" ORDER BY "wallet_account_id"`,
        );
        // The pass read PROBE_BATCH addresses in turns: the victim's one, and the rest shared by the flooding accounts.
        expect(synced).toEqual([
          { account: FLOODERS[0], n: 7 },
          { account: FLOODERS[1], n: 6 },
          { account: FLOODERS[2], n: 6 },
          { account: VICTIM, n: 1 },
        ]);
      });

      it('takes the requested addresses in turns of their accounts, oldest first request first', async () => {
        const [x1, x2, x3, y1, y2, shared, loose] = [0, 1, 2, 3, 4, 5, 6].map((index) => account.address(0, index));
        // X asked for three addresses long ago and asks for them again now; Y asked later for two.
        await askedFor(FLOODERS[0], x1, 60);
        await askedFor(FLOODERS[0], x2, 59);
        await askedFor(FLOODERS[0], x3, 58);
        await askedFor(FLOODERS[1], y1, 30);
        await askedFor(FLOODERS[1], y2, 29);
        await source.query(`UPDATE "btc_watched_address" SET "last_requested_at" = now()`);
        await source.query(`UPDATE "btc_address_request" SET "last_requested_at" = now()`);
        // An address the victim asked for first (its first turn) and X last: it takes its earliest turn.
        await askedFor(VICTIM, shared, 10);
        await askedFor(FLOODERS[0], shared, 5);
        // An address without any request is a turn of its own.
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "first_requested_at")
           VALUES ('BitcoinRegtest', $1, now() - interval '20 minutes')`,
          [loose],
        );
        expect(await probation()).toEqual([x1, y1, loose, shared, x2, y2, x3]);
        // An address that failed before comes after those that never did, in turns of its own.
        await source.query(
          `UPDATE "btc_watched_address" SET "failed_attempts" = 1, "status" = 'error', "last_error" = 'busy', "scripthash" = 'x'
           WHERE "address" = ANY($1::text[])`,
          [[x1, y1]],
        );
        expect(await probation()).toEqual([x2, y2, loose, shared, x3, x1, y1]);
      });

      it('takes the turn and the time of one request, so an account asking later cannot lend an older time', async () => {
        const [x1, b1, v1] = [0, 1, 2].map((index) => account.address(0, index));
        // X asked for x1, then b1 (its second turn); the victim asked for v1; a new account B asks for b1 last (its
        // first turn). b1 takes B's turn with B's time, not X's older time.
        await askedFor(FLOODERS[0], x1, 60);
        await askedFor(FLOODERS[0], b1, 50);
        await askedFor(VICTIM, v1, 30);
        await askedFor(FLOODERS[1], b1, 10);
        expect(await probation()).toEqual([x1, v1, b1]);
      });

      it('reads a first address after at most one read of each account that waited before it, across passes', async () => {
        await connect();
        // More accounts than one probe batch asked for four addresses each an hour ago: their backlog takes five passes.
        const many = Array.from(
          { length: PROBE_BATCH + 1 },
          (_, n) => `00000000-0000-4000-8000-0000000001${n.toString(16).padStart(2, '0')}`,
        );
        const backlog = many.map((_, n) => Array.from({ length: 4 }, (__, i) => account.address(0, n * 4 + i)));
        for (const [n, id] of many.entries()) {
          await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
          for (const address of backlog[n]) {
            await askedFor(id, address, 60);
          }
        }
        // The victim asks for one new address; then the others ask for all of theirs again.
        const victim = account.address(1, 0);
        await requestWatchedAddresses(source, 'BitcoinRegtest', VICTIM, [victim], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        for (const [n, id] of many.entries()) {
          await requestWatchedAddresses(source, 'BitcoinRegtest', id, backlog[n], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        }
        const syncedPerAccount = async () =>
          (
            await source.query(
              `SELECT "wallet_account_id" AS "account", count(*)::int AS "n" FROM "btc_watched_address"
               WHERE "synced_at" IS NOT NULL GROUP BY "wallet_account_id"`,
            )
          ).map((row: { n: number }) => row.n);
        // Pass 1: the first turn of the PROBE_BATCH + 1 accounts that asked earlier fills the batch.
        await sync.syncAddresses();
        expect(await watched(victim)).toMatchObject({ status: 'pending' });
        expect(await syncedPerAccount()).toEqual(Array(PROBE_BATCH).fill(1));
        // Pass 2: the accounts that were read are due from their read on, after the victim; the one account that was
        // not read yet and then the victim come first. Here (no descriptors, no failed addresses, no timeouts) at most
        // one address of each of the PROBE_BATCH + 1 accounts is read before the victim's: within two passes.
        await sync.syncAddresses();
        expect(await watched(victim)).toMatchObject({ status: 'synced' });
        const counts = await syncedPerAccount();
        expect(counts.reduce((sum: number, n: number) => sum + n, 0)).toBe(2 * PROBE_BATCH);
        expect(Math.max(...counts)).toBeLessThanOrEqual(2);
        // The others keep taking turns: pass 3 reads a further address of each account in the order they were read.
        await sync.syncAddresses();
        expect(Math.max(...(await syncedPerAccount()))).toBeLessThanOrEqual(3);
      });

      it('takes the turn of an account also when the read of its address fails', async () => {
        await connect();
        const [x1, x2, v1] = [0, 1, 2].map((index) => account.address(0, index));
        // The server refuses x1.
        mock.handlers['blockchain.scripthash.get_history'] = ([hash]) => {
          if (hash === hashOf(0, 0)) {
            throw new Error('busy');
          }
          return histories.get(hash as string) ?? [];
        };
        await askedFor(FLOODERS[0], x1, 60);
        await sync.syncAddresses();
        expect(await watched(x1)).toMatchObject({ status: 'error', failed_attempts: 1 });
        // X asked for x2 before the victim asked for v1, but X's turn was taken by the failed read after both.
        await askedFor(FLOODERS[0], x2, 59);
        await askedFor(VICTIM, v1, 30);
        expect(await probation()).toEqual([v1, x2]);
      });
    });

    it('books nothing on the addresses while the server fails, and syncs them once it recovers', async () => {
      await connect();
      const [first, second] = [0, 1].map((index) => account.address(0, index));
      await insertAddresses(first, second);
      const funding = fundingTx([
        [first, 1_000n],
        [second, 2_000n],
      ]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      histories.set(hashOf(0, 1), [{ tx_hash: funding.txid, height: 0 }]);
      // The node behind electrs restarts: every transaction lookup fails, the control request's as well.
      const lookup = mock.handlers['blockchain.transaction.get'];
      mock.handlers['blockchain.transaction.get'] = () => {
        throw new Error('daemon not available');
      };
      // The control request before the first requested address fails: none is read.
      await expect(sync.syncAddresses()).rejects.toThrow(
        'BitcoinRegtest Electrum server failing: control request before a requested address',
      );
      expect(log.messages('warn')).toContain('Electrum control request failed');
      expect(mock.calls.filter((call) => call.method === 'blockchain.scripthash.get_history')).toEqual([]);
      for (const address of [first, second]) {
        expect(await watched(address)).toMatchObject({ status: 'pending', failed_attempts: 0, next_retry_at: null });
      }
      mock.handlers['blockchain.transaction.get'] = lookup;
      await sync.syncAddresses();
      expect(await watched(first)).toMatchObject({ status: 'synced', unconfirmed_balance: '1000' });
      expect(await watched(second)).toMatchObject({ status: 'synced', unconfirmed_balance: '2000' });
    });

    it('books no refused resubscription on the addresses when the server fails the control request', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      await sync.syncAddresses();
      const original = mock.handlers['blockchain.scripthash.subscribe'];
      let refuse = true;
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
        if (refuse) {
          throw new Error('busy');
        }
        return original(params, socket);
      };
      const coinbase = mock.handlers['blockchain.transaction.id_from_pos'];
      delete mock.handlers['blockchain.transaction.id_from_pos'];
      triggers = [];
      mock.dropAll();
      await reconnected();
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      expect(log.messages('warn')).toContain('Electrum subscriptions failed at the server');
      // Once the server works again, the address is subscribed again.
      refuse = false;
      mock.handlers['blockchain.transaction.id_from_pos'] = coinbase;
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(true);
    });

    it('reads an address asked for while its resubscription and the control request failed, also after long', async () => {
      const ACCOUNT = '00000000-0000-4000-8000-0000000000a3';
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [ACCOUNT]);
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      await sync.syncAddresses();
      await sync.syncAddresses();
      const original = mock.handlers['blockchain.scripthash.subscribe'];
      let refuse = true;
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
        if (refuse) {
          throw new Error('busy');
        }
        return original(params, socket);
      };
      const coinbase = mock.handlers['blockchain.transaction.id_from_pos'];
      delete mock.handlers['blockchain.transaction.id_from_pos'];
      triggers = [];
      mock.dropAll();
      await reconnected();
      // An account asks for the address while it stays confirmed but unsubscribed (nothing booked on it).
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('BitcoinRegtest', $1, $2)`,
        [ACCOUNT, address],
      );
      // The failure lasts longer than the cursor's margin: every pass of it sees the database time twice the margin on.
      const requestedSinceSync = BitcoinStore.prototype.requestedSinceSync;
      const later = jest.spyOn(BitcoinStore.prototype, 'requestedSinceSync').mockImplementation(async function (
        this: BitcoinStore,
        since: Date | null,
      ) {
        const answer = await requestedSinceSync.call(this, since);
        return { ...answer, now: new Date(answer.now.getTime() + 2 * REQUEST_CURSOR_MARGIN_MS) };
      });
      try {
        for (let pass = 0; pass < 3; pass++) {
          await sync.syncAddresses();
        }
      } finally {
        later.mockRestore();
      }
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(false);
      expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      const seen = () =>
        one(
          `SELECT w."synced_at" >= r."first_requested_at" AS "seen" FROM "btc_watched_address" w
           JOIN "btc_address_request" r ON r."address" = w."address" WHERE r."wallet_account_id" = $1`,
          [ACCOUNT],
        );
      expect(await seen()).toEqual({ seen: false });
      // The server recovers: the address is subscribed again and read for the request, so the account sees it.
      refuse = false;
      mock.handlers['blockchain.transaction.id_from_pos'] = coinbase;
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 0))).toBe(true);
      expect(await seen()).toEqual({ seen: true });
    });

    it('sends many refused resubscriptions on a working server to probation, which books them one by one', async () => {
      await connect();
      const addresses = Array.from({ length: 5 }, (_, index) => account.address(0, index));
      await insertAddresses(...addresses);
      await sync.syncAddresses();
      const original = mock.handlers['blockchain.scripthash.subscribe'];
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
        // The server works: the control script is subscribed, the addresses are refused.
        if (params[0] !== CONTROL_SCRIPTHASH) {
          throw new Error('busy');
        }
        return original(params, socket);
      };
      triggers = [];
      mock.dropAll();
      await reconnected();
      await sync.syncAddresses();
      // Each was read alone and refused alone: booked once, so they are not retried every run.
      for (const address of addresses) {
        expect(await watched(address)).toMatchObject({ status: 'error', failed_attempts: 1 });
      }
      const calls = mock.calls.length;
      await sync.syncAddresses();
      expect(mock.calls.slice(calls).filter((call) => call.method.startsWith('blockchain.scripthash'))).toEqual([]);
    });

    it('stores a header that a rollback removed while the address was read', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      const funding = fundingTx([[address, 5_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 99 }]);
      await sync.syncTip();
      // The block is cached when the address is read, and gone when the lock is taken for its write.
      const store = new BitcoinStore(db, 'BitcoinRegtest');
      const blocksAt = store.blocksAt.bind(store);
      let lookups = 0;
      jest.spyOn(store, 'blocksAt').mockImplementation(async (heights) => {
        if (++lookups === 2) {
          await source.query(`DELETE FROM "btc_block" WHERE "height" = 99`);
        }
        return blocksAt(heights);
      });
      const reading = new BitcoinChainSync(
        { network: REGTEST, genesisHash: GENESIS, electrum: { host: '127.0.0.1', port: mock.port } },
        { gapLimit: GAP, reorgDepth: DEPTH, maxIndexLag: 2 },
        store,
        () => connection,
        metrics,
        log,
        (job) => triggers.push(job),
      );
      await reading.syncAddresses();
      expect(lookups).toBe(2);
      expect(await one(`SELECT "block_hash" FROM "btc_transaction"`)).toEqual({ block_hash: chain[99].hash });
      expect(await one(`SELECT "hash" FROM "btc_block" WHERE "height" = 99`)).toEqual({ hash: chain[99].hash });
    });

    it('fails while Electrum is down', async () => {
      await expect(sync.syncAddresses()).rejects.toThrow('BitcoinRegtest Electrum not connected');
    });
  });

  describe('the reload of the balances', () => {
    const PRF = '00000000-0000-4000-8000-0000000000e1';
    const PASSWORD = '00000000-0000-4000-8000-0000000000e2';
    const wrong = '77777';
    /** Nothing at the server tells of it: the stored balance of these addresses is wrong. */
    const spoil = (...addresses: string[]) =>
      source.query(`UPDATE "btc_watched_address" SET "confirmed_balance" = $2 WHERE "address" = ANY($1::text[])`, [
        addresses,
        wrong,
      ]);
    const balanceOf = async (address: string) => (await watched(address)).confirmed_balance;
    const ask = (accountId: string, at = 1) => reloading.push({ key: `${accountId}:${at}`, accountId });

    beforeEach(async () => {
      await source.query(
        `INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')
         ON CONFLICT DO NOTHING`,
        [PRF, PASSWORD],
      );
      // The first account has a descriptor, the second one an address it asked for.
      const id = await addDescriptor();
      await source.query(`UPDATE "btc_wallet_descriptor" SET "wallet_account_id" = $2 WHERE "id" = $1`, [id, PRF]);
      await requestWatchedAddresses(
        source,
        'BitcoinRegtest',
        PASSWORD,
        [account.address(0, 50)],
        MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
      );
      await connect();
      await sync.syncAddresses();
      await sync.syncAddresses();
      await sync.syncAddresses();
    });

    it.each([
      ['PRF account with a descriptor', PRF, PASSWORD, [0, 1, 2].map((index) => account.address(0, index))],
      ['password account with a requested address', PASSWORD, PRF, [account.address(0, 50)]],
    ])(
      'reads every address of a %s again, and none of another account',
      async (_name, accountId, _other, addresses) => {
        const others = [0, 1, 2, 50]
          .map((index) => account.address(0, index))
          .filter((each) => !addresses.includes(each));
        await spoil(...addresses, ...others);
        // Without a reload nothing reads them: the server told of no change.
        await sync.syncAddresses();
        expect(await balanceOf(addresses[0])).toBe(wrong);
        ask(accountId);
        await sync.syncAddresses();
        expect(answered).toEqual([`${accountId}:1`]);
        for (const address of addresses) {
          expect([address, await balanceOf(address)]).toEqual([address, '0']);
        }
        for (const address of others) {
          expect([address, await balanceOf(address)]).toEqual([address, wrong]);
        }
      },
    );

    it('answers only once the last address is stored: one the server cannot read keeps the reload open', async () => {
      const read = mock.handlers['blockchain.scripthash.get_history'];
      const broken = account.address(0, 1);
      await spoil(broken);
      mock.handlers['blockchain.scripthash.get_history'] = (params, socket) => {
        if (params[0] === hashOf(0, 1)) {
          throw new Error('cannot read');
        }
        return read(params, socket);
      };
      ask(PRF);
      await sync.syncAddresses();
      expect(answered).toEqual([]);
      expect(await balanceOf(broken)).toBe(wrong);
      mock.handlers['blockchain.scripthash.get_history'] = read;
      await endQuarantine(broken);
      await sync.syncAddresses();
      await sync.syncAddresses();
      expect(answered).toEqual([`${PRF}:1`]);
      expect(await balanceOf(broken)).toBe('0');
    });

    it('stays open while the server is not connected, and is answered at once without an address', async () => {
      const nobody = '00000000-0000-4000-8000-0000000000e3';
      await connection.stop();
      ask(PRF);
      ask(nobody);
      await expect(sync.syncAddresses()).rejects.toThrow('not connected');
      expect(answered).toEqual([`${nobody}:1`]);
    });

    it('goes on with the next run at once while more addresses are left than one pass reads', async () => {
      const many = Array.from({ length: RELOAD_ADDRESSES_PER_PASS + 1 }, (_, index) => account.address(0, 100 + index));
      await insertAddresses(...many);
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT 'BitcoinRegtest', $1, unnest($2::text[])`,
        [PASSWORD, many],
      );
      await source.query(
        `UPDATE "btc_watched_address" w SET "scripthash" = data."hash", "status" = 'synced', "synced_at" = now(),
           "electrum_status" = NULL
         FROM unnest($1::text[], $2::text[]) AS data("address", "hash") WHERE w."address" = data."address"`,
        [many, many.map((_, index) => hashOf(0, 100 + index))],
      );
      // A new connection of the service loads and subscribes them.
      mock.dropAll();
      await until(() => connection.connected && mock.connections === 2 && !connection.resubscribing);
      while (connection.subscribed < many.length) {
        await sync.syncAddresses();
      }
      await spoil(...many);
      triggers.length = 0;
      ask(PASSWORD);
      await sync.syncAddresses();
      expect(answered).toEqual([]);
      expect(triggers).toContain('addresses');
      await sync.syncAddresses();
      expect(answered).toEqual([`${PASSWORD}:1`]);
      const left = await one<{ n: number }>(
        `SELECT count(*)::int AS "n" FROM "btc_watched_address" WHERE "confirmed_balance" = $1`,
        [wrong],
      );
      expect(left.n).toBe(0);
    });

    /** The scripthashes whose history the server is asked for from now on; `first` runs before the first answer. */
    const readsFrom = (first: () => unknown): string[] => {
      const read = mock.handlers['blockchain.scripthash.get_history'];
      const reads: string[] = [];
      mock.handlers['blockchain.scripthash.get_history'] = (params, socket) => {
        reads.push(params[0] as string);
        const begun = reads.length === 1 ? first() : undefined;
        return begun instanceof Promise ? begun.then(() => read(params, socket)) : read(params, socket);
      };
      return reads;
    };
    /** A payment in the mempool the server knows and tells of with the next notification. */
    const pay = (address: string, hash: string, value: number) => {
      const funding = fundingTx([[address, BigInt(value)]]);
      addTx(funding);
      histories.set(hash, [{ tx_hash: funding.txid, height: 0 }]);
      unspent.set(hash, [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value }]);
      return () => mock.notify(hash, electrumStatus(histories.get(hash)));
    };

    it('reads a change that arrives during the pass before the remaining addresses of the reload', async () => {
      const notify = pay(account.address(0, 50), hashOf(0, 50), 7_000);
      // The last address of the pass, which also waits for a reload of its own.
      await source.query(`UPDATE "btc_watched_address" SET "synced_at" = now() WHERE "address" = $1`, [
        account.address(0, 50),
      ]);
      // The server tells of the payment before it answers the first address of the reload.
      const reads = readsFrom(notify);
      ask(PRF);
      ask(PASSWORD);
      await sync.syncAddresses();
      expect(reads).toHaveLength(2 * GAP + 1);
      expect(reads[1]).toBe(hashOf(0, 50));
      expect(await watched(account.address(0, 50))).toMatchObject({ unconfirmed_balance: '7000' });
      // The same pass goes on with the reload, and the change counts for the one that waited for it.
      expect(answered).toEqual([`${PASSWORD}:1`, `${PRF}:1`]);
    });

    it('reads a changed address of the reload itself once, and lets the next run extend the gap', async () => {
      const last = account.address(0, GAP - 1);
      const notify = pay(last, hashOf(0, GAP - 1), 7_000);
      await source.query(`UPDATE "btc_watched_address" SET "synced_at" = now() WHERE "address" = $1`, [last]);
      const reads = readsFrom(notify);
      triggers.length = 0;
      ask(PRF);
      await sync.syncAddresses();
      expect(reads).toHaveLength(2);
      expect(reads[1]).toBe(hashOf(0, GAP - 1));
      expect(answered).toEqual([]);
      expect(triggers).toContain('addresses');
      await sync.syncAddresses();
      await sync.syncAddresses();
      expect(answered).toEqual([`${PRF}:1`]);
      expect(reads.filter((hash) => hash === hashOf(0, GAP - 1))).toHaveLength(1);
      expect(await one(`SELECT "next_receive_index" FROM "btc_wallet_descriptor"`)).toEqual({
        next_receive_index: 2 * GAP,
      });
    });

    it('reads what a reorg left before the remaining addresses of the reload', async () => {
      const [address, hash] = [account.address(0, 50), hashOf(0, 50)];
      await setChain(makeChain(101, 0, 0, chain));
      await sync.syncTip();
      const notify = pay(address, hash, 7_000);
      const [{ tx_hash }] = histories.get(hash);
      histories.set(hash, [{ tx_hash, height: 101 }]);
      unspent.set(hash, [{ tx_hash, tx_pos: 0, height: 101, value: 7_000 }]);
      notify();
      await until(() => triggers.includes('addresses'));
      await sync.syncAddresses();
      expect(await balanceOf(address)).toBe('7000');
      // Block 101 is replaced and the payment back in the mempool; the server tells of the new tip only.
      const fork = makeChain(102, 5, 101, chain);
      histories.set(hash, [{ tx_hash, height: 0 }]);
      unspent.set(hash, [{ tx_hash, tx_pos: 0, height: 0, value: 7_000 }]);
      // The tip runs while the first address of the reload is read, after the server answered and before the write.
      const transactions = BitcoinStore.prototype.transactions;
      const first = jest.spyOn(BitcoinStore.prototype, 'transactions').mockImplementationOnce(async function (
        this: BitcoinStore,
        txids: readonly string[],
      ) {
        await setChain(fork);
        await sync.syncTip();
        return transactions.call(this, txids);
      });
      const reads = readsFrom(() => undefined);
      ask(PRF);
      try {
        await sync.syncAddresses();
      } finally {
        first.mockRestore();
      }
      expect(log.messages('warn')).toContain('reorg rolled back');
      expect(reads).toHaveLength(2 * GAP + 1);
      expect(reads[1]).toBe(hash);
      expect(await watched(address)).toMatchObject({ confirmed_balance: '0', unconfirmed_balance: '7000' });
      expect(answered).toEqual([`${PRF}:1`]);
    });

    it('extends the gap after a reload found a payment the server never told of', async () => {
      pay(account.address(0, GAP - 1), hashOf(0, GAP - 1), 7_000);
      triggers.length = 0;
      ask(PRF);
      await sync.syncAddresses();
      expect(await watched(account.address(0, GAP - 1))).toMatchObject({ unconfirmed_balance: '7000' });
      expect(triggers).toContain('addresses');
      await sync.syncAddresses();
      expect(await one(`SELECT "next_receive_index" FROM "btc_wallet_descriptor"`)).toEqual({
        next_receive_index: 2 * GAP,
      });
    });

    it.each([
      ['an address of the reload', 0],
      ['a change inside the pass', 1],
    ])('ends the pass when the read of %s times out, and goes on later', async (_name, slowRead) => {
      const notify = pay(account.address(0, 50), hashOf(0, 50), 7_000);
      const read = mock.handlers['blockchain.scripthash.get_history'];
      let count = 0;
      mock.handlers['blockchain.scripthash.get_history'] = (params, socket) => {
        if (count++ === slowRead) {
          return hold(socket, () => read(params, socket));
        }
        notify();
        return read(params, socket);
      };
      ask(PRF);
      await sync.syncAddresses();
      expect(count).toBe(slowRead + 1);
      expect(answered).toEqual([]);
      release();
      mock.handlers['blockchain.scripthash.get_history'] = read;
      await until(() => !mock.busy && connection.connected && !connection.resubscribing);
      await until(async () => {
        await sync.syncAddresses();
        return answered.length > 0;
      });
      expect(answered).toEqual([`${PRF}:1`]);
    });

    it('fails when the connection is lost at an address of the reload, and goes on later', async () => {
      const read = mock.handlers['blockchain.scripthash.get_history'];
      const reads = readsFrom(() => {
        mock.dropAll();
      });
      ask(PRF);
      await expect(sync.syncAddresses()).rejects.toThrow();
      expect(reads).toHaveLength(1);
      expect(answered).toEqual([]);
      mock.handlers['blockchain.scripthash.get_history'] = read;
      await until(() => connection.connected && !connection.resubscribing);
      await sync.syncAddresses();
      await sync.syncAddresses();
      expect(answered).toEqual([`${PRF}:1`]);
    });

    it('asks the database for a bounded number of reloads and addresses, however many are open', async () => {
      const many = 2_000;
      // One address each, and the first account more than a pass reads.
      const addresses = many + 2 * RELOAD_ADDRESSES_PER_PASS;
      const accountSql = (n: string) => `('00000000-0000-4000-9000-' || lpad((${n})::text, 12, '0'))::uuid`;
      const accounts: { id: string }[] = await source.query(
        `INSERT INTO "wallet_account" ("id", "seed_protection")
         SELECT ${accountSql('n')}, 'password' FROM generate_series(1, $1::int) n RETURNING "id"`,
        [many],
      );
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "scripthash", "status", "synced_at")
         SELECT 'BitcoinRegtest', 'many-' || n, md5(n::text) || md5(n::text), 'synced', now()
         FROM generate_series(1, $1::int) n`,
        [addresses],
      );
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT 'BitcoinRegtest', ${accountSql('CASE WHEN n > $2::int THEN 1 ELSE n END')}, 'many-' || n
         FROM generate_series(1, $1::int) n`,
        [addresses, many],
      );
      const store = new BitcoinStore(db, 'BitcoinRegtest');
      const asked = jest.spyOn(store, 'balanceAddresses');
      const pending = accounts.map(({ id }) => ({ key: id, accountId: id }));
      const reloads = new AddressReloads(store, { pending: () => pending, answered: () => undefined });
      const seen = new Set<string>();
      for (let look = 0; look < 3; look++) {
        await reloads.look();
        const rows = await asked.mock.results[look].value;
        expect(asked.mock.calls[look][0]).toHaveLength(RELOADS_PER_PASS);
        expect(rows).toHaveLength(RELOADS_PER_PASS + (look === 0 ? RELOAD_ADDRESSES_PER_PASS : 0));
        rows.forEach((row) => seen.add(row.accountId));
      }
      // Other reloads each time: all have their turn.
      expect(seen.size).toBe(3 * RELOADS_PER_PASS);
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
      // No transaction read or written (only the coinbase of the control request), no subscription kept, and the
      // server asked to stop notifying.
      expect(
        method('blockchain.transaction.get').filter((call) => !String(call.params[0]).startsWith('coinbase:')),
      ).toEqual([]);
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
      expect((await store.confirmedAddresses()).map((row) => row.address)).not.toContain(address);
      expect((await store.probationAddresses(100)).map((row) => row.address)).not.toContain(address);
      expect(await store.addressesByScripthash([hash])).toEqual([]);
      // Not tried again, so not counted as failing either.
      expect(await store.countFailing()).toBe(0);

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
      // Like electrs, the subscription that confirms the address answers its current status.
      mock.statuses.set(hashOf(0, 0), electrumStatus(histories.get(hashOf(0, 0)) as HistoryItem[]));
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
      // `never` lost its scripthash in its row after it was subscribed: no row names that scripthash any more, so the
      // same pass ends its subscription as well.
      expect(connection.isSubscribed(hashOf(0, 12))).toBe(false);
      expect(
        method('blockchain.scripthash.unsubscribe')
          .map((call) => call.params[0])
          .sort(),
      ).toEqual([hashOf(0, 12), hashOf(0, 13), hashOf(0, 14)].sort());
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

    it.each([
      ['in quarantine', 2, "now() + interval '1 hour'"],
      ['back on probation', 0, 'NULL'],
    ])('keeps an address %s in that state through a rollback', async (_state, failures, retry) => {
      const { address } = await confirmedPayment();
      await source.query(
        `UPDATE "btc_watched_address" SET "status" = 'error', "last_error" = 'x', "failed_attempts" = $2,
           "next_retry_at" = ${retry} WHERE "address" = $1`,
        [address, failures],
      );
      const store = new BitcoinStore(db, 'BitcoinRegtest');
      expect(await store.countFailing()).toBe(1);
      await setChain(makeChain(102, 5, 101, chain));
      await sync.syncTip();
      expect(log.messages('warn')).toContain('reorg rolled back');
      const row = await watched(address);
      expect(row).toMatchObject({ status: 'error', failed_attempts: failures, electrum_status: null });
      expect(row.next_retry_at === null).toBe(failures === 0);
      // Still counted as failing, and never confirmed without its probe read.
      expect(await store.countFailing()).toBe(1);
      expect(await store.confirmedAddresses()).toEqual([]);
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

  describe('addresses that outlast the request timeout', () => {
    let addressConnection: ElectrumConnection;
    let probeConnection: ElectrumConnection;
    let split: BitcoinChainSync;
    const TIMEOUT = 200;
    const open = (role: 'addresses' | 'probe', requestTimeoutMs = TIMEOUT) =>
      new ElectrumConnection(
        'BitcoinRegtest',
        { host: '127.0.0.1', port: mock.port },
        GENESIS,
        split,
        log,
        metrics,
        { requestTimeoutMs, pingIntervalMs: 60_000, minBackoffMs: 10, maxBackoffMs: 20 },
        connector,
        role,
      );

    beforeEach(() => {
      // Address work and probation on connections of their own, as the module builds them, with a short timeout.
      split = new BitcoinChainSync(
        { network: REGTEST, genesisHash: GENESIS, electrum: { host: '127.0.0.1', port: mock.port } },
        { gapLimit: GAP, reorgDepth: DEPTH, maxIndexLag: 2 },
        new BitcoinStore(db, 'BitcoinRegtest'),
        () => connection,
        metrics,
        log,
        (job) => triggers.push(job),
        () => addressConnection,
        () => probeConnection,
      );
      addressConnection = open('addresses');
      probeConnection = open('probe');
    });

    afterEach(async () => {
      await addressConnection.stop();
      await probeConnection.stop();
    });

    const connectAll = async () => {
      await connect();
      addressConnection.start();
      probeConnection.start();
      await until(() => addressConnection.connected && probeConnection.connected);
    };
    /** Holds back the history of these scripthashes past the request timeout, like electrs on a huge history. */
    const slow = (...hashes: string[]) => {
      const history = mock.handlers['blockchain.scripthash.get_history'];
      mock.handlers['blockchain.scripthash.get_history'] = (params, socket) =>
        hashes.includes(params[0] as string) ? hold(socket, () => []) : history(params, socket);
    };
    const historyReads = (hash: string) =>
      mock.calls.filter((call) => call.method.endsWith('get_history') && call.params[0] === hash).length;
    const disconnects = (role: string) =>
      metrics.get('wallet_sync_electrum_disconnects_total', { blockchain: 'BitcoinRegtest', connection: role });
    /** Makes the watched address a request of the account, made `minutesAgo` minutes ago, as wallet-api records it. */
    const requestedBy = async (walletAccountId: string, address: string, minutesAgo: number) => {
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [walletAccountId]);
      await source.query(
        `INSERT INTO "btc_address_request" ("blockchain", "address", "wallet_account_id", "first_requested_at",
           "last_requested_at")
         VALUES ('BitcoinRegtest', $1, $2, now() - make_interval(mins => $3::int), now() - make_interval(mins => $3::int))`,
        [address, walletAccountId, minutesAgo],
      );
    };
    /** The accounts whose turn on probation was taken (`btc_probe_turn`). */
    const turns = async () =>
      (
        await source.query(
          `SELECT "wallet_account_id" FROM "btc_probe_turn" WHERE "blockchain" = 'BitcoinRegtest'
           ORDER BY "wallet_account_id"`,
        )
      ).map((row: { wallet_account_id: string }) => row.wallet_account_id);
    const TURN_ACCOUNTS = ['00000000-0000-4000-8000-0000000000fb', '00000000-0000-4000-8000-0000000000fc'];

    it('costs at most one timeout per run however many slow addresses wait, and never the confirmed ones', async () => {
      await connectAll();
      const good = account.address(0, 0);
      await insertAddresses(good);
      await split.syncAddresses();
      expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
      // A good new address is requested, then eight slow ones (the oldest request is read first).
      const fresh = account.address(1, 0);
      await insertAddresses(fresh);
      const slowHashes = Array.from({ length: 8 }, (_, index) => hashOf(0, index + 1));
      await insertAddresses(...slowHashes.map((_, index) => account.address(0, index + 1)));
      slow(...slowHashes);
      // A payment to the confirmed address.
      const funding = fundingTx([
        [good, 4_000n],
        [fresh, 6_000n],
      ]);
      addTx(funding);
      histories.set(hashOf(1, 0), [{ tx_hash: funding.txid, height: 0 }]);
      histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
      mock.notify(hashOf(0, 0), electrumStatus(histories.get(hashOf(0, 0)) as HistoryItem[]));
      await until(() => triggers.includes('addresses'));

      for (let run = 1; run <= 3; run++) {
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        // One timeout at most, whatever the number of slow addresses: each run reads one slow address, and the probe
        // connection is dropped once per run (counted, not timed).
        expect(slowHashes.reduce((sum, hash) => sum + historyReads(hash), 0)).toBe(run);
        await until(() => probeConnection.connected);
        expect(disconnects('probe')).toBe(run);
      }
      expect(await watched(good)).toMatchObject({ status: 'synced', unconfirmed_balance: '4000' });
      expect(await watched(fresh)).toMatchObject({ status: 'synced', unconfirmed_balance: '6000' });
      expect(addressConnection.isSubscribed(hashOf(1, 0))).toBe(true);
      // The slow ones never reached the address connection: it kept its subscriptions.
      expect(disconnects('addresses')).toBeUndefined();
      expect(disconnects('probe')).toBe(3);
      // Requested addresses whose own history lookup timed out: refused like a too long history.
      const refused = await source.query(
        `SELECT "address" FROM "btc_watched_address" WHERE "status" = 'error' AND "last_error" = $1`,
        [HISTORY_TOO_LONG],
      );
      expect(refused).toHaveLength(3);
    });

    it('ends the probe pass on its timeout even when the probe is connected again before the failure is booked', async () => {
      await connectAll();
      const slowHashes = Array.from({ length: 3 }, (_, index) => hashOf(0, index));
      await insertAddresses(...slowHashes.map((_, index) => account.address(0, index)));
      slow(...slowHashes);
      // The refusal is booked only once the probe has reconnected.
      const refuse = BitcoinStore.prototype.refuseAfterHistoryTimeout;
      const later = jest.spyOn(BitcoinStore.prototype, 'refuseAfterHistoryTimeout').mockImplementation(async function (
        this: BitcoinStore,
        address: string,
      ) {
        await until(() => probeConnection.connected);
        return refuse.call(this, address);
      });
      try {
        await expect(split.syncAddresses()).resolves.toBeUndefined();
      } finally {
        later.mockRestore();
      }
      expect(probeConnection.connected).toBe(true);
      expect(slowHashes.reduce((sum, hash) => sum + historyReads(hash), 0)).toBe(1);
      expect(disconnects('probe')).toBe(1);
    });

    it('keeps the request cursor when a requested read timed out, even when the connection is back by then', async () => {
      const ACCOUNT = '00000000-0000-4000-8000-0000000000a4';
      await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [ACCOUNT]);
      await connectAll();
      const [first, second] = [account.address(0, 1), account.address(0, 2)];
      await insertAddresses(first, second);
      await split.syncAddresses();
      expect(addressConnection.isSubscribed(hashOf(0, 1)) && addressConnection.isSubscribed(hashOf(0, 2))).toBe(true);
      // The first one is read first (synced longest ago) and times out; an account asks for both.
      await source.query(
        `UPDATE "btc_watched_address" SET "synced_at" = now() - interval '1 minute' WHERE "address" = $1`,
        [first],
      );
      for (const address of [first, second]) {
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('BitcoinRegtest', $1, $2)`,
          [ACCOUNT, address],
        );
      }
      const history = mock.handlers['blockchain.scripthash.get_history'];
      slow(hashOf(0, 1));
      // The timeout reaches the pass only after the address connection has reconnected and resubscribed both addresses
      // (a resubscription still open would hold the next run's decision).
      const request = addressConnection.request.bind(addressConnection);
      const hash = hashOf(0, 1);
      const subscribes = () =>
        mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === hash)
          .length;
      const subscribedBefore = subscribes();
      const reconnected = jest
        .spyOn(addressConnection, 'request')
        .mockImplementation(async (method: string, params?: readonly unknown[]) => {
          try {
            return await request(method, params);
          } catch (error) {
            await until(
              () => subscribes() > subscribedBefore && addressConnection.connected && !addressConnection.resubscribing,
            );
            throw error;
          }
        });
      // The pass sees the database time twice the cursor margin on, so a cursor it moved would pass both requests.
      const requestedSinceSync = BitcoinStore.prototype.requestedSinceSync;
      const later = jest.spyOn(BitcoinStore.prototype, 'requestedSinceSync').mockImplementation(async function (
        this: BitcoinStore,
        since: Date | null,
      ) {
        const answer = await requestedSinceSync.call(this, since);
        return { ...answer, now: new Date(answer.now.getTime() + 2 * REQUEST_CURSOR_MARGIN_MS) };
      });
      try {
        await split.syncAddresses();
      } finally {
        later.mockRestore();
        reconnected.mockRestore();
      }
      expect(addressConnection.connected).toBe(true);
      expect(disconnects('addresses')).toBe(1);
      expect(historyReads(hashOf(0, 2))).toBe(1);
      // The first one is decided on the next run (it answers in time now), which then still reads the second request
      // the cut pass left.
      mock.handlers['blockchain.scripthash.get_history'] = history;
      await split.syncAddresses();
      expect(historyReads(hashOf(0, 1))).toBe(3);
      expect(historyReads(hashOf(0, 2))).toBe(2);
      expect(await watched(first)).toMatchObject({ status: 'synced', failed_attempts: 0 });
    });

    it('leaves the addresses on probation for a later run while the probe connection is down', async () => {
      await connectAll();
      await probeConnection.stop();
      await insertAddresses(account.address(0, 0));
      await expect(split.syncAddresses()).resolves.toBeUndefined();
      expect(historyReads(hashOf(0, 0))).toBe(0);
      expect(await watched(account.address(0, 0))).toMatchObject({ synced_at: null });
    });

    it('subscribes an address synced on probation when the connection is lost later in its batch', async () => {
      await connectAll();
      await insertAddresses(account.address(0, 0));
      await split.syncAddresses();
      expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
      const batch = [1, 2].map((index) => account.address(0, index));
      const batchHashes = [hashOf(0, 1), hashOf(0, 2)];
      await insertAddresses(...batch);
      // The second read of the batch loses the connections; the first address of the batch is written by then.
      const history = mock.handlers['blockchain.scripthash.get_history'];
      let reads = 0;
      mock.handlers['blockchain.scripthash.get_history'] = (params, socket) => {
        if (batchHashes.includes(params[0] as string) && ++reads === 2) {
          mock.dropAll();
          return new Promise(() => undefined);
        }
        return history(params, socket);
      };
      const hash = hashOf(0, 0);
      const subscribes = () =>
        mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === hash)
          .length;
      const subscribedBefore = subscribes();
      await expect(split.syncAddresses()).rejects.toThrow('Electrum connection closed');
      const written = await source.query(
        `SELECT "scripthash" FROM "btc_watched_address"
         WHERE "status" = 'synced' AND "failed_attempts" = 0 AND "address" = ANY($1::text[])`,
        [batch],
      );
      expect(written).toHaveLength(1);
      mock.handlers['blockchain.scripthash.get_history'] = history;
      // The connections are open again and the address connection has resubscribed its confirmed address (a
      // resubscription still open would hold the batch of the next run).
      await until(
        () =>
          subscribes() > subscribedBefore &&
          connection.connected &&
          addressConnection.connected &&
          probeConnection.connected &&
          !addressConnection.resubscribing,
      );
      // Confirmed in the database, so the next run subscribes it; no address stays synced but unsubscribed.
      await split.syncAddresses();
      expect(addressConnection.isSubscribed(written[0].scripthash)).toBe(true);
      await split.syncAddresses();
      expect(batchHashes.every((hash) => addressConnection.isSubscribed(hash))).toBe(true);
    });

    it('subscribes slow addresses together in one group at a reconnect, without blaming any', async () => {
      await connectAll();
      const addresses = Array.from({ length: 6 }, (_, index) => account.address(0, index));
      await insertAddresses(...addresses);
      await split.syncAddresses();
      // Each was subscribed alone when it was confirmed.
      expect(mock.batches).toEqual([]);
      // Each subscription takes half the timeout, and the server works on those of a group in parallel, like electrs.
      const original = mock.handlers['blockchain.scripthash.subscribe'];
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) =>
        new Promise((resolve) => setTimeout(() => resolve(original(params, socket)), TIMEOUT / 2));
      const sockets = mock.connections;
      mock.dropAll();
      // The three connections are opened again; the address connection resubscribes all six in one group.
      await until(() => mock.connections === sockets + 3 && addressConnection.connected && probeConnection.connected);
      await until(() => addresses.every((_, index) => addressConnection.isSubscribed(hashOf(0, index))));
      // None blamed, no further reconnect.
      await new Promise((resolve) => setTimeout(resolve, 2 * TIMEOUT));
      expect(mock.connections).toBe(sockets + 3);
      expect(mock.batches).toEqual([addresses.length]);
      await split.syncAddresses();
      expect(
        await source.query(
          `SELECT "address" FROM "btc_watched_address" WHERE "status" <> 'synced' OR "failed_attempts" > 0`,
        ),
      ).toEqual([]);
      expect(disconnects('addresses')).toBe(1);
    });

    it('never queues the tip or a broadcast behind its connection, is refused, and the address work goes on', async () => {
      await connectAll();
      const [poisoned, good] = [0, 1].map((index) => account.address(0, index));
      await insertAddresses(poisoned, good);
      const funding = fundingTx([[good, 3_000n]]);
      addTx(funding);
      histories.set(hashOf(0, 1), [{ tx_hash: funding.txid, height: 0 }]);
      slow(hashOf(0, 0));
      mock.handlers['blockchain.transaction.broadcast'] = ([hex]) => `sent:${hex}`;

      const run = split.syncAddresses();
      await until(() => historyReads(hashOf(0, 0)) === 1);
      // While the probe connection waits for the slow answer, the chain connection serves (how long it takes is no part
      // of this test: A38, a test never judges a time).
      await expect(connection.request('blockchain.transaction.broadcast', ['00'])).resolves.toBe('sent:00');
      await split.syncTip();
      await split.syncFees();
      // The timeout closed only the probe connection: the run ends without failing, the next one goes on.
      await expect(run).resolves.toBeUndefined();
      // A requested address: its own timeout refuses it like a too long history.
      expect(await watched(poisoned)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
      expect(disconnects('chain')).toBeUndefined();
      expect(disconnects('addresses')).toBeUndefined();
      await until(() => probeConnection.connected);
      await expect(split.syncAddresses()).resolves.toBeUndefined();
      expect(await watched(good)).toMatchObject({ status: 'synced', unconfirmed_balance: '3000' });
      expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
      expect(historyReads(hashOf(0, 0))).toBe(1);
      expect(disconnects('probe')).toBe(1);
    });

    describe('on a server that serves all connections one request after the other, like electrs', () => {
      /** Whether the control request of a failure was sent. */
      const controlRequests = () =>
        mock.calls.filter(
          (call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === CONTROL_SCRIPTHASH,
        ).length;

      it('books a read that timed out at once, although a control request would time out behind it', async () => {
        await connectAll();
        mock.serial = true;
        const address = account.address(0, 0);
        await insertAddresses(address);
        // The lookup outlasts the probe's timeout and the chain connection's (1000 ms) after it: a control request sent
        // on the timeout would wait behind it and time out as well.
        const history = mock.handlers['blockchain.scripthash.get_history'];
        mock.handlers['blockchain.scripthash.get_history'] = (params, socket) =>
          params[0] === hashOf(0, 0) ? hold(socket, () => []) : history(params, socket);

        await expect(split.syncAddresses()).resolves.toBeUndefined();
        // Only the one before the read of the requested address, none after its timeout.
        expect(controlRequests()).toBe(1);
        expect(await watched(address)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
        // The next run leaves it out.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(1);
      });

      it('reads a requested address over the history bound with one lookup, so the chain is answered in time', async () => {
        // A lookup takes 700 ms; the server holds back a second lookup of the address (its unspent outputs).
        const LOOKUP = 700;
        probeConnection = open('probe', 3 * LOOKUP);
        await connectAll();
        mock.serial = true;
        const address = account.address(0, 0);
        await insertAddresses(address);
        const tooLong = Array.from({ length: MAX_REQUESTED_ADDRESS_HISTORY + 1 }, () => ({ tx_hash: '00', height: 0 }));
        const history = mock.handlers['blockchain.scripthash.get_history'];
        const listUnspent = mock.handlers['blockchain.scripthash.listunspent'];
        mock.handlers['blockchain.scripthash.get_history'] = (params, socket) =>
          params[0] === hashOf(0, 0)
            ? new Promise((resolve) => setTimeout(() => resolve(tooLong), LOOKUP))
            : history(params, socket);
        mock.handlers['blockchain.scripthash.listunspent'] = (params, socket) =>
          params[0] === hashOf(0, 0) ? hold(socket, () => []) : listUnspent(params, socket);

        const run = split.syncAddresses();
        // Awaited below; a failure before that must not end the test process.
        run.catch(() => undefined);
        await until(() => historyReads(hashOf(0, 0)) === 1);
        // A read that sends the unspent outputs together with the history has both at the server by now.
        await new Promise((resolve) => setTimeout(resolve, 50));
        // The fees wait for the lookup the server is busy with, and only for that one. Behind the held second lookup
        // they would never be answered: their request is neither held back nor named, so it does not time out, and the
        // test would end on its own timeout.
        await expect(split.syncFees()).resolves.toBeUndefined();
        await expect(run).resolves.toBeUndefined();
        expect(await watched(address)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
        expect(
          mock.calls.filter((call) => call.method.endsWith('listunspent') && call.params[0] === hashOf(0, 0)),
        ).toEqual([]);
        expect(disconnects('chain')).toBeUndefined();
      });

      /** Holds back `method` for this scripthash until `idle`; with `serial`, every other request waits too. */
      const slowFor = (method: string, hash: string) => {
        const original = mock.handlers[method];
        mock.handlers[method] = (params, socket) =>
          params[0] === hash ? hold(socket, () => original(params, socket)) : original(params, socket);
      };
      /**
       * Lets the server finish every lookup, also abandoned ones, and waits until every connection is open and has
       * resubscribed (a reconnect behind a held request waits for its release).
       */
      const idle = () =>
        until(() => {
          release();
          return (
            !mock.busy &&
            connection.connected &&
            addressConnection.connected &&
            probeConnection.connected &&
            !connection.resubscribing &&
            !addressConnection.resubscribing &&
            !probeConnection.resubscribing
          );
        });
      /** The server answers the subscriptions of these scripthashes only once the function this answers is called. */
      const holdSubscriptions = (hashes: string[]) => {
        const subscribe = mock.handlers['blockchain.scripthash.subscribe'];
        let open: () => void = () => undefined;
        const opened = new Promise<void>((resolve) => (open = resolve));
        mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) =>
          hashes.includes(params[0] as string)
            ? opened.then(() => subscribe(params, socket))
            : subscribe(params, socket);
        return open;
      };
      const subscriptionsOf = (hash: string) =>
        mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === hash)
          .length;

      it('never quarantines a confirmed address whose read timed out behind the lookup of an address on probation', async () => {
        await connectAll();
        const good = account.address(0, 0);
        await insertAddresses(good);
        await split.syncAddresses();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        mock.serial = true;
        // A requested address whose lookup outlasts the probe's timeout; the server finishes it anyway.
        const requested = account.address(0, 1);
        await insertAddresses(requested);
        slowFor('blockchain.scripthash.get_history', hashOf(0, 1));
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(requested)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
        // One before each pass that read a requested address on probation.
        const before = controlRequests();
        expect(before).toBe(2);
        // A payment to the good address while the server is still busy: its read waits behind the lookup and times out.
        timesOutBehindHeld('blockchain.scripthash.get_history', hashOf(0, 0));
        const funding = fundingTx([[good, 5_000n]]);
        addTx(funding);
        histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
        const notified = triggers.length;
        mock.notify(hashOf(0, 0), electrumStatus(histories.get(hashOf(0, 0)) as HistoryItem[]));
        await until(() => triggers.length > notified);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(2);
        expect(disconnects('addresses')).toBe(1);
        expect(await watched(good)).toMatchObject({
          status: 'synced',
          failed_attempts: 0,
          next_retry_at: null,
          unconfirmed_balance: '0',
        });
        expect(controlRequests()).toBe(before);
        // Once the server is idle, the next run decides: the control request passes, and the address is read alone.
        await idle();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(controlRequests()).toBe(before + 1);
        expect(await watched(good)).toMatchObject({
          status: 'synced',
          failed_attempts: 0,
          unconfirmed_balance: '5000',
        });
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
      }, 15_000);

      it('quarantines an address whose confirming subscription timed out, and never sends it again', async () => {
        await connectAll();
        mock.serial = true;
        const address = account.address(0, 0);
        await insertAddresses(address);
        // The read on probation answers in time; the subscription that confirms the address does not.
        slowFor('blockchain.scripthash.subscribe', hashOf(0, 0));
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        // Only the one before the read of the requested address, none after the timeout.
        expect(controlRequests()).toBe(1);
        expect(await watched(address)).toMatchObject({
          status: 'error',
          failed_attempts: 1,
          last_error: 'ElectrumTimeoutError: Electrum blockchain.scripthash.subscribe timed out',
        });
        expect(await quarantinedFor(address, QUARANTINE_TIMEOUT_SECONDS)).toBe(true);
        await idle();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(subscriptionsOf(hashOf(0, 0))).toBe(1);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
      }, 15_000);

      it('decides on a confirmed address whose subscription timed out at a reconnect once the server is idle', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        await split.syncAddresses();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        mock.serial = true;
        slowFor('blockchain.scripthash.subscribe', hashOf(0, 0));
        // The connections are opened again; the address connection's subscription of it times out.
        mock.dropAll();
        await until(() => subscriptionsOf(hashOf(0, 0)) === 2 && disconnects('addresses') === 2);
        await idle();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
        // The run that handles the timeout makes it a suspect and sends nothing more (the one control request so far came
        // before its first read on probation).
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(controlRequests()).toBe(1);
        expect(subscriptionsOf(hashOf(0, 0))).toBe(2);
        expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        // The next run decides: the control request passes, the address is subscribed alone and times out again, which
        // is its own failure.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(controlRequests()).toBe(2);
        expect(subscriptionsOf(hashOf(0, 0))).toBe(3);
        expect(await watched(address)).toMatchObject({
          status: 'error',
          failed_attempts: 1,
          last_error: 'ElectrumTimeoutError: Electrum blockchain.scripthash.subscribe timed out',
        });
        expect(await quarantinedFor(address, QUARANTINE_TIMEOUT_SECONDS)).toBe(true);
        await idle();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(subscriptionsOf(hashOf(0, 0))).toBe(3);
      }, 20_000);

      it('ends the gap rounds of a run after a timeout, also when a descriptor address was used before it', async () => {
        await addDescriptor();
        await connectAll();
        await split.syncAddresses();
        expect(addressConnection.isSubscribed(hashOf(0, 0)) && addressConnection.isSubscribed(hashOf(0, 1))).toBe(true);
        mock.serial = true;
        // A payment to the first receive address, read first; the read of the second one outlasts the timeout.
        await source.query(
          `UPDATE "btc_watched_address" SET "synced_at" = now() - interval '1 minute' WHERE "address" = $1`,
          [account.address(0, 0)],
        );
        const funding = fundingTx([[account.address(0, 0), 7_000n]]);
        addTx(funding);
        histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
        const history = mock.handlers['blockchain.scripthash.get_history'];
        slowFor('blockchain.scripthash.get_history', hashOf(0, 1));
        const before = triggers.length;
        mock.notify(hashOf(0, 0), electrumStatus(histories.get(hashOf(0, 0)) as HistoryItem[]));
        mock.notify(hashOf(0, 1), 'changed');
        await until(() => triggers.length === before + 2);

        // No further gap round, whose control request would wait behind the lookup and fail the run.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(account.address(0, 0))).toMatchObject({ status: 'synced', unconfirmed_balance: '7000' });
        expect(await watched(account.address(0, 1))).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(controlRequests()).toBe(0);
        expect(disconnects('chain')).toBeUndefined();
        // The gap is extended by the next run, which the used address triggered.
        expect(triggers.length).toBe(before + 3);
        expect(await watched(account.address(0, GAP))).toBeUndefined();
        // The second address answers in time now: the decision reads it and finds it good.
        await idle();
        mock.handlers['blockchain.scripthash.get_history'] = history;
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(account.address(0, GAP))).toBeDefined();
        expect(await watched(account.address(0, 1))).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(disconnects('chain')).toBeUndefined();
      }, 15_000);

      it('never quarantines a probation address of a later gap round behind a timed-out confirming subscription', async () => {
        await addDescriptor();
        await connectAll();
        mock.serial = true;
        // The first receive address is paid, so it is used; its confirming subscription outlasts the timeout.
        const funding = fundingTx([[account.address(0, 0), 7_000n]]);
        addTx(funding);
        histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
        slowFor('blockchain.scripthash.subscribe', hashOf(0, 0));
        const before = triggers.length;

        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(account.address(0, 0))).toMatchObject({
          status: 'error',
          failed_attempts: 1,
          last_error: 'ElectrumTimeoutError: Electrum blockchain.scripthash.subscribe timed out',
        });
        // Nothing was sent after the timed-out subscription, and no other address is blamed for it.
        const timedOut = mock.calls.findIndex(
          (call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === hashOf(0, 0),
        );
        expect(
          mock.calls.slice(timedOut + 1).filter((call) => call.method.startsWith('blockchain.scripthash')),
        ).toEqual([]);
        expect(
          await source.query(
            `SELECT "address" FROM "btc_watched_address" WHERE "status" = 'error' AND "address" <> $1`,
            [account.address(0, 0)],
          ),
        ).toEqual([]);
        expect(await watched(account.address(1, 2))).not.toMatchObject({ status: 'error' });
        // No further gap round in this run: the used address triggered the next run, which extends the gap and reads the
        // rest once the server is idle.
        expect(triggers.slice(before)).toContain('addresses');
        expect(await watched(account.address(0, GAP))).toBeUndefined();
        await idle();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(
          await source.query(
            `SELECT "address" FROM "btc_watched_address" WHERE "status" = 'error' AND "address" <> $1`,
            [account.address(0, 0)],
          ),
        ).toEqual([]);
        expect(await watched(account.address(1, 2))).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(await watched(account.address(0, GAP))).toBeDefined();
      }, 15_000);

      it('stops the run when a reconnect that is still resubscribing times out during it', async () => {
        await connectAll();
        // Two full groups and the slow one, which a reconnect resubscribes last and alone.
        const wanted = Array.from({ length: 2 * SUBSCRIPTIONS_AT_ONCE + 1 }, (_, index) =>
          index.toString(16).padStart(64, '0'),
        );
        await addressConnection.subscribe(wanted);
        const slowHash = wanted[wanted.length - 1];
        const [first, second] = [account.address(0, 0), account.address(0, 1)];
        await insertAddresses(first, second);
        mock.serial = true;
        slowFor('blockchain.scripthash.subscribe', slowHash);
        // The address connection reconnects; the other two stay open, so no handshake waits behind the slow subscription.
        // That subscription times out only once the run has started, so the address connection is open and still
        // resubscribing when it starts, however long the way there takes.
        heldTimeoutsWait = true;
        await addressConnection.stop();
        addressConnection.start();
        await until(() => subscriptionsOf(slowHash) === 2 && addressConnection.resubscribing);
        expect(addressConnection.connected && connection.connected && probeConnection.connected).toBe(true);

        const run = split.syncAddresses();
        heldTimeoutsWait = false;
        await expect(run).resolves.toBeUndefined();
        // No probe read is sent while the reconnect resubscribes, so none waits behind its slow subscription; nothing is
        // booked.
        expect(historyReads(hashOf(0, 0))).toBe(0);
        expect(historyReads(hashOf(0, 1))).toBe(0);
        expect(await watched(first)).toMatchObject({ failed_attempts: 0, next_retry_at: null });
        expect(await watched(first)).not.toMatchObject({ status: 'error' });
        expect(controlRequests()).toBe(0);
        // Once the server is idle and the reconnect after the timeout has resubscribed, the probe reads both.
        await until(() => disconnects('addresses') === 1);
        await idle();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(first)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(await watched(second)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      }, 15_000);

      it('stops the run when the unsubscribe of an address over the history bound times out', async () => {
        await connectAll();
        const [tooLong, normal] = [account.address(0, 0), account.address(0, 1)];
        await insertAddresses(tooLong, normal);
        histories.set(
          hashOf(0, 0),
          Array.from({ length: MAX_REQUESTED_ADDRESS_HISTORY + 1 }, () => ({ tx_hash: '00', height: 0 })),
        );
        mock.handlers['blockchain.scripthash.unsubscribe'] = () => true;
        slowFor('blockchain.scripthash.unsubscribe', hashOf(0, 0));
        mock.serial = true;

        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(tooLong)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
        // The unsubscribe timed out; nothing is read behind it, and nothing is booked on the other address.
        expect(historyReads(hashOf(0, 1))).toBe(0);
        expect(await watched(normal)).toMatchObject({ failed_attempts: 0, next_retry_at: null });
        expect(await watched(normal)).not.toMatchObject({ status: 'error' });
        // Only the one before the first read of the pass, none after the timeout.
        expect(controlRequests()).toBe(1);
        await idle();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(normal)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      }, 15_000);

      it('stops the run when the unsubscribe of expired requested addresses times out', async () => {
        const ACCOUNT = '00000000-0000-4000-8000-0000000000a5';
        await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [ACCOUNT]);
        await connectAll();
        const [expired, normal] = [account.address(0, 0), account.address(0, 1)];
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, now())`,
          [expired, ACCOUNT],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('BitcoinRegtest', $1, $2)`,
          [ACCOUNT, expired],
        );
        await split.syncAddresses();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        const before = controlRequests();
        // Nobody asked for it within its window; a new address waits on probation.
        for (const table of ['btc_watched_address', 'btc_address_request']) {
          await source.query(
            `UPDATE "${table}" SET "last_requested_at" = now() - make_interval(days => $2) WHERE "address" = $1`,
            [expired, REQUESTED_ADDRESSES_WINDOW_DAYS + 1],
          );
        }
        await insertAddresses(normal);
        mock.handlers['blockchain.scripthash.unsubscribe'] = () => true;
        slowFor('blockchain.scripthash.unsubscribe', hashOf(0, 0));
        mock.serial = true;

        const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + EXPIRE_INTERVAL_MS + 1);
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          clock.mockRestore();
        }
        expect(await watched(expired)).toBeUndefined();
        expect(mock.calls.filter((call) => call.method === 'blockchain.scripthash.unsubscribe')).toHaveLength(1);
        // The unsubscribe timed out; nothing is read behind it, and nothing is booked on the new address.
        expect(historyReads(hashOf(0, 1))).toBe(0);
        expect(await watched(normal)).toMatchObject({ failed_attempts: 0, next_retry_at: null });
        expect(await watched(normal)).not.toMatchObject({ status: 'error' });
        expect(controlRequests()).toBe(before);
        await idle();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(normal)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      }, 15_000);

      it('blames no address of a group that timed out, and decides on each once it was sent alone', async () => {
        await connectAll();
        // Two confirmed addresses that are not subscribed yet: the first run subscribes both in one group.
        const [refused, slowOne] = [account.address(0, 0), account.address(0, 1)];
        await insertAddresses(refused, slowOne);
        for (const [address, hash] of [
          [refused, hashOf(0, 0)],
          [slowOne, hashOf(0, 1)],
        ]) {
          await source.query(
            `UPDATE "btc_watched_address" SET "scripthash" = $2, "status" = 'synced', "synced_at" = now()
             WHERE "address" = $1`,
            [address, hash],
          );
        }
        mock.serial = true;
        const subscribe = mock.handlers['blockchain.scripthash.subscribe'];
        mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
          if (params[0] === hashOf(0, 0)) {
            throw new Error('refused');
          }
          return subscribe(params, socket);
        };
        slowFor('blockchain.scripthash.subscribe', hashOf(0, 1));

        // The group has one answer, which waits for the slow one: it times out, both are lost, and the run fails. No
        // control request is sent behind that lookup.
        await expect(split.syncAddresses()).rejects.toThrow('2 of 2 scripthash subscriptions lost with the connection');
        expect(mock.batches).toEqual([2]);
        expect(controlRequests()).toBe(0);
        expect(disconnects('chain')).toBeUndefined();
        expect(historyReads(hashOf(0, 0)) + historyReads(hashOf(0, 1))).toBe(0);
        expect(await watched(refused)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(await watched(slowOne)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        // Once the server is idle, the reconnect sends each alone (its handshake waits behind the lookup), and a later run
        // decides on the refused one.
        mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
          if (params[0] === hashOf(0, 0)) {
            throw new Error('refused');
          }
          return subscribe(params, socket);
        };
        await idle();
        expect(mock.batches).toEqual([2]);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(addressConnection.isSubscribed(hashOf(0, 1))).toBe(true);
        expect(await watched(slowOne)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(await watched(refused)).toMatchObject({ status: 'error' });
        expect(disconnects('chain')).toBeUndefined();
      }, 15_000);

      it('reads no address on probation while a reconnect resubscribes, and books nothing on it', async () => {
        await connectAll();
        // 100 scripthashes the address connection watches; the server answers their subscriptions after the held run.
        const wanted = Array.from({ length: 100 }, (_, index) => hashOf(1, index));
        await addressConnection.subscribe(wanted);
        const answerSubscriptions = holdSubscriptions(wanted);
        const address = account.address(0, 0);
        await insertAddresses(address);
        mock.serial = true;
        // The address connection reconnects and resubscribes all of them, group by group in the server's one queue.
        await addressConnection.stop();
        addressConnection.start();
        await until(() => subscriptionsOf(wanted[0]) === 2);

        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(0);
        expect(await watched(address)).toMatchObject({ failed_attempts: 0, next_retry_at: null, synced_at: null });
        expect(await watched(address)).not.toMatchObject({ status: 'error' });
        expect(controlRequests()).toBe(0);
        // Once the resubscription is done, the next run reads it.
        answerSubscriptions();
        await until(() => !mock.busy && wanted.every((hash) => addressConnection.isSubscribed(hash)));
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(disconnects('probe')).toBeUndefined();
      }, 15_000);

      it('takes no turn for a read held while a reconnect resubscribes, and the turn once the address is read', async () => {
        await connectAll();
        const wanted = Array.from({ length: 100 }, (_, index) => hashOf(1, index));
        await addressConnection.subscribe(wanted);
        const answerSubscriptions = holdSubscriptions(wanted);
        const address = account.address(0, 0);
        await insertAddresses(address);
        await requestedBy(TURN_ACCOUNTS[0], address, 1);
        mock.serial = true;
        await addressConnection.stop();
        addressConnection.start();
        await until(() => subscriptionsOf(wanted[0]) === 2);

        // Held: not read, so the account keeps its place in the order on probation.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(0);
        expect(await turns()).toEqual([]);
        answerSubscriptions();
        await until(() => !mock.busy && wanted.every((hash) => addressConnection.isSubscribed(hash)));
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(await turns()).toEqual([TURN_ACCOUNTS[0]]);
      }, 15_000);

      it('sends no batch subscription while the address connection resubscribes, and subscribes in a later run', async () => {
        await connectAll();
        const wanted = Array.from({ length: 100 }, (_, index) => hashOf(1, index));
        await addressConnection.subscribe(wanted);
        const answerSubscriptions = holdSubscriptions(wanted);
        // A confirmed address that is not subscribed yet.
        const address = account.address(0, 0);
        await insertAddresses(address);
        await source.query(
          `UPDATE "btc_watched_address" SET "scripthash" = $2, "status" = 'synced', "synced_at" = now() WHERE "address" = $1`,
          [address, hashOf(0, 0)],
        );
        mock.serial = true;
        await addressConnection.stop();
        addressConnection.start();
        await until(() => subscriptionsOf(wanted[0]) === 2);

        // The resubscription is still running: the run sends no second series of subscriptions beside it.
        expect(addressConnection.resubscribing).toBe(true);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(subscriptionsOf(hashOf(0, 0))).toBe(0);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
        expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        // Once it is done, the next run loads every confirmed address and subscribes this one.
        answerSubscriptions();
        await until(() => !mock.busy && !addressConnection.resubscribing);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(subscriptionsOf(hashOf(0, 0))).toBe(1);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
      }, 15_000);

      it('expires no requested address while the address connection resubscribes, and expires it in a later run', async () => {
        const ACCOUNT = '00000000-0000-4000-8000-0000000000a6';
        await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [ACCOUNT]);
        await connectAll();
        const expired = account.address(0, 0);
        await source.query(
          `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "last_requested_at")
           VALUES ('BitcoinRegtest', $1, $2, now())`,
          [expired, ACCOUNT],
        );
        await source.query(
          `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address") VALUES ('BitcoinRegtest', $1, $2)`,
          [ACCOUNT, expired],
        );
        await split.syncAddresses();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        for (const table of ['btc_watched_address', 'btc_address_request']) {
          await source.query(
            `UPDATE "${table}" SET "last_requested_at" = now() - make_interval(days => $2) WHERE "address" = $1`,
            [expired, REQUESTED_ADDRESSES_WINDOW_DAYS + 1],
          );
        }
        mock.handlers['blockchain.scripthash.unsubscribe'] = () => true;
        const wanted = Array.from({ length: 100 }, (_, index) => hashOf(1, index));
        await addressConnection.subscribe(wanted);
        const answerSubscriptions = holdSubscriptions(wanted);
        mock.serial = true;
        await addressConnection.stop();
        addressConnection.start();
        await until(() => subscriptionsOf(wanted[0]) === 2);
        const unsubscribes = () =>
          mock.calls.filter((call) => call.method === 'blockchain.scripthash.unsubscribe').length;

        // Runs an hour after the first one, when the expiry is due.
        const runLater = async () => {
          const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + EXPIRE_INTERVAL_MS + 1);
          try {
            await expect(split.syncAddresses()).resolves.toBeUndefined();
          } finally {
            clock.mockRestore();
          }
        };

        // The resubscription is still running: nothing expires, and no unsubscribe is sent beside it.
        expect(addressConnection.resubscribing).toBe(true);
        await runLater();
        expect(await watched(expired)).toBeDefined();
        expect(unsubscribes()).toBe(0);
        // Once it is done, a later run expires it.
        answerSubscriptions();
        await until(() => !mock.busy && !addressConnection.resubscribing);
        await runLater();
        expect(await watched(expired)).toBeUndefined();
        // The expired one, once; the sweep after it also unsubscribes the test's scripthashes, which have no row.
        expect(
          mock.calls.filter(
            (call) => call.method === 'blockchain.scripthash.unsubscribe' && call.params[0] === hashOf(0, 0),
          ),
        ).toHaveLength(1);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
      }, 15_000);
    });

    describe('a timeout reported by another connection during the control request', () => {
      it('sends none of its later requests, and books nothing', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        // The read is refused (after the control request before it passed), so the control request decides; its first
        // request is answered only after a ping of the probe connection has timed out.
        const probeTimedOut = until(() => disconnects('probe') === 1);
        // Awaited by the handler below; a failure before that must not end the test process.
        probeTimedOut.catch(() => undefined);
        const headers = mock.handlers['blockchain.headers.subscribe'];
        const sent = (method: string) => mock.calls.filter((call) => call.method === method).length;
        let idFromPos = 0;
        let controls = 0;
        const history = mock.handlers['blockchain.scripthash.get_history'];
        mock.handlers['blockchain.scripthash.get_history'] = (params, socket) => {
          if (params[0] === hashOf(0, 0)) {
            idFromPos = sent('blockchain.transaction.id_from_pos');
            controls = mock.calls.filter(
              (call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === CONTROL_SCRIPTHASH,
            ).length;
            mock.handlers['blockchain.headers.subscribe'] = (headerParams, headerSocket) => {
              mock.handlers['blockchain.headers.subscribe'] = headers;
              mock.silent.add('server.ping');
              probeConnection.request('server.ping').catch(() => undefined);
              return probeTimedOut.then(() => headers(headerParams, headerSocket));
            };
            throw new Error('refused');
          }
          return history(params, socket);
        };

        await expect(split.syncAddresses()).rejects.toThrow('BitcoinRegtest Electrum server failing: refused');
        expect(disconnects('probe')).toBe(1);
        expect(sent('blockchain.transaction.id_from_pos')).toBe(idFromPos);
        // The control request before the read passed; the one after the refusal sent nothing after its first request.
        expect(controls).toBe(1);
        expect(
          mock.calls.filter(
            (call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === CONTROL_SCRIPTHASH,
          ),
        ).toHaveLength(controls);
        expect(await watched(address)).toMatchObject({ failed_attempts: 0, next_retry_at: null });
        expect(await watched(address)).not.toMatchObject({ status: 'error' });
        expect(log.entries.map((entry) => entry.message)).toContain(
          'Electrum control request not sent after a timeout of this run',
        );
      });
    });

    describe('a confirmed address whose request timed out on the address connection', () => {
      /** A confirmed address, and an address on probation that waits behind it. */
      const prepare = async () => {
        await connectAll();
        const [good, waiting] = [account.address(0, 0), account.address(0, 1)];
        await insertAddresses(good);
        await split.syncAddresses();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        await insertAddresses(waiting);
        return { good, waiting };
      };
      /** Makes the confirmed address a suspect: its read times out on the address connection. */
      const readTimesOut = async () => {
        const history = mock.handlers['blockchain.scripthash.get_history'];
        slow(hashOf(0, 0));
        const notified = triggers.length;
        mock.notify(hashOf(0, 0), 'changed');
        await until(() => triggers.length > notified);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        await until(() => addressConnection.connected && addressConnection.isSubscribed(hashOf(0, 0)));
        return () => {
          mock.handlers['blockchain.scripthash.get_history'] = history;
        };
      };
      /** Makes the confirmed address a suspect: its subscription times out when the connections are opened again. */
      const subscriptionTimesOut = async () => {
        const subscribe = mock.handlers['blockchain.scripthash.subscribe'];
        mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) =>
          params[0] === hashOf(0, 0) ? hold(socket, () => subscribe(params, socket)) : subscribe(params, socket);
        mock.dropAll();
        await until(() => subscriptionsOf(hashOf(0, 0)) === 2 && disconnects('addresses') === 2);
        release();
        // The subscription timed out, its connection is open again and done resubscribing (without the address), and
        // the server has answered it meanwhile.
        await until(
          () =>
            !mock.busy &&
            connection.connected &&
            addressConnection.connected &&
            probeConnection.connected &&
            !addressConnection.resubscribing,
        );
        expect(disconnects('addresses')).toBe(2);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
        return subscribe;
      };
      const subscriptionsOf = (hash: string) =>
        mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === hash)
          .length;

      it('books nothing while the control request fails, and is refused when its decision times out', async () => {
        const { good } = await prepare();
        await readTimesOut();
        // Nothing booked, and the probe waits.
        expect(await watched(good)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(historyReads(hashOf(0, 1))).toBe(0);
        const control = mock.handlers['blockchain.transaction.id_from_pos'];
        mock.handlers['blockchain.transaction.id_from_pos'] = () => {
          throw new Error('no coinbase');
        };
        await expect(split.syncAddresses()).rejects.toThrow(
          'BitcoinRegtest Electrum server failing: Electrum blockchain.scripthash.get_history timed out',
        );
        expect(await watched(good)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        mock.handlers['blockchain.transaction.id_from_pos'] = control;
        // Read alone after the control request passed, it times out again: its own failure, which refuses a requested
        // address like a too long history. The probe waits.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(good)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
        expect(historyReads(hashOf(0, 0))).toBe(3);
        expect(historyReads(hashOf(0, 1))).toBe(0);
        // The probe reads only once the address connection is open again and done resubscribing.
        await until(() => addressConnection.connected && !addressConnection.resubscribing);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 1))).toBe(1);
      });

      it('is dropped when it is no confirmed address any more, and the run goes on', async () => {
        const { good } = await prepare();
        await readTimesOut();
        await source.query(`DELETE FROM "btc_watched_address" WHERE "address" = $1`, [good]);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(2);
        expect(historyReads(hashOf(0, 1))).toBe(1);
      });

      it('is quarantined when the server refuses its subscription alone', async () => {
        const { good } = await prepare();
        const subscribe = await subscriptionTimesOut();
        mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
          if (params[0] === hashOf(0, 0)) {
            throw new Error('refused');
          }
          return subscribe(params, socket);
        };
        // The run that handles the timeout sends nothing more; the next one decides.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(good)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(good)).toMatchObject({
          status: 'error',
          failed_attempts: 1,
          last_error: 'ElectrumError: refused',
        });
        expect(await quarantinedFor(good, QUARANTINE_MIN_SECONDS)).toBe(true);
      });

      it('waits for a later run while its subscription cannot be sent, then is subscribed and read alone', async () => {
        const { good } = await prepare();
        const subscribe = await subscriptionTimesOut();
        mock.handlers['blockchain.scripthash.subscribe'] = subscribe;
        // The run that handles the timeout sends nothing more.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 1))).toBe(0);
        // As if the connection were gone when the decision subscribes it.
        jest.spyOn(addressConnection, 'subscribe').mockResolvedValueOnce(new Map());
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(1);
        expect(historyReads(hashOf(0, 1))).toBe(0);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        expect(historyReads(hashOf(0, 0))).toBe(2);
        expect(await watched(good)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(historyReads(hashOf(0, 1))).toBe(1);
      });

      it('waits for a later run when a reconnect times out while it is being decided', async () => {
        const { good } = await prepare();
        const restore = await readTimesOut();
        restore();
        // The control request passes; then a subscription of a reconnect times out before the suspect is read.
        const byScripthash = BitcoinStore.prototype.addressesByScripthash;
        const spy = jest.spyOn(BitcoinStore.prototype, 'addressesByScripthash').mockImplementationOnce(async function (
          this: BitcoinStore,
          hashes: readonly string[],
        ) {
          reconnectTimesOut();
          return byScripthash.call(this, hashes);
        });
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          spy.mockRestore();
        }
        expect(historyReads(hashOf(0, 0))).toBe(2);
        expect(historyReads(hashOf(0, 1))).toBe(0);
        expect(await watched(good)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      });
    });

    /** As if a subscription of a reconnect of the address connection had timed out just now. */
    const reconnectTimesOut = () =>
      split.onSubscribeFailed('ee'.repeat(32), new ElectrumTimeoutError('blockchain.scripthash.subscribe'));
    /** Reports such a timeout once the probe has the answer to the history of this scripthash. */
    const timeoutDuringHistory = (hash: string, after = 'blockchain.scripthash.get_history') => {
      const request = probeConnection.request.bind(probeConnection);
      return jest
        .spyOn(probeConnection, 'request')
        .mockImplementation(async (method: string, params?: readonly unknown[]) => {
          const answer = await request(method, params);
          if (method === after && params?.[0] === hash) {
            reconnectTimesOut();
          }
          return answer;
        });
    };

    describe('a timeout of a reconnect that leaves an address confirmed but not subscribed', () => {
      const subscriptionsOf = (hash: string) =>
        mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === hash)
          .length;

      it('subscribes an address synced on probation by a later run when the timeout came before its subscription', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        // The timeout is reported once the reads of the address are done, while it is being saved.
        const spy = timeoutDuringHistory(hashOf(0, 0), 'blockchain.scripthash.listunspent');
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          spy.mockRestore();
        }
        // Synced and confirmed in the database, but its confirming subscription was not sent.
        expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        expect(subscriptionsOf(hashOf(0, 0))).toBe(0);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
        // The next run ends on the waiting timeout; the one after it subscribes every confirmed address that is not.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      });

      it('sends no batch subscription when the timeout comes while the confirmed addresses are loaded', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        await source.query(
          `UPDATE "btc_watched_address" SET "scripthash" = $2, "status" = 'synced', "synced_at" = now() WHERE "address" = $1`,
          [address, hashOf(0, 0)],
        );
        const requestedSinceSync = BitcoinStore.prototype.requestedSinceSync;
        const spy = jest.spyOn(BitcoinStore.prototype, 'requestedSinceSync').mockImplementationOnce(async function (
          this: BitcoinStore,
          since: Date | null,
        ) {
          reconnectTimesOut();
          return requestedSinceSync.call(this, since);
        });
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          spy.mockRestore();
        }
        expect(subscriptionsOf(hashOf(0, 0))).toBe(0);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
      });
    });

    describe('a timeout of a reconnect while a read on probation is on its way', () => {
      it('sends no further request for that address or another one, and books nothing', async () => {
        await connectAll();
        const [first, second] = [account.address(0, 0), account.address(0, 1)];
        await insertAddresses(first, second);
        const spy = timeoutDuringHistory(hashOf(0, 0));
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          spy.mockRestore();
        }
        const sent = (hash: string) => mock.calls.filter((call) => call.params[0] === hash).map((call) => call.method);
        expect(sent(hashOf(0, 0))).toEqual(['blockchain.scripthash.get_history']);
        expect(sent(hashOf(0, 1))).toEqual([]);
        expect(await watched(first)).toMatchObject({ synced_at: null, failed_attempts: 0, next_retry_at: null });
      });

      it('takes the turn of the read that was sent, even with nothing booked, and none for an address not reached', async () => {
        await connectAll();
        const [first, second] = [account.address(0, 0), account.address(0, 1)];
        await insertAddresses(first, second);
        await requestedBy(TURN_ACCOUNTS[0], first, 2);
        await requestedBy(TURN_ACCOUNTS[1], second, 1);
        const spy = timeoutDuringHistory(hashOf(0, 0));
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          spy.mockRestore();
        }
        expect(historyReads(hashOf(0, 1))).toBe(0);
        expect(await watched(first)).toMatchObject({ synced_at: null, failed_attempts: 0, next_retry_at: null });
        expect(await turns()).toEqual([TURN_ACCOUNTS[0]]);
      });

      it('does not unsubscribe a requested address over the history bound, but stops watching it', async () => {
        await connectAll();
        const requested = account.address(0, 0);
        await insertAddresses(requested);
        histories.set(
          hashOf(0, 0),
          Array.from({ length: MAX_REQUESTED_ADDRESS_HISTORY + 1 }, () => ({ tx_hash: '00', height: 0 })),
        );
        const spy = timeoutDuringHistory(hashOf(0, 0));
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          spy.mockRestore();
        }
        expect(await watched(requested)).toMatchObject({ status: 'error', last_error: HISTORY_TOO_LONG });
        expect(mock.calls.filter((call) => call.method === 'blockchain.scripthash.unsubscribe')).toEqual([]);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
      });
    });

    describe('a requested address whose history lookup times out, like a huge one at electrs', () => {
      const TIMED_OUT_HISTORY = 'ElectrumTimeoutError: Electrum blockchain.scripthash.get_history timed out';
      const refusedAfterTimeouts = () =>
        metrics.get('wallet_sync_bitcoin_address_syncs_total', {
          blockchain: 'BitcoinRegtest',
          result: 'history_timed_out',
        });
      const controlRequests = () =>
        mock.calls.filter(
          (call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === CONTROL_SCRIPTHASH,
        ).length;

      it('is refused like a too long history on its first own timeout, after the control request, for good', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        await requestedBy(TURN_ACCOUNTS[0], address, 1);
        slow(hashOf(0, 0));
        // Read after the control request passed: its own timeout refuses it at once.
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(controlRequests()).toBe(1);
        expect(historyReads(hashOf(0, 0))).toBe(1);
        expect(await turns()).toEqual([TURN_ACCOUNTS[0]]);
        expect(await watched(address)).toMatchObject({
          status: 'error',
          last_error: HISTORY_TOO_LONG,
          confirmed_balance: '0',
          unconfirmed_balance: '0',
          electrum_status: null,
        });
        expect(refusedAfterTimeouts()).toBe(1);
        expect(log.entries).toContainEqual(
          expect.objectContaining({
            message: 'address refused',
            fields: expect.objectContaining({ reason: 'history lookup timed out' }),
          }),
        );
        // No longer watched: no request after the timeout of the run, and no subscription at a reconnect.
        expect(addressConnection.watched()).not.toContain(hashOf(0, 0));
        expect(mock.calls.filter((call) => call.method === 'blockchain.scripthash.unsubscribe')).toEqual([]);
        // Not read again: neither by the next run, nor by a sync started anew over the same database.
        await until(() => probeConnection.connected);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        const restarted = new BitcoinChainSync(
          { network: REGTEST, genesisHash: GENESIS, electrum: { host: '127.0.0.1', port: mock.port } },
          { gapLimit: GAP, reorgDepth: DEPTH, maxIndexLag: 2 },
          new BitcoinStore(db, 'BitcoinRegtest'),
          () => connection,
          metrics,
          log,
          (job) => triggers.push(job),
          () => addressConnection,
          () => probeConnection,
        );
        await expect(restarted.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(1);
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(false);
        const store = new BitcoinStore(db, 'BitcoinRegtest');
        expect((await store.probationAddresses(100)).map((row) => row.address)).not.toContain(address);
        expect(await store.countFailing()).toBe(0);
      });

      it('keeps quarantining an address of a registered descriptor, whose lookup is retried', async () => {
        await addDescriptor();
        await connectAll();
        const address = account.address(0, 0);
        slow(hashOf(0, 0));
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(address)).toMatchObject({
          status: 'error',
          failed_attempts: 1,
          last_error: TIMED_OUT_HISTORY,
        });
        await endQuarantine(address);
        await until(() => probeConnection.connected);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(2);
        expect(await watched(address)).toMatchObject({
          status: 'error',
          failed_attempts: 2,
          last_error: TIMED_OUT_HISTORY,
        });
        expect(await quarantinedFor(address, 2 * QUARANTINE_TIMEOUT_SECONDS)).toBe(true);
        expect(refusedAfterTimeouts()).toBeUndefined();
        // Its reads need no control request.
        expect(controlRequests()).toBe(0);
        // A refusal is never written over a descriptor's address, also when the descriptor linked it during the read.
        expect(await new BitcoinStore(db, 'BitcoinRegtest').refuseAfterHistoryTimeout(address)).toBe(false);
        expect(await watched(address)).toMatchObject({ status: 'error', last_error: TIMED_OUT_HISTORY });
      });

      it('is only quarantined when a descriptor linked it while its lookup was on its way', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        // Its lookup is never answered, and times out only once it is held back.
        const history = mock.handlers['blockchain.scripthash.get_history'];
        const lookups: Socket[] = [];
        mock.handlers['blockchain.scripthash.get_history'] = (params, socket) =>
          params[0] === hashOf(0, 0) ? new Promise(() => void lookups.push(socket)) : history(params, socket);
        const run = split.syncAddresses();
        await until(() => lookups.length === 1);
        // The wallet's own descriptor links the address meanwhile: from now on it is always followed.
        const descriptorId = await addDescriptor();
        await source.query(`UPDATE "btc_watched_address" SET "descriptor_id" = $2 WHERE "address" = $1`, [
          address,
          descriptorId,
        ]);
        held.add(lookups[0]);
        await expect(run).resolves.toBeUndefined();
        expect(await watched(address)).toMatchObject({
          status: 'error',
          failed_attempts: 1,
          last_error: TIMED_OUT_HISTORY,
          descriptor_id: descriptorId,
        });
        expect(refusedAfterTimeouts()).toBeUndefined();
      });

      it.each([
        ['a ping', 'server.ping', 'chain'],
        // This one does not end the run, but the server was slow before the lookup timed out.
        ['the lowest fee rate', 'blockchain.relayfee', 'relayFee'],
      ] as const)('is not refused behind an earlier timeout of %s', async (_, method, role) => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        slow(hashOf(0, 0));
        // Another request of the run times out first, while its lookup is on its way.
        const request = probeConnection.request.bind(probeConnection);
        const spy = jest
          .spyOn(probeConnection, 'request')
          .mockImplementation(async (asked: string, params?: readonly unknown[]) => {
            const answer = request(asked, params);
            if (asked === 'blockchain.scripthash.get_history' && params?.[0] === hashOf(0, 0)) {
              split.onTimeout(method, [], role);
            }
            return answer;
          });
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          spy.mockRestore();
        }
        expect(historyReads(hashOf(0, 0))).toBe(1);
        expect(await watched(address)).toMatchObject({
          status: 'pending',
          failed_attempts: 0,
          last_error: null,
        });
        expect(log.messages('warn')).toContain(
          'address timed out behind an earlier timeout of this run, nothing booked',
        );
        expect(refusedAfterTimeouts()).toBeUndefined();
      });

      it('is not quarantined when the relay fee handshake timed out first, on the same block header', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        // A payment in a block the store lacks, which is the checkpoint of the chain as well (block 2000000 of Mutinynet).
        const CHECKPOINT = 50;
        const funding = fundingTx([[address, 1_000n]]);
        addTx(funding);
        histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: CHECKPOINT }]);
        unspent.set(hashOf(0, 0), [{ tx_hash: funding.txid, tx_pos: 0, height: CHECKPOINT, value: 1_000 }]);
        const timeouts = jest.spyOn(split, 'onTimeout');
        const relayFee = new ElectrumConnection(
          'BitcoinRegtest',
          { host: '127.0.0.1', port: mock.port },
          { genesisHash: GENESIS, checkpoint: { height: CHECKPOINT, hash: chain[CHECKPOINT].hash } },
          split,
          log,
          metrics,
          // No second connect during the test.
          { requestTimeoutMs: TIMEOUT, pingIntervalMs: 60_000, minBackoffMs: 60_000, maxBackoffMs: 60_000 },
          connector,
          'relayFee',
        );
        // First the handshake of the relay fee times out, during the lookup of the address.
        const history = mock.handlers['blockchain.scripthash.get_history'];
        mock.handlers['blockchain.scripthash.get_history'] = async (params, socket) => {
          relayFee.start();
          await until(() => timeouts.mock.calls.length > 0);
          return history(params, socket);
        };
        // Then a ping of the chain connection, while the probe waits for the same header, which times out last.
        const header = mock.handlers['blockchain.block.header'];
        mock.handlers['blockchain.block.header'] = (params, socket) => {
          if (params[0] !== CHECKPOINT) {
            return header(params, socket);
          }
          if (timeouts.mock.calls.length > 0) {
            split.onTimeout('server.ping', [], 'chain');
          }
          return hold(socket, () => header(params, socket));
        };
        try {
          await expect(split.syncAddresses()).resolves.toBeUndefined();
        } finally {
          await relayFee.stop();
        }
        expect(timeouts.mock.calls).toEqual([
          ['blockchain.block.header', [CHECKPOINT], 'relayFee'],
          ['server.ping', [], 'chain'],
          ['blockchain.block.header', [CHECKPOINT], 'probe'],
        ]);
        expect(await watched(address)).toMatchObject({
          status: 'pending',
          failed_attempts: 0,
          next_retry_at: null,
          last_error: null,
        });
        expect(log.messages('warn')).toContain(
          'address timed out behind an earlier timeout of this run, nothing booked',
        );
      });

      it('refuses a synced requested address when the decision on it times out, and deletes its rows', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        const funding = fundingTx([[address, 1_000n]]);
        addTx(funding);
        histories.set(hashOf(0, 0), [{ tx_hash: funding.txid, height: 0 }]);
        unspent.set(hashOf(0, 0), [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 1_000 }]);
        await split.syncAddresses();
        expect(await watched(address)).toMatchObject({ status: 'synced', unconfirmed_balance: '1000' });
        expect(addressConnection.isSubscribed(hashOf(0, 0))).toBe(true);
        // Its lookup no longer answers in time: the read of a notification makes it a suspect, nothing booked.
        slow(hashOf(0, 0));
        const notified = triggers.length;
        mock.notify(hashOf(0, 0), 'changed');
        await until(() => triggers.length > notified);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
        // The decision reads it alone after the control request: its own timeout refuses it.
        await until(() => addressConnection.connected && addressConnection.isSubscribed(hashOf(0, 0)));
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(historyReads(hashOf(0, 0))).toBe(3);
        // One before its first read on probation, one before the decision.
        expect(controlRequests()).toBe(2);
        expect(await watched(address)).toMatchObject({
          status: 'error',
          last_error: HISTORY_TOO_LONG,
          confirmed_balance: '0',
          unconfirmed_balance: '0',
        });
        expect(await source.query(`SELECT * FROM "btc_address_transaction" WHERE "address" = $1`, [address])).toEqual(
          [],
        );
        expect(await source.query(`SELECT * FROM "btc_utxo" WHERE "address" = $1`, [address])).toEqual([]);
        expect(addressConnection.watched()).not.toContain(hashOf(0, 0));
        expect(refusedAfterTimeouts()).toBe(1);
      });

      it('only quarantines a requested address when another request of its read timed out', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        // Its history answers; its unspent outputs time out.
        const listUnspent = mock.handlers['blockchain.scripthash.listunspent'];
        mock.handlers['blockchain.scripthash.listunspent'] = (params, socket) =>
          params[0] === hashOf(0, 0) ? hold(socket, () => []) : listUnspent(params, socket);
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(controlRequests()).toBe(1);
        expect(await watched(address)).toMatchObject({
          status: 'error',
          failed_attempts: 1,
          last_error: 'ElectrumTimeoutError: Electrum blockchain.scripthash.listunspent timed out',
        });
        expect(refusedAfterTimeouts()).toBeUndefined();
      });

      it('reads no requested address while the control request fails, books nothing, and fails the run', async () => {
        await connectAll();
        const address = account.address(0, 0);
        await insertAddresses(address);
        await requestedBy(TURN_ACCOUNTS[0], address, 1);
        const control = mock.handlers['blockchain.transaction.id_from_pos'];
        mock.handlers['blockchain.transaction.id_from_pos'] = () => {
          throw new Error('no coinbase');
        };
        await expect(split.syncAddresses()).rejects.toThrow(
          'BitcoinRegtest Electrum server failing: control request before a requested address',
        );
        expect(historyReads(hashOf(0, 0))).toBe(0);
        expect(await watched(address)).toMatchObject({ synced_at: null, failed_attempts: 0, last_error: null });
        expect(await turns()).toEqual([]);
        expect(log.messages('warn')).toContain('Electrum control request failed');
        // Once it passes, the address is read.
        mock.handlers['blockchain.transaction.id_from_pos'] = control;
        await expect(split.syncAddresses()).resolves.toBeUndefined();
        expect(await watched(address)).toMatchObject({ status: 'synced' });
      });
    });
  });

  describe('reconnect', () => {
    it('fails a run that loses its connection, books nothing on the address, and keeps its notifications', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      await sync.syncAddresses();
      const funding = fundingTx([[address, 2_000n]]);
      addTx(funding);
      await setAddress(
        hashOf(0, 0),
        [{ tx_hash: funding.txid, height: 0 }],
        [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 2_000 }],
      );
      const history = mock.handlers['blockchain.scripthash.get_history'];
      let drop = true;
      mock.handlers['blockchain.scripthash.get_history'] = (params, socket) => {
        if (drop) {
          drop = false;
          // A notification that arrives while the run fails is newer than the one the run took and is kept.
          sync.onStatus(hashOf(0, 0), 'during');
          mock.dropAll();
          return new Promise(() => undefined);
        }
        return history(params, socket);
      };
      sync.onStatus('ab'.repeat(32), 'before');
      const hash = hashOf(0, 0);
      const subscribes = () =>
        mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === hash)
          .length;
      const subscribedBefore = subscribes();
      await expect(sync.syncAddresses()).rejects.toThrow('Electrum connection closed');
      expect(await watched(address)).toMatchObject({ status: 'synced', failed_attempts: 0 });
      // Open again and done resubscribing the address, however long that takes.
      await until(() => subscribes() > subscribedBefore && connection.connected && !connection.resubscribing);
      await sync.syncAddresses();
      expect(await watched(address)).toMatchObject({ status: 'synced', unconfirmed_balance: '2000' });
    });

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

  describe('a run that ends on a timeout of a request on another connection', () => {
    /** A payment to the address, which the server notifies. */
    const pay = async (address: string, hash: string) => {
      const funding = fundingTx([[address, 2_000n]]);
      addTx(funding);
      await setAddress(
        hash,
        [{ tx_hash: funding.txid, height: 0 }],
        [{ tx_hash: funding.txid, tx_pos: 0, height: 0, value: 2_000 }],
      );
    };
    /**
     * Reports a timed-out ping, as the chain or the probe connection would, while the server serves the next history
     * read: the connection of the addresses stays open, so no resubscription brings their status hashes again.
     */
    const pingTimesOutDuringNextRead = () => {
      const history = mock.handlers['blockchain.scripthash.get_history'];
      mock.handlers['blockchain.scripthash.get_history'] = (params, socket) => {
        mock.handlers['blockchain.scripthash.get_history'] = history;
        sync.onTimeout('server.ping', []);
        return history(params, socket);
      };
    };
    const controlRequests = () =>
      mock.calls.filter(
        (call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] === CONTROL_SCRIPTHASH,
      ).length;

    it('keeps the status hashes it took, so the confirmed addresses after the cut are read by a later run', async () => {
      await connect();
      const addresses = [account.address(0, 0), account.address(0, 1)];
      await insertAddresses(...addresses);
      await sync.syncAddresses();
      expect(connection.isSubscribed(hashOf(0, 0)) && connection.isSubscribed(hashOf(0, 1))).toBe(true);
      await pay(addresses[0], hashOf(0, 0));
      await pay(addresses[1], hashOf(0, 1));
      pingTimesOutDuringNextRead();
      await expect(sync.syncAddresses()).resolves.toBeUndefined();
      expect(connection.connected).toBe(true);
      for (let run = 0; run < 3; run++) {
        await expect(sync.syncAddresses()).resolves.toBeUndefined();
      }
      for (const address of addresses) {
        expect(await watched(address)).toMatchObject({
          status: 'synced',
          unconfirmed_balance: '2000',
          failed_attempts: 0,
        });
      }
    });

    it('keeps a suspect whose decision came behind another timeout, and decides on it in a later run', async () => {
      await connect();
      const address = account.address(0, 0);
      await insertAddresses(address);
      await sync.syncAddresses();
      expect(sync.unfinished).toBe(false);
      await pay(address, hashOf(0, 0));
      // Its read is cut by the timeout: a suspect, for which the job is repeated.
      pingTimesOutDuringNextRead();
      await expect(sync.syncAddresses()).resolves.toBeUndefined();
      expect(sync.unfinished).toBe(true);
      expect(await watched(address)).toMatchObject({ unconfirmed_balance: '0', failed_attempts: 0 });
      // The decision: the control request passes, then another timeout comes first while the suspect is read alone.
      const before = controlRequests();
      pingTimesOutDuringNextRead();
      await expect(sync.syncAddresses()).resolves.toBeUndefined();
      expect(controlRequests()).toBe(before + 1);
      expect(await watched(address)).toMatchObject({
        status: 'synced',
        unconfirmed_balance: '0',
        failed_attempts: 0,
        next_retry_at: null,
      });
      // Nothing booked, and still a suspect: the next run decides on it again.
      await expect(sync.syncAddresses()).resolves.toBeUndefined();
      expect(controlRequests()).toBe(before + 2);
      expect(await watched(address)).toMatchObject({
        status: 'synced',
        unconfirmed_balance: '2000',
        failed_attempts: 0,
      });
      expect(sync.unfinished).toBe(false);
    });

    it('sends no further subscription after the timeout, and subscribes the rest in the next run', async () => {
      await connect();
      const addresses = Array.from({ length: SUBSCRIPTIONS_AT_ONCE + 20 }, (_, index) => account.address(0, index));
      await insertAddresses(...addresses);
      // Confirmed addresses that are not subscribed yet: the run subscribes them in two groups.
      await source.query(
        `UPDATE "btc_watched_address" w SET "scripthash" = data."hash", "status" = 'synced', "synced_at" = now()
         FROM unnest($1::text[], $2::text[]) AS data("address", "hash") WHERE w."address" = data."address"`,
        [addresses, addresses.map((_, index) => hashOf(0, index))],
      );
      const subscribe = mock.handlers['blockchain.scripthash.subscribe'];
      mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
        mock.handlers['blockchain.scripthash.subscribe'] = subscribe;
        sync.onTimeout('server.ping', []);
        return subscribe(params, socket);
      };
      const subscriptions = () =>
        mock.calls.filter(
          (call) => call.method === 'blockchain.scripthash.subscribe' && call.params[0] !== CONTROL_SCRIPTHASH,
        ).length;

      await expect(sync.syncAddresses()).resolves.toBeUndefined();
      expect(subscriptions()).toBe(SUBSCRIPTIONS_AT_ONCE);
      expect(connection.subscribed).toBe(SUBSCRIPTIONS_AT_ONCE);
      expect(connection.connected).toBe(true);
      await expect(sync.syncAddresses()).resolves.toBeUndefined();
      expect(subscriptions()).toBe(addresses.length);
      expect(connection.subscribed).toBe(addresses.length);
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
