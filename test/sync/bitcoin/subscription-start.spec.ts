import type { IncomingMessage, ServerResponse } from 'node:http';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import { BitcoinChainSync } from '../../../src/sync/bitcoin/bitcoin-chain-sync';
import type {
  AddressSync,
  BitcoinStore,
  ProbationAddress,
  WatchedAddress,
} from '../../../src/sync/bitcoin/bitcoin-store';
import { socketConnector } from '../../../src/sync/bitcoin/electrum-client';
import {
  ElectrumConnection,
  GROUPS_PER_STAGE,
  SUBSCRIPTIONS_AT_ONCE,
} from '../../../src/sync/bitcoin/electrum-connection';
import { healthHandler } from '../../../src/sync/health-server';
import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { pollUntil } from '../../support/poll';
import { testAccount } from '../support/chain-fixtures';
import { ElectrumMock, MOCK_GENESIS_HASH } from '../support/electrum-mock';
import { MemoryLogger, RecordingDb } from '../support/fakes';

const SUBSCRIBE = 'blockchain.scripthash.subscribe';
const JOB = 'bitcoin.BitcoinRegtest.addresses';
/** The limit of `/health`: without an advance this long a start is stuck. */
const STALE_AFTER_MS = 120_000;
/** Never runs by itself: only `requestTimesOut` ends a request (A38: no test fails for a time). */
const REQUEST_TIMEOUT_MS = 60_000;
const STAGE = GROUPS_PER_STAGE * SUBSCRIPTIONS_AT_ONCE;

/** The part of the tables the address job uses, in memory; no address has a history. */
class MemoryStore {
  readonly confirmed = new Map<string, WatchedAddress>();
  readonly probation: ProbationAddress[] = [];
  readonly saved: string[] = [];
  readonly failed: string[] = [];

  private rows = (hashes: Iterable<string>) =>
    [...hashes].flatMap((hash) => this.confirmed.get(hash) ?? []).map((row) => ({ ...row }));

  add(count: number): string[] {
    const hashes = Array.from({ length: count }, (_, index) => index.toString(16).padStart(64, '0'));
    hashes.forEach((hash) =>
      this.confirmed.set(hash, {
        address: `address-${hash}`,
        scripthash: hash,
        status: 'synced',
        electrumStatus: null,
        descriptorId: null,
        syncedAt: new Date(0),
      }),
    );
    return hashes;
  }

  request(address: string): void {
    this.probation.push({
      address,
      scripthash: null,
      status: 'pending',
      electrumStatus: null,
      descriptorId: null,
      syncedAt: null,
      turnAccountId: null,
    });
  }

  expireRequested = async () => [];
  knownScripthashes = async (hashes: readonly string[]) => new Set(hashes);
  descriptors = async () => [];
  confirmedAddresses = async () => this.rows(this.confirmed.keys());
  pendingConfirmedAddresses = async () => [];
  addressesByScripthash = async (hashes: readonly string[]) => this.rows(hashes);
  requestedSinceSync = async () => ({ rows: [], now: new Date() });
  probationAddresses = async () => this.probation.map((row) => ({ ...row }));
  setScripthash = async () => undefined;
  takeTurn = async () => undefined;
  transactions = async () => new Map();
  blocksAt = async () => new Map();
  saveBlocks = async () => undefined;
  countAddresses = async () => this.confirmed.size;
  countFailing = async () => this.failed.length;
  demote = async (hash: string) => this.fail(hash);
  quarantine = async (hash: string) => this.fail(hash);
  confirm = async () => undefined;

  /** No confirmed address any more. */
  private fail(hash: string): void {
    this.confirmed.delete(hash);
    this.failed.push(hash);
  }

  saveAddressSync = async ({ address, electrumStatus }: AddressSync) => {
    this.saved.push(address);
    const index = this.probation.findIndex((row) => row.address === address);
    if (index >= 0) {
      const [row] = this.probation.splice(index, 1);
      const scripthash = `requested-${address}`;
      this.confirmed.set(scripthash, { ...row, scripthash, status: 'synced', electrumStatus, syncedAt: new Date() });
    }
  };
}

describe('the start of the address subscriptions (Electrum mock, store in memory)', () => {
  let clock: number;
  let mock: ElectrumMock;
  let store: MemoryStore;
  let addresses: ElectrumConnection;
  let connections: ElectrumConnection[];
  let runner: JobRunner;
  let sync: BitcoinChainSync;
  const metrics = new SyncMetrics();
  const requestTimers = new Map<unknown, () => void>();

  /** The answers of the open group while the server holds them (`holdGroups`). */
  let open: (() => void)[] = [];

  const until = (check: () => boolean) => pollUntil(check);
  const asked = (hash: string) =>
    mock.calls.filter((call) => call.method === SUBSCRIBE && call.params[0] === hash).length;

  /** The server answers the subscriptions of these scripthashes only with `answerGroup`. */
  const holdGroups = (hashes: readonly string[]) => {
    const held = new Set(hashes);
    const subscribe = mock.handlers[SUBSCRIBE];
    mock.handlers[SUBSCRIBE] = (params, socket) =>
      held.has(params[0] as string)
        ? new Promise((resolve) => open.push(() => resolve(subscribe(params, socket))))
        : subscribe(params, socket);
  };
  const answerGroup = async () => {
    await until(() => open.length > 0);
    open.splice(0).forEach((answer) => answer());
  };
  /** Ends every open request on the running timers. */
  const requestTimesOut = () => {
    const running = [...requestTimers.values()];
    requestTimers.clear();
    running.forEach((run) => run());
  };

  /** What `GET /health` answers. */
  const health = () => {
    const answer = { code: 0, body: '' };
    const response = {
      writeHead: (code: number) => {
        answer.code = code;
        return response;
      },
      end: (body: string) => {
        answer.body = body;
      },
    };
    const source = { health: () => runner.health(), checks: () => [sync.subscriptionHealth()] };
    healthHandler(source, metrics)(
      { url: '/health', method: 'GET' } as IncomingMessage,
      response as unknown as ServerResponse,
    );
    const { status, jobs, checks } = JSON.parse(answer.body);
    return { code: answer.code, status, job: jobs[0], check: checks[0] };
  };

  beforeEach(async () => {
    clock = Date.UTC(2026, 11, 30);
    open = [];
    requestTimers.clear();
    // Before the sync and the runner are built: both keep the clock they are built with.
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const { setTimeout: start, clearTimeout: stop } = global;
    jest.spyOn(global, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== REQUEST_TIMEOUT_MS) {
        return start(run, ms);
      }
      const handle = {};
      requestTimers.set(handle, run);
      return handle;
    }) as typeof setTimeout);
    jest.spyOn(global, 'clearTimeout').mockImplementation((handle) => {
      if (!requestTimers.delete(handle)) {
        stop(handle);
      }
    });
    mock = new ElectrumMock();
    // The control request before a requested address is read, and the empty history of every address.
    mock.handlers['blockchain.transaction.id_from_pos'] = () => 'coinbase';
    mock.handlers['blockchain.transaction.get'] = () => ({ confirmations: 1 });
    mock.handlers['blockchain.scripthash.get_history'] = () => [];
    mock.handlers['blockchain.scripthash.listunspent'] = () => [];
    await mock.listen();
    store = new MemoryStore();
    const log = new MemoryLogger();
    const network = BITCOIN_NETWORKS.BitcoinRegtest;
    const electrum = { host: '127.0.0.1', port: mock.port };
    sync = new BitcoinChainSync(
      { network, genesisHash: MOCK_GENESIS_HASH, electrum },
      { gapLimit: 20, reorgDepth: 6, maxIndexLag: 2 },
      store as unknown as BitcoinStore,
      () => connections[0],
      metrics,
      log,
      (kind) => runner.trigger(`bitcoin.BitcoinRegtest.${kind}`),
      () => addresses,
      () => connections[2],
    );
    connections = (['chain', 'addresses', 'probe'] as const).map(
      (role) =>
        new ElectrumConnection(
          'BitcoinRegtest',
          electrum,
          MOCK_GENESIS_HASH,
          sync,
          log,
          metrics,
          { requestTimeoutMs: REQUEST_TIMEOUT_MS, pingIntervalMs: 3_600_000, minBackoffMs: 10, maxBackoffMs: 20 },
          socketConnector,
          role,
        ),
    );
    addresses = connections[1];
    runner = new JobRunner(
      [
        {
          name: JOB,
          intervalMs: 20,
          run: () => sync.syncAddresses(),
          advancedAt: () => sync.subscriptionsAdvancedAt,
        },
      ],
      new JobStateStore(new RecordingDb()),
      metrics,
      log,
      STALE_AFTER_MS,
    );
  });

  afterEach(async () => {
    // The connections first: a run that waits for an answer ends with them.
    await Promise.all(connections.map((connection) => connection.stop()));
    await runner.stop();
    await mock.close();
    jest.restoreAllMocks();
  });

  const start = async () => {
    connections.forEach((connection) => connection.start());
    await until(() => connections.every((connection) => connection.connected));
    runner.start();
  };

  it('subscribes in groups, and /health answers 200 with the progress however long the start takes', async () => {
    const hashes = store.add(2 * STAGE + 120);
    holdGroups(hashes);
    const startedAt = new Date(clock).toISOString();
    expect(health()).toMatchObject({
      code: 200,
      status: 'degraded',
      job: { healthy: true, lastSuccessAt: null },
      check: {
        name: 'bitcoin.BitcoinRegtest.subscriptions',
        status: 'degraded',
        reason: 'subscribing the addresses',
        subscribed: 0,
        total: null,
        advancedAt: startedAt,
      },
    });
    await start();
    const groups = Math.ceil(hashes.length / SUBSCRIPTIONS_AT_ONCE);
    for (let group = 0; group < groups; group++) {
      await until(() => open.length > 0);
      const subscribed = group * SUBSCRIPTIONS_AT_ONCE;
      const advancedAt = new Date(clock).toISOString();
      // Every group takes 100 s: a stage lasts far longer than the limit without a successful run.
      clock += 100_000;
      expect(health()).toMatchObject({
        code: 200,
        status: 'degraded',
        job: { healthy: true },
        check: { status: 'degraded', subscribed, total: hashes.length, advancedAt },
      });
      await answerGroup();
      await until(() => addresses.subscribed > subscribed);
    }
    await until(() => health().status === 'ok');
    expect(health()).toMatchObject({
      code: 200,
      job: { healthy: true },
      check: { status: 'ok', subscribed: hashes.length, total: hashes.length },
    });
    expect(mock.batches).toEqual([...Array(groups - 1).fill(SUBSCRIPTIONS_AT_ONCE), 20]);
    expect(hashes.every((hash) => asked(hash) === 1)).toBe(true);
  });

  it('reports a reconnect that subscribes more than one group like a start, from its first group on', async () => {
    // One stage of the connect, and less than a stage for the run after it.
    const hashes = store.add(STAGE + 120);
    await start();
    await until(() => health().status === 'ok');
    holdGroups(hashes);
    mock.dropAll();
    for (let group = 0; group * SUBSCRIPTIONS_AT_ONCE < hashes.length; group++) {
      await until(() => open.length > 0);
      const subscribed = group * SUBSCRIPTIONS_AT_ONCE;
      clock += 100_000;
      const { code, status, check } = health();
      expect({ code, status }).toEqual({ code: 200, status: 'degraded' });
      expect(check).toMatchObject({ status: 'degraded', subscribed, total: hashes.length });
      // Before the first group is answered nothing has advanced on the new connection.
      expect(check.advancedAt === null).toBe(group === 0);
      await answerGroup();
      await until(() => addresses.subscribed > subscribed);
    }
    await until(() => health().status === 'ok');
    expect(health().check).toMatchObject({ subscribed: hashes.length, total: hashes.length });
  });

  it('answers 503 once a start has not advanced for the limit, and 200 again when it goes on', async () => {
    const hashes = store.add(STAGE);
    holdGroups(hashes);
    await start();
    await answerGroup();
    await until(() => addresses.subscribed === SUBSCRIPTIONS_AT_ONCE && open.length > 0);
    const advancedAt = new Date(clock).toISOString();
    clock += STALE_AFTER_MS;
    expect(health().code).toBe(200);
    clock += 1;
    expect(health()).toMatchObject({
      code: 503,
      status: 'unhealthy',
      job: { job: JOB, healthy: false },
      check: { status: 'degraded', subscribed: SUBSCRIPTIONS_AT_ONCE, total: STAGE, advancedAt },
    });
    await answerGroup();
    await until(() => addresses.subscribed === 2 * SUBSCRIPTIONS_AT_ONCE);
    expect(health()).toMatchObject({ code: 200, status: 'degraded' });
  });

  it('answers 503 when the start never gets a connection', async () => {
    store.add(10);
    runner.start();
    await until(() => health().job.lastError === 'BitcoinRegtest Electrum not connected');
    expect(health().code).toBe(200);
    clock += STALE_AFTER_MS + 1;
    expect(health()).toMatchObject({ code: 503, status: 'unhealthy', check: { subscribed: 0, total: null } });
  });

  it('reads an address requested during the start after one stage, not after all subscriptions', async () => {
    // One queue for all connections, like electrs.
    mock.serial = true;
    const hashes = store.add(3 * STAGE);
    holdGroups(hashes);
    await start();
    await answerGroup();
    await until(() => open.length > 0);
    // Requested while the second group is open.
    const requested = testAccount(Buffer.alloc(32, 3)).address(0, 0);
    store.request(requested);
    for (let group = 1; group < GROUPS_PER_STAGE; group++) {
      expect(store.saved).toEqual([]);
      await answerGroup();
      await until(() => addresses.subscribed >= (group + 1) * SUBSCRIPTIONS_AT_ONCE);
    }
    // No further group is answered: the address is read, and subscribed itself, while 1,000 still wait.
    await until(() => store.saved.length === 1 && addresses.subscribed === STAGE + 1);
    expect(store.saved).toEqual([requested]);
    expect(hashes.filter((hash) => addresses.isSubscribed(hash))).toHaveLength(STAGE);
    // The start goes on with the next stage by itself.
    await answerGroup();
    await until(() => addresses.subscribed === STAGE + SUBSCRIPTIONS_AT_ONCE + 1);
    expect(health()).toMatchObject({ code: 200, status: 'degraded' });
  });

  it('subscribes every address after a group timed out, and the failed run says how many it lost', async () => {
    const hashes = store.add(SUBSCRIPTIONS_AT_ONCE + 10);
    const slow = hashes[20];
    // The only one that is read (when it is decided on), so it needs a real address.
    const row = store.confirmed.get(slow) as WatchedAddress;
    row.address = testAccount(Buffer.alloc(32, 3)).address(0, 0);
    const subscribe = mock.handlers[SUBSCRIBE];
    // Not answered in its group, nor alone at the next connect; answered from then on.
    mock.handlers[SUBSCRIBE] = (params, socket) =>
      params[0] === slow && asked(slow) <= 2 ? new Promise(() => undefined) : subscribe(params, socket);
    await start();
    await until(() => asked(slow) === 1);
    requestTimesOut();
    await until(() => String(health().job.lastError).includes('lost with the connection'));
    // The whole group is lost; the second group was not sent after the timeout, and a later run loads its addresses again.
    expect(health().job.lastError).toBe('50 of 60 scripthash subscriptions lost with the connection');
    expect(asked(hashes[SUBSCRIPTIONS_AT_ONCE])).toBe(0);
    // Alone it times out again: now it is the suspect, and only it.
    await until(() => asked(slow) === 2);
    requestTimesOut();
    await until(() => health().status === 'ok');
    expect(hashes.every((hash) => addresses.isSubscribed(hash))).toBe(true);
    expect(health().check).toMatchObject({ subscribed: hashes.length, total: hashes.length });
    // Nothing booked on any address: the slow one answered when it was decided on, and was read.
    expect(store.failed).toEqual([]);
    expect(store.saved).toEqual([row.address]);
  });
});
