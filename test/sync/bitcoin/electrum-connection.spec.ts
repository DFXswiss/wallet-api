import { CHECKPOINTS, ChainIdentity, GENESIS_HASHES } from '../../../src/sync/bitcoin/bitcoin-config';
import { parseHeader } from '../../../src/sync/bitcoin/chain-data';
import { socketConnector } from '../../../src/sync/bitcoin/electrum-client';
import {
  DEFAULT_ELECTRUM_OPTIONS,
  ElectrumConnection,
  GROUPS_PER_STAGE,
  SUBSCRIPTIONS_AT_ONCE,
} from '../../../src/sync/bitcoin/electrum-connection';
import { SyncMetrics } from '../../../src/sync/metrics';
import { pollUntil } from '../../support/poll';
import { ElectrumMock, MOCK_GENESIS_HASH } from '../support/electrum-mock';
import { MemoryLogger } from '../support/fakes';

type MockHandler = ElectrumMock['handlers'][string];

/** The request timeout never runs by itself: only `letTimePass` ends a request, so no test fails for a time (A38). */
const FAST = { requestTimeoutMs: 60_000, pingIntervalMs: 30, minBackoffMs: 10, maxBackoffMs: 40 };
/** Without pings, so the oldest open request is the one the test names. */
const QUIET = { ...FAST, pingIntervalMs: 60_000 };

/** The genesis header of every signet (BIP-325), as https://mutinynet.com/api/block/<hash>/header answers it. */
const SIGNET_GENESIS_HEX =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a008f4d5fae77031e8ad22203';
/** The header of block 2000000 of Mutinynet, from the same source. */
const MUTINYNET_2000000_HEX =
  '0000002003bf3f4a8fe0457121ba6bd69026cd47322d39dd5362c262b691ec0f03030000cd1b236461447ff66eeafb81f7416f89cc57fe2961edfcdb0068cb79f730c6afab1df367ae77031ebb152900';

/** Polls until the check holds; no deadline of its own, and it ends with the test (test/support/poll.ts). */
const until = (check: () => boolean) => pollUntil(check);

describe('ElectrumConnection (Electrum mock)', () => {
  let mock: ElectrumMock;
  let connection: ElectrumConnection;
  const statuses: [string, string | null][] = [];
  const headers: number[] = [];
  const failures: [string, string][] = [];
  const progress: [number, number][] = [];
  const metrics = new SyncMetrics();
  const log = new MemoryLogger();
  /** The running request timeouts, with the time each has left. */
  const requestTimers = new Map<unknown, { run: () => void; left: number }>();

  /** Lets `ms` pass for the running request timeouts. */
  const letTimePass = (ms: number) => {
    for (const [handle, timer] of [...requestTimers]) {
      timer.left -= ms;
      if (timer.left <= 0 && requestTimers.delete(handle)) {
        timer.run();
      }
    }
  };

  /** The requests of `method` for this scripthash that reached the server. */
  const asked = (method: string, hash: string) =>
    mock.calls.filter((call) => call.method === method && call.params[0] === hash).length;

  const build = (options = FAST, connector = socketConnector, genesis: string | ChainIdentity = MOCK_GENESIS_HASH) =>
    new ElectrumConnection(
      'BitcoinRegtest',
      { host: '127.0.0.1', port: mock.port },
      genesis,
      {
        onStatus: (hash, status) => statuses.push([hash, status]),
        onHeader: (height) => headers.push(height),
        onSubscribeFailed: (hash, error) => failures.push([hash, error.message]),
        onSubscribed: (connects, subscribed) => progress.push([connects, subscribed]),
      },
      log,
      metrics,
      options,
      connector,
    );

  /** Lets the server never answer the subscription of `slow` and refuse the one of `bad`. */
  const poison = () => {
    const original = mock.handlers['blockchain.scripthash.subscribe'];
    mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
      if (params[0] === 'slow') {
        return new Promise(() => undefined);
      }
      if (params[0] === 'bad') {
        throw new Error('history too large');
      }
      return original(params, socket);
    };
  };

  beforeEach(async () => {
    statuses.length = 0;
    headers.length = 0;
    failures.length = 0;
    progress.length = 0;
    requestTimers.clear();
    const { setTimeout: start, clearTimeout: stop } = global;
    jest.spyOn(global, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== FAST.requestTimeoutMs) {
        return start(run, ms);
      }
      const handle = {};
      requestTimers.set(handle, { run, left: ms });
      return handle;
    }) as typeof setTimeout);
    jest.spyOn(global, 'clearTimeout').mockImplementation((handle) => {
      if (!requestTimers.delete(handle)) {
        stop(handle);
      }
    });
    mock = new ElectrumMock();
    await mock.listen();
    connection = build();
  });

  afterEach(async () => {
    await connection.stop();
    await mock.close();
    jest.restoreAllMocks();
  });

  it('says hello with server.version, checks the genesis header, subscribes to headers, and keeps the tip', async () => {
    expect(connection.connected).toBe(false);
    connection.start();
    await until(() => connection.connected);
    expect(mock.calls.slice(0, 3)).toEqual([
      { method: 'server.version', params: ['wallet-sync', '1.4'] },
      { method: 'blockchain.block.header', params: [0] },
      { method: 'blockchain.headers.subscribe', params: [] },
    ]);
    expect(connection.tip?.height).toBe(100);
    mock.newTip(101, '11'.repeat(80));
    await until(() => headers.includes(101));
    expect(metrics.get('wallet_sync_bitcoin_tip_height', { blockchain: 'BitcoinRegtest', source: 'electrum' })).toBe(
      101,
    );
    await expect(connection.request('server.ping')).resolves.toBeNull();
    await expect(connection.request('server.version', ['a', 'b'])).resolves.toEqual(['mock', '1.4']);
  });

  it('subscribes scripthashes, forwards notifications, and pings', async () => {
    connection.start();
    await until(() => connection.connected);
    mock.statuses.set('aa', 's1');
    const answer = await connection.subscribe(['aa', 'bb']);
    expect([...answer]).toEqual([
      ['aa', 's1'],
      ['bb', null],
    ]);
    expect(connection.isSubscribed('aa')).toBe(true);
    expect(connection.subscribed).toBe(2);
    mock.notify('aa', 's2');
    mock.notify('bb', null);
    await until(() => statuses.length === 2);
    expect(statuses).toEqual([
      ['aa', 's2'],
      ['bb', null],
    ]);
    await until(() => mock.calls.some((call) => call.method === 'server.ping'));
  });

  it('unsubscribes scripthashes for good, also from a server without the method and while disconnected', async () => {
    // Unknown to the server (an answer with an error) and while there is no connection: nothing fails.
    await connection.unsubscribe(['cc']);
    connection.start();
    await until(() => connection.connected);
    await connection.subscribe(['aa', 'bb']);
    expect(connection.watched()).toEqual(['aa', 'bb']);
    await connection.unsubscribe(['aa']);
    expect(connection.isSubscribed('aa')).toBe(false);
    expect(connection.watched()).toEqual(['bb']);
    expect(connection.subscribed).toBe(1);
    expect(
      metrics.get('wallet_sync_electrum_subscriptions', { blockchain: 'BitcoinRegtest', connection: 'chain' }),
    ).toBe(1);
    expect(mock.calls).toContainEqual({ method: 'blockchain.scripthash.unsubscribe', params: ['aa'] });
    // A server that knows the method answers it; a new connection subscribes only what is still wanted.
    mock.handlers['blockchain.scripthash.unsubscribe'] = () => true;
    await connection.unsubscribe(['bb']);
    await connection.subscribe(['bb']);
    await connection.stop();
    mock.calls.length = 0;
    connection.start();
    await until(() => connection.connected && connection.isSubscribed('bb'));
    const resubscribed = mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe');
    expect(resubscribed.map((call) => call.params[0])).toEqual(['bb']);
  });

  it('ignores malformed notifications', async () => {
    connection.start();
    await until(() => connection.connected);
    mock.broadcast(
      [
        { method: 'blockchain.scripthash.subscribe', params: [1, 's'] },
        { method: 'blockchain.scripthash.subscribe', params: ['cc', 5] },
        { method: 'blockchain.headers.subscribe', params: [] },
        { method: 'blockchain.headers.subscribe', params: [{ height: 'x', hex: 'y' }] },
        { method: 'blockchain.headers.subscribe', params: [{ height: 5, hex: 6 }] },
        { method: 'something.else', params: [] },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(''),
    );
    await connection.request('server.ping');
    expect(statuses).toEqual([['cc', null]]);
    expect(headers).toEqual([100]);
  });

  it('keeps at most one group of subscriptions or one unsubscription open at the server, also when resubscribing', async () => {
    // The mock records a request when its line arrives (`calls`); one sent at once with others has arrived before the
    // first of them is answered. Each answer takes the server 5 ms, and when it goes out the requests that arrived but
    // are not answered yet are counted, this one included.
    const most = { subscribe: 0, unsubscribe: 0 };
    const slow = (method: keyof typeof most, answer: MockHandler): MockHandler => {
      let answered = 0;
      return (params, socket) =>
        new Promise((resolve) =>
          setTimeout(() => {
            const arrived = mock.calls.filter((call) => call.method === `blockchain.scripthash.${method}`).length;
            most[method] = Math.max(most[method], arrived - answered);
            answered++;
            resolve(answer(params, socket));
          }, 5),
        );
    };
    mock.handlers['blockchain.scripthash.subscribe'] = slow(
      'subscribe',
      mock.handlers['blockchain.scripthash.subscribe'],
    );
    mock.handlers['blockchain.scripthash.unsubscribe'] = slow('unsubscribe', () => true);
    connection.start();
    await until(() => connection.connected);
    const many = Array.from({ length: 2 * SUBSCRIPTIONS_AT_ONCE + 5 }, (_, index) => `hash${index}`);
    await expect(connection.subscribe(many)).resolves.toHaveProperty('size', many.length);
    // Told after every group, with the number of the connection.
    const [one, two] = [SUBSCRIPTIONS_AT_ONCE, 2 * SUBSCRIPTIONS_AT_ONCE];
    expect(progress).toEqual([
      [1, one],
      [1, two],
      [1, many.length],
    ]);
    // A new connection resubscribes all of them (a stop, so the shared disconnect counter stays as it is).
    await connection.stop();
    connection.start();
    await until(() => mock.connections === 2 && connection.connected && connection.subscribed === many.length);
    expect(connection.connects).toBe(2);
    expect(mock.batches).toEqual([one, one, 5, one, one, 5]);
    await connection.unsubscribe(many.slice(0, 6));
    expect(most).toEqual({ subscribe: SUBSCRIPTIONS_AT_ONCE, unsubscribe: 1 });
    expect(mock.calls.filter((call) => call.method === 'blockchain.scripthash.subscribe')).toHaveLength(
      2 * many.length,
    );
    expect(mock.calls.filter((call) => call.method === 'blockchain.scripthash.unsubscribe')).toHaveLength(6);
  });

  it('resubscribes one stage at a connect and leaves the rest wanted for the caller', async () => {
    connection.start();
    await until(() => connection.connected);
    const stage = GROUPS_PER_STAGE * SUBSCRIPTIONS_AT_ONCE;
    const many = Array.from({ length: stage + 5 }, (_, index) => `hash${index}`);
    await connection.subscribe(many);
    await connection.stop();
    connection.start();
    await until(() => mock.connections === 2 && connection.connected && !connection.resubscribing);
    expect(connection.subscribed).toBe(stage);
    expect(connection.watched()).toHaveLength(many.length);
    const rest = many.filter((hash) => !connection.isSubscribed(hash));
    expect(rest).toEqual(many.slice(stage));
    await expect(connection.subscribe(rest)).resolves.toHaveProperty('size', rest.length);
    expect(connection.subscribed).toBe(many.length);
  });

  it('sends no further subscription once the stop check answers true, and keeps the rest consistent', async () => {
    connection.start();
    await until(() => connection.connected);
    const many = Array.from({ length: SUBSCRIPTIONS_AT_ONCE + 5 }, (_, index) => `hash${index}`);
    const sent = (method: string) => mock.calls.filter((call) => call.method === method).length;
    let batches = 0;
    const answer = await connection.subscribe(many, () => batches++ > 0);
    expect(answer.size).toBe(SUBSCRIPTIONS_AT_ONCE);
    expect(sent('blockchain.scripthash.subscribe')).toBe(SUBSCRIPTIONS_AT_ONCE);
    expect(connection.subscribed).toBe(SUBSCRIPTIONS_AT_ONCE);
    expect(connection.isSubscribed(many[SUBSCRIPTIONS_AT_ONCE])).toBe(false);
    // The rest is still wanted: the next connect subscribes it.
    await connection.stop();
    connection.start();
    await until(() => connection.connected && connection.subscribed === many.length);

    mock.handlers['blockchain.scripthash.unsubscribe'] = () => true;
    batches = 0;
    // Unsubscriptions go out one at a time.
    await connection.unsubscribe(many, () => batches++ > 0);
    expect(sent('blockchain.scripthash.unsubscribe')).toBe(1);
    // The rest is no longer watched all the same, also after a reconnect.
    expect(connection.subscribed).toBe(0);
    await connection.stop();
    const subscribed = sent('blockchain.scripthash.subscribe');
    connection.start();
    await until(() => connection.connected);
    await connection.request('server.ping');
    expect(sent('blockchain.scripthash.subscribe')).toBe(subscribed);
  });

  it('only keeps subscriptions while disconnected, and subscribes them on connect', async () => {
    await expect(connection.subscribe(['aa'])).resolves.toEqual(new Map());
    await expect(connection.request('server.ping')).rejects.toThrow('BitcoinRegtest Electrum not connected');
    mock.statuses.set('aa', 'stored');
    connection.start();
    await until(() => statuses.length === 1);
    expect(statuses).toEqual([['aa', 'stored']]);
  });

  it('reconnects after the server drops the connection, subscribes again, and reports the new status hashes', async () => {
    connection.start();
    await until(() => connection.connected);
    const many = Array.from({ length: 105 }, (_, index) => `hash${index}`);
    await connection.subscribe(many);
    mock.dropAll();
    // While the connection is down, a payment arrives.
    mock.statuses.set('hash7', 'after-payment');
    await until(() => !connection.connected);
    await until(() => statuses.length === many.length);
    expect(connection.connected).toBe(true);
    expect(statuses.find(([hash]) => hash === 'hash7')).toEqual(['hash7', 'after-payment']);
    expect(mock.connections).toBe(2);
    expect(
      metrics.get('wallet_sync_electrum_disconnects_total', { blockchain: 'BitcoinRegtest', connection: 'chain' }),
    ).toBe(1);
    expect(log.messages('warn')).toContain('Electrum connection lost');
  });

  it('retries with growing backoff while the server is down', async () => {
    const port = mock.port;
    await mock.close();
    connection.start();
    await until(() => log.messages('warn').filter((m) => m === 'Electrum connect failed').length >= 3);
    mock = new ElectrumMock();
    await mock.listen(port);
    await until(() => connection.connected);
  });

  it('closes and retries when the handshake fails', async () => {
    mock.handlers['server.version'] = () => {
      throw new Error('unsupported protocol version');
    };
    connection.start();
    await until(() => mock.connections >= 2);
    expect(connection.connected).toBe(false);
    delete mock.handlers['server.version'];
    mock.handlers['server.version'] = () => ['mock', '1.4'];
    await until(() => connection.connected);
  });

  it('never uses a server of another chain, also after a reconnect', async () => {
    const wrong = build(FAST, socketConnector, 'ff'.repeat(32));
    try {
      wrong.start();
      await until(() => mock.connections >= 2);
      expect(wrong.connected).toBe(false);
      expect(mock.calls.map((call) => call.method)).not.toContain('blockchain.headers.subscribe');
      // The logger is shared by the tests of this file; one of its entries is the refused chain.
      expect(
        log.entries.some(
          (entry) =>
            entry.message === 'Electrum connect failed' &&
            String(entry.fields.error).includes('Electrum serves another chain than BitcoinRegtest'),
        ),
      ).toBe(true);
      await expect(wrong.request('server.ping')).rejects.toThrow('not connected');
    } finally {
      await wrong.stop();
    }
  });

  describe('a chain with a checkpoint (Mutinynet)', () => {
    const mutinynet = { genesisHash: GENESIS_HASHES.BitcoinMutinynet, checkpoint: CHECKPOINTS.BitcoinMutinynet };
    const serveHeaders = (answers: Record<number, () => unknown>) => {
      mock.handlers['blockchain.block.header'] = ([height]) => {
        const answer = answers[height as number];
        if (!answer) {
          throw new Error(`height ${height} out of range`);
        }
        return answer();
      };
    };
    const refusals = () =>
      log.entries
        .filter((entry) => entry.message === 'Electrum connect failed')
        .map((entry) => String(entry.fields.error));

    it('pins the headers of the primary source: the signet genesis block and block 2000000 of Mutinynet', () => {
      expect(parseHeader(SIGNET_GENESIS_HEX).hash).toBe(GENESIS_HASHES.BitcoinMutinynet);
      expect(parseHeader(MUTINYNET_2000000_HEX).hash).toBe(CHECKPOINTS.BitcoinMutinynet.hash);
      expect(CHECKPOINTS.BitcoinMutinynet.height).toBe(2_000_000);
    });

    it('uses a server whose block at the checkpoint has the checkpoint hash', async () => {
      serveHeaders({ 0: () => SIGNET_GENESIS_HEX, 2_000_000: () => MUTINYNET_2000000_HEX });
      const own = build(FAST, socketConnector, mutinynet);
      try {
        own.start();
        await until(() => own.connected);
        expect(mock.calls.slice(0, 4)).toEqual([
          { method: 'server.version', params: ['wallet-sync', '1.4'] },
          { method: 'blockchain.block.header', params: [0] },
          { method: 'blockchain.block.header', params: [2_000_000] },
          { method: 'blockchain.headers.subscribe', params: [] },
        ]);
      } finally {
        await own.stop();
      }
    });

    it('never uses a signet with another block at the checkpoint, also after a reconnect', async () => {
      // The same genesis block (every signet has it), another chain after it.
      serveHeaders({ 0: () => SIGNET_GENESIS_HEX, 2_000_000: () => '22'.repeat(80) });
      const before = refusals().length;
      const other = build(FAST, socketConnector, mutinynet);
      try {
        other.start();
        const otherHash = parseHeader('22'.repeat(80)).hash;
        const anotherChain = `Electrum serves another chain than BitcoinRegtest (block 2000000 ${otherHash})`;
        const refused = () =>
          refusals()
            .slice(before)
            .some((refusal) => refusal.includes(anotherChain));
        await until(() => mock.connections >= 2 && refused());
        expect(other.connected).toBe(false);
        expect(mock.calls.map((call) => call.method)).not.toContain('blockchain.headers.subscribe');
        await expect(other.request('server.ping')).rejects.toThrow('not connected');
      } finally {
        await other.stop();
      }
    });

    it('never uses a signet that has no block at the checkpoint (the default signet is shorter)', async () => {
      serveHeaders({ 0: () => SIGNET_GENESIS_HEX });
      const before = refusals().length;
      const short = build(FAST, socketConnector, mutinynet);
      try {
        short.start();
        const outOfRange = 'Electrum cannot show block 2000000 of BitcoinRegtest: height 2000000 out of range';
        const refused = () =>
          refusals()
            .slice(before)
            .some((refusal) => refusal.includes(outOfRange));
        await until(() => mock.connections >= 2 && refused());
        expect(short.connected).toBe(false);
        expect(mock.calls.map((call) => call.method)).not.toContain('blockchain.headers.subscribe');
      } finally {
        await short.stop();
      }
    });

    it('never uses a server that does not answer the checkpoint in time, and connects once it does', async () => {
      // The server never answers the first request for the checkpoint, and every later one at once.
      let requests = 0;
      serveHeaders({
        0: () => SIGNET_GENESIS_HEX,
        2_000_000: () => (requests++ === 0 ? new Promise(() => undefined) : MUTINYNET_2000000_HEX),
      });
      const before = refusals().length;
      const slow = build(FAST, socketConnector, mutinynet);
      try {
        slow.start();
        await until(() => requests === 1);
        expect(slow.connected).toBe(false);
        letTimePass(FAST.requestTimeoutMs);
        await until(() => slow.connected);
        // The log is shared: a connection of an earlier test may still log a refusal now; only this one counts.
        const timedOut =
          'Electrum cannot show block 2000000 of BitcoinRegtest: Electrum blockchain.block.header timed out';
        const refused = refusals()
          .slice(before)
          .filter((refusal) => refusal.includes(timedOut));
        expect(refused).toHaveLength(1);
      } finally {
        await slow.stop();
      }
    });

    it('never uses a server of another genesis block, without asking for the checkpoint', async () => {
      // A testnet or mainnet server: refused at its genesis block.
      const before = refusals().length;
      const wrong = build(FAST, socketConnector, mutinynet);
      try {
        wrong.start();
        const genesis = `(genesis ${MOCK_GENESIS_HASH})`;
        const refused = () =>
          refusals()
            .slice(before)
            .some((refusal) => refusal.includes(genesis));
        await until(() => refused());
        expect(wrong.connected).toBe(false);
        expect(mock.calls).not.toContainEqual({ method: 'blockchain.block.header', params: [2_000_000] });
      } finally {
        await wrong.stop();
      }
    });
  });

  it('counts a scripthash as subscribed only when the server confirmed it, and reports the refused one', async () => {
    connection.start();
    await until(() => connection.connected);
    poison();
    await expect(connection.subscribe(['dd', 'bad'])).resolves.toEqual(new Map([['dd', null]]));
    expect(connection.isSubscribed('dd')).toBe(true);
    expect(connection.isSubscribed('bad')).toBe(false);
    expect(connection.subscribed).toBe(1);
    expect(failures).toEqual([['bad', 'history too large']]);
    expect(log.messages('warn')).toContain('Electrum subscription failed');
    // The connection stays, and the refused scripthash is not wanted after a reconnect.
    mock.dropAll();
    await until(() => mock.connections === 2 && connection.connected && connection.isSubscribed('dd'));
    expect(mock.calls.filter((call) => call.params[0] === 'bad')).toHaveLength(1);
  });

  it('keeps the connection when a resubscription is refused, and serves the other requests', async () => {
    connection.start();
    await until(() => connection.connected);
    await connection.subscribe(['aa', 'bad', 'bb']);
    poison();
    failures.length = 0;
    mock.dropAll();
    // One group: the refusal of 'bad' costs the other two nothing.
    await until(() => mock.connections === 2 && connection.connected && !connection.resubscribing);
    expect(failures).toEqual([['bad', 'history too large']]);
    expect(connection.isSubscribed('aa') && connection.isSubscribed('bb')).toBe(true);
    // No further reconnect: the connection is used for everything else.
    await new Promise((resolve) => setTimeout(resolve, 5 * FAST.maxBackoffMs));
    expect(mock.connections).toBe(2);
    await expect(connection.request('server.ping')).resolves.toBeNull();
  });

  it('sends each of a group that timed out alone, first, and leaves out only the one that times out alone', async () => {
    connection = build(QUIET);
    connection.start();
    await until(() => connection.connected);
    await connection.subscribe(['aa', 'slow', 'bb']);
    poison();
    failures.length = 0;
    mock.dropAll();
    await until(() => asked('blockchain.scripthash.subscribe', 'slow') === 2);
    letTimePass(FAST.requestTimeoutMs);
    // The timeout of the group closed the second connection and blamed nobody; the third sends each alone.
    await until(() => asked('blockchain.scripthash.subscribe', 'slow') === 3);
    expect(failures).toEqual([]);
    expect(connection.watched()).toEqual(['aa', 'slow', 'bb']);
    expect(connection.isSubscribed('aa')).toBe(true);
    letTimePass(FAST.requestTimeoutMs);
    await until(() => failures.length === 1);
    expect(failures).toEqual([['slow', 'Electrum blockchain.scripthash.subscribe timed out']]);
    // Its own timeout closed the third connection; the fourth subscribes the others and stays.
    await until(() => mock.connections === 4 && connection.connected && connection.isSubscribed('bb'));
    expect(connection.isSubscribed('aa')).toBe(true);
    expect(connection.isSubscribed('slow')).toBe(false);
    expect(mock.batches).toEqual([3, 3]);
    letTimePass(3 * FAST.requestTimeoutMs);
    await new Promise((resolve) => setTimeout(resolve, 5 * FAST.maxBackoffMs));
    expect(mock.connections).toBe(4);
    expect(connection.connected).toBe(true);
    await expect(connection.request('blockchain.headers.subscribe')).resolves.toEqual(mock.tip);
  });

  it('fails a subscription call whose connection was lost, and keeps those scripthashes for the next connect', async () => {
    connection = build(QUIET);
    connection.start();
    await until(() => connection.connected);
    poison();
    const lost = expect(connection.subscribe(['slow', 'aa'])).rejects.toThrow(
      '2 of 2 scripthash subscriptions lost with the connection',
    );
    await until(() => asked('blockchain.scripthash.subscribe', 'slow') === 1);
    letTimePass(FAST.requestTimeoutMs);
    await lost;
    expect(failures).toEqual([]);
    expect(connection.watched()).toEqual(['slow', 'aa']);
    // The next connect sends both alone; the one behind the slow one is lost once more and subscribed by the one after.
    await until(() => asked('blockchain.scripthash.subscribe', 'slow') === 2);
    letTimePass(FAST.requestTimeoutMs);
    await until(() => connection.connected && connection.isSubscribed('aa'));
    expect(failures).toEqual([['slow', 'Electrum blockchain.scripthash.subscribe timed out']]);
    expect(connection.isSubscribed('slow')).toBe(false);
  });

  it('finds the slow scripthash of each of two groups, one after the other, and subscribes all others', async () => {
    connection = build(QUIET);
    connection.start();
    await until(() => connection.connected);
    const good = Array.from({ length: 2 * SUBSCRIPTIONS_AT_ONCE - 2 }, (_, index) => `hash${index}`);
    const half = SUBSCRIPTIONS_AT_ONCE - 1;
    await connection.subscribe([...good.slice(0, half), 'slow1', 'slow2', ...good.slice(half)]);
    // Both groups hold one that is never answered.
    let unanswered = false;
    const original = mock.handlers['blockchain.scripthash.subscribe'];
    mock.handlers['blockchain.scripthash.subscribe'] = (params, socket) => {
      if (String(params[0]).startsWith('slow')) {
        unanswered = true;
        return new Promise(() => undefined);
      }
      return original(params, socket);
    };
    mock.dropAll();
    // Only the request the server never answers is open when the time passes.
    await until(() => {
      if (unanswered) {
        unanswered = false;
        letTimePass(FAST.requestTimeoutMs);
      }
      return failures.length === 2;
    });
    expect(failures.map(([hash]) => hash)).toEqual(['slow1', 'slow2']);
    // After the first connection: each group times out once, and each slow one once alone.
    await until(() => mock.connections === 6 && connection.connected && !connection.resubscribing);
    await connection.subscribe(good.filter((hash) => !connection.isSubscribed(hash)));
    expect(good.every((hash) => connection.isSubscribed(hash))).toBe(true);
    expect(connection.watched()).toHaveLength(good.length);
    expect(mock.connections).toBe(6);
  });

  it('times each request from its turn, so requests sent at once that together take longer than the timeout lose none', async () => {
    connection = build(QUIET);
    connection.start();
    await until(() => connection.connected);
    const groups = 4;
    const hashes = Array.from({ length: groups * SUBSCRIPTIONS_AT_ONCE }, (_, index) => `h${index}`);
    await connection.subscribe(hashes);
    // The server answers in order, each read and each group of subscriptions in a third of the timeout.
    const served: (() => void)[] = [];
    const delayed =
      (answer: MockHandler): MockHandler =>
      (params, socket) =>
        new Promise((resolve) => served.push(() => resolve(answer(params, socket))));
    const answerNext = async (count = 1) => {
      await until(() => served.length >= count);
      letTimePass(FAST.requestTimeoutMs / 3);
      served.splice(0, count).forEach((answer) => answer());
    };
    mock.handlers['blockchain.scripthash.get_history'] = delayed(() => []);
    mock.handlers['blockchain.scripthash.subscribe'] = delayed(mock.handlers['blockchain.scripthash.subscribe']);
    // Five reads sent at once take the server five thirds of the timeout; none times out.
    const reads = ['x1', 'x2', 'x3', 'x4', 'x5'].map((hash) =>
      connection.request('blockchain.scripthash.get_history', [hash]),
    );
    const all = expect(Promise.all(reads)).resolves.toHaveLength(5);
    for (const read of reads) {
      await answerNext();
      // The next read has its turn once this one is answered.
      await Promise.race([read, all]);
    }
    await all;
    // The resubscription in four groups, one at a time, takes four thirds of the timeout; none times out.
    mock.dropAll();
    for (let left = groups; left > 0; left--) {
      await answerNext(SUBSCRIPTIONS_AT_ONCE);
    }
    await until(() => hashes.every((hash) => connection.isSubscribed(hash)));
    expect(failures).toEqual([]);
    expect(mock.connections).toBe(2);
  });

  it('stops watching a scripthash on request', async () => {
    connection.start();
    await until(() => connection.connected);
    await connection.subscribe(['aa', 'bb']);
    connection.unwatch('aa');
    expect(connection.isSubscribed('aa')).toBe(false);
    expect(
      metrics.get('wallet_sync_electrum_subscriptions', { blockchain: 'BitcoinRegtest', connection: 'chain' }),
    ).toBe(1);
    mock.dropAll();
    await until(() => mock.connections === 2 && connection.connected && connection.isSubscribed('bb'));
    expect(mock.calls.filter((call) => call.params[0] === 'aa')).toHaveLength(1);
  });

  it('stops during the handshake without keeping the connection', async () => {
    mock.silent.add('blockchain.headers.subscribe');
    connection.start();
    await until(() => mock.calls.some((call) => call.method === 'blockchain.headers.subscribe'));
    await connection.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connection.connected).toBe(false);
  });

  it('stops while the handshake answers', async () => {
    const slow = build(FAST, async (endpoint, timeout) => {
      const socket = await socketConnector(endpoint, timeout);
      return socket;
    });
    mock.handlers['blockchain.headers.subscribe'] = () => {
      void slow.stop();
      return mock.tip;
    };
    slow.start();
    await until(() => mock.calls.some((call) => call.method === 'blockchain.headers.subscribe'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(slow.connected).toBe(false);
    await until(() => mock.openConnections === 0);
  });

  it('starts once', async () => {
    connection.start();
    connection.start();
    await until(() => connection.connected);
    expect(mock.connections).toBe(1);
  });

  it('has defaults for production', () => {
    expect(DEFAULT_ELECTRUM_OPTIONS).toEqual({
      requestTimeoutMs: 30_000,
      pingIntervalMs: 60_000,
      minBackoffMs: 1_000,
      maxBackoffMs: 60_000,
    });
    const defaults = new ElectrumConnection(
      'Bitcoin',
      { host: '127.0.0.1', port: 1 },
      MOCK_GENESIS_HASH,
      { onStatus: () => undefined, onHeader: () => undefined, onSubscribeFailed: () => undefined },
      log,
      metrics,
    );
    expect(defaults.connected).toBe(false);
    defaults.unwatch('aa');
    expect(metrics.get('wallet_sync_electrum_subscriptions', { blockchain: 'Bitcoin', connection: 'chain' })).toBe(0);
  });
});
