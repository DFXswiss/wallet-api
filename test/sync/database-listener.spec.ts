import { Client } from 'pg';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, pgListenClient } from '../../src/sync/database-listener';
import { SyncMetrics } from '../../src/sync/metrics';
import { FakeListenClient, MemoryLogger } from './support/fakes';

/** Polls until the check holds; no deadline of its own (A38): a check that never holds ends the test by its timeout. */
const until = async (check: () => boolean) => {
  while (!check()) {
    await new Promise((resolve) => setTimeout(resolve, 2).unref());
  }
};

function listener(clients: FakeListenClient[]) {
  const log = new MemoryLogger();
  const metrics = new SyncMetrics();
  const created: FakeListenClient[] = [];
  const instance = new DatabaseListener(
    'postgres://sync@db/wallet',
    log,
    metrics,
    { minBackoffMs: 5, maxBackoffMs: 12 },
    (url) => {
      expect(url).toBe('postgres://sync@db/wallet');
      const client = clients.shift() ?? new FakeListenClient();
      created.push(client);
      return client;
    },
  );
  return { instance, log, metrics, created };
}

describe('DatabaseListener', () => {
  it('listens on every channel, hands payloads to the handlers, and runs each handler once after a connect', async () => {
    const client = new FakeListenClient();
    const { instance, metrics, log } = listener([client]);
    const outgoing: Array<string | undefined> = [];
    const lookups: Array<string | undefined> = [];
    instance.on('btc_outgoing', (payload) => outgoing.push(payload));
    instance.on('btc_outgoing', () => {
      throw new Error('handler broke');
    });
    instance.on('lookup', (payload) => lookups.push(payload));
    expect(instance.listening).toBe(false);
    instance.start();
    await until(() => instance.listening);
    expect(client.queries).toEqual(['LISTEN "btc_outgoing"', 'LISTEN "lookup"']);
    expect(outgoing).toEqual([undefined]);
    expect(lookups).toEqual([undefined]);
    expect(metrics.get('wallet_sync_database_listening')).toBe(1);
    expect(log.messages('warn')).toContain('notification handler failed');

    client.emit('notification', { channel: 'btc_outgoing', payload: 'Bitcoin' });
    client.emit('notification', { channel: 'lookup' });
    client.emit('notification', { channel: 'unknown', payload: 'x' });
    expect(outgoing).toEqual([undefined, 'Bitcoin']);
    expect(lookups).toEqual([undefined, undefined]);
    await instance.stop();
    expect(client.ended).toBe(true);
    expect(instance.listening).toBe(false);
  });

  it('refuses a channel name that is no identifier', () => {
    const { instance } = listener([]);
    for (const channel of ['', 'a b', 'A', '"x"', 'x'.repeat(64)]) {
      expect(() => instance.on(channel, () => undefined)).toThrow(`invalid notification channel ${channel}`);
    }
  });

  it('does nothing without a handler', async () => {
    const { instance, created } = listener([]);
    instance.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(created).toEqual([]);
    await instance.stop();
  });

  it('connects again with backoff after a failed connect, a failed LISTEN, an error, or the end', async () => {
    const refused = new FakeListenClient();
    refused.failConnect = new Error('refused');
    refused.failEnd = new Error('not connected');
    const broken = new FakeListenClient();
    broken.failQuery = new Error('no LISTEN');
    const first = new FakeListenClient();
    const second = new FakeListenClient();
    const third = new FakeListenClient();
    const { instance, log, metrics, created } = listener([refused, broken, first, second, third]);
    const wakes: Array<string | undefined> = [];
    instance.on('btc_outgoing', (payload) => wakes.push(payload));
    instance.start();
    await until(() => instance.listening && created.length === 3);
    expect(log.messages('warn').filter((message) => message === 'database listener connect failed')).toHaveLength(2);
    expect(refused.ended && broken.ended).toBe(true);

    first.emit('error', new Error('connection reset'));
    expect(instance.listening).toBe(false);
    expect(metrics.get('wallet_sync_database_listening')).toBe(0);
    // A late event of the client that is gone changes nothing.
    first.emit('end');
    await until(() => instance.listening && created.length === 4);
    second.emit('end');
    await until(() => instance.listening && created.length === 5);
    expect(log.messages('warn').filter((message) => message === 'database listener lost')).toHaveLength(2);
    expect(wakes).toEqual([undefined, undefined, undefined]);
    await instance.stop();
    await instance.stop();
  });

  it('closes a connection that came up after the stop, and does not reconnect after the stop', async () => {
    const slow = new FakeListenClient();
    let release: () => void = () => undefined;
    slow.connect = () => new Promise<void>((resolve) => (release = resolve));
    const { instance, created } = listener([slow]);
    instance.on('btc_outgoing', () => undefined);
    instance.start();
    await until(() => created.length === 1);
    await instance.stop();
    release();
    await until(() => slow.ended);
    expect(instance.listening).toBe(false);

    const failing = new FakeListenClient();
    let reject: (error: Error) => void = () => undefined;
    failing.connect = () => new Promise<void>((_resolve, fail) => (reject = fail));
    const other = listener([failing]);
    other.instance.on('btc_outgoing', () => undefined);
    other.instance.start();
    await until(() => other.created.length === 1);
    await other.instance.stop();
    reject(new Error('refused'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(other.created).toHaveLength(1);
  });

  it('caps the backoff', async () => {
    const clients = Array.from({ length: 4 }, () => {
      const client = new FakeListenClient();
      client.failConnect = new Error('refused');
      return client;
    });
    const { instance, created } = listener(clients);
    instance.on('btc_outgoing', () => undefined);
    const delays: number[] = [];
    const original = global.setTimeout;
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: () => void, ms: number) => {
      delays.push(ms);
      return original(callback, 1);
    }) as typeof setTimeout);
    try {
      instance.start();
      await until(() => created.length === 5);
    } finally {
      spy.mockRestore();
      await instance.stop();
    }
    // The 2 ms pauses are the test's own polling.
    expect(delays.filter((ms) => ms !== 2).slice(0, 4)).toEqual([5, 10, 12, 12]);
  });

  it('uses a pg client of its own by default', () => {
    expect(DEFAULT_LISTEN_OPTIONS).toEqual({ minBackoffMs: 1_000, maxBackoffMs: 30_000 });
    expect(pgListenClient('postgres://sync@db/wallet')).toBeInstanceOf(Client);
    const instance = new DatabaseListener('postgres://sync@db/wallet', new MemoryLogger(), new SyncMetrics());
    expect(instance.listening).toBe(false);
  });
});
