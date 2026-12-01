import { socketConnector } from '../../../src/sync/bitcoin/electrum-client';
import {
  DEFAULT_ELECTRUM_OPTIONS,
  ElectrumConnection,
  RESUBSCRIBE_BATCH,
} from '../../../src/sync/bitcoin/electrum-connection';
import { SyncMetrics } from '../../../src/sync/metrics';
import { ElectrumMock } from '../support/electrum-mock';
import { MemoryLogger } from '../support/fakes';

const FAST = { requestTimeoutMs: 300, pingIntervalMs: 30, minBackoffMs: 10, maxBackoffMs: 40 };

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('ElectrumConnection (Electrum mock)', () => {
  let mock: ElectrumMock;
  let connection: ElectrumConnection;
  const statuses: [string, string | null][] = [];
  const headers: number[] = [];
  const metrics = new SyncMetrics();
  const log = new MemoryLogger();

  const build = (options = FAST, connector = socketConnector) =>
    new ElectrumConnection(
      'BitcoinRegtest',
      { host: '127.0.0.1', port: mock.port },
      { onStatus: (hash, status) => statuses.push([hash, status]), onHeader: (height) => headers.push(height) },
      log,
      metrics,
      options,
      connector,
    );

  beforeEach(async () => {
    statuses.length = 0;
    headers.length = 0;
    mock = new ElectrumMock();
    await mock.listen();
    connection = build();
  });

  afterEach(async () => {
    await connection.stop();
    await mock.close();
  });

  it('says hello with server.version, subscribes to headers, and keeps the tip', async () => {
    expect(connection.connected).toBe(false);
    connection.start();
    await until(() => connection.connected);
    expect(mock.calls.slice(0, 2)).toEqual([
      { method: 'server.version', params: ['wallet-sync', '1.4'] },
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
    const many = Array.from({ length: RESUBSCRIBE_BATCH + 5 }, (_, index) => `hash${index}`);
    await connection.subscribe(many);
    mock.dropAll();
    // While the connection is down, a payment arrives.
    mock.statuses.set('hash7', 'after-payment');
    await until(() => !connection.connected);
    await until(() => statuses.length === many.length);
    expect(connection.connected).toBe(true);
    expect(statuses.find(([hash]) => hash === 'hash7')).toEqual(['hash7', 'after-payment']);
    expect(mock.connections).toBe(2);
    expect(metrics.get('wallet_sync_electrum_disconnects_total', { blockchain: 'BitcoinRegtest' })).toBe(1);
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

  it('does not reconnect when a resubscription fails on an open connection', async () => {
    connection.start();
    await until(() => connection.connected);
    await connection.subscribe(['aa']);
    mock.handlers['blockchain.scripthash.subscribe'] = () => {
      throw new Error('busy');
    };
    mock.dropAll();
    await until(() => mock.connections === 2 && connection.connected);
    await until(() => log.messages('warn').includes('Electrum connect failed'));
    expect(connection.connected).toBe(true);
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
      { onStatus: () => undefined, onHeader: () => undefined },
      log,
      metrics,
    );
    expect(defaults.connected).toBe(false);
  });
});
