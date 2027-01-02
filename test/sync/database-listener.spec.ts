import { Client } from 'pg';
import { DEFAULT_LISTEN_OPTIONS, DatabaseListener, pgListenClient } from '../../src/sync/database-listener';
import { SyncMetrics } from '../../src/sync/metrics';
import { pollUntil } from '../support/poll';
import { FakeListenClient, MemoryLogger } from './support/fakes';

/** Polls until the check holds; no deadline of its own, and it ends with the test (test/support/poll.ts). */
const until = (check: () => boolean) => pollUntil(check, 2);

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
    // Without a payload the listener itself called, after its connect; a notification always has one.
    expect(lookups).toEqual([undefined, '']);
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

  it('hands every notification over at once, also while further channels do not listen yet or after a loss', async () => {
    const client = new FakeListenClient();
    const { instance } = listener([client]);
    const wakes: Array<string | undefined> = [];
    for (const channel of ['spark_session', 'spark_receive']) {
      instance.on(channel, (payload) => wakes.push(payload));
    }
    let answer: () => void = () => undefined;
    client.query = (sql) => {
      client.queries.push(sql);
      return sql.includes('spark_receive') ? new Promise<void>((resolve) => (answer = resolve)) : Promise.resolve();
    };
    const notify = (payload: string) => client.emit('notification', { channel: 'spark_session', payload });
    instance.start();
    await until(() => client.queries.length === 2);
    notify('during the connect');
    expect([instance.listening, wakes]).toEqual([false, ['during the connect']]);
    answer();
    await until(() => instance.listening);
    expect(wakes).toEqual(['during the connect', undefined, undefined]);
    client.emit('error', new Error('connection reset'));
    notify('after the loss');
    expect(wakes.at(-1)).toBe('after the loss');
    await instance.stop();
  });

  it('tells after every connect, before the handlers run, at which time of the database all channels listened', async () => {
    const [first, broken, second] = [new FakeListenClient(), new FakeListenClient(), new FakeListenClient()];
    first.time = '1798675200000001';
    // A connection that does not tell the time is none: it is opened again.
    broken.query = async () => ({ rows: [] });
    second.time = '1798675200000002';
    const { instance, log } = listener([first, broken, second]);
    const calls: Array<string | undefined> = [];
    instance.on('btc_outgoing', (payload) => calls.push(payload));
    instance.on('lookup', () => undefined);
    instance.onListening = (time) => calls.push(time);
    instance.start();
    await until(() => instance.listening);
    expect(first.queries).toEqual([
      'LISTEN "btc_outgoing"',
      'LISTEN "lookup"',
      'SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS "time"',
    ]);
    first.emit('error', new Error('connection reset'));
    await until(() => instance.listening);
    expect(calls).toEqual(['1798675200000001', undefined, '1798675200000002', undefined]);
    expect(log.messages('warn')).toEqual(['database listener lost', 'database listener connect failed']);
    expect(log.entries.at(-2).fields).toEqual({ error: new Error('the database did not tell its time') });
    await instance.stop();
  });

  it('catches up with what was committed: what arrives with the notification to itself is delivered by then', async () => {
    const client = new FakeListenClient();
    const { instance, log } = listener([client, new FakeListenClient()]);
    const wakes: Array<string | undefined> = [];
    instance.on('btc_outgoing', (payload) => wakes.push(payload));
    // Nothing to ask while no connection listens.
    await instance.caughtUp();
    instance.start();
    await until(() => instance.listening);
    const query = client.query.bind(client);
    client.query = async (sql) => {
      client.emit('notification', { channel: 'btc_outgoing', payload: 'on its way' });
      client.emit('notification', { channel: 'wallet_sync_caught_up', payload: '' });
      return query(sql);
    };
    await instance.caughtUp();
    expect(client.queries.slice(1)).toEqual(['LISTEN "wallet_sync_caught_up"; NOTIFY "wallet_sync_caught_up"']);
    expect(wakes).toEqual([undefined, 'on its way']);
    // A connection that fails is lost, and opened again.
    client.query = () => Promise.reject(new Error('connection reset'));
    await instance.caughtUp();
    expect([instance.listening, log.messages('warn')]).toEqual([false, ['database listener lost']]);
    await until(() => instance.listening);
    await instance.stop();
  });

  it('waits for a connect under way before it has caught up, whose handlers ran then', async () => {
    const client = new FakeListenClient();
    let open: () => void = () => undefined;
    client.connect = () => new Promise<void>((resolve) => (open = resolve));
    const { instance } = listener([client]);
    const wakes: Array<string | undefined> = [];
    instance.on('btc_outgoing', (payload) => wakes.push(payload));
    instance.start();
    let caughtUp = false;
    const waiting = instance.caughtUp().then(() => (caughtUp = true));
    await new Promise(setImmediate);
    expect([caughtUp, wakes]).toEqual([false, []]);
    open();
    await waiting;
    expect(wakes).toEqual([undefined]);
    await instance.stop();
  });

  it('keeps no process alive with the time it gives an answer', async () => {
    const client = new FakeListenClient();
    const { instance } = listener([client]);
    instance.on('btc_outgoing', () => undefined);
    const spy = jest.spyOn(global, 'setTimeout');
    try {
      instance.start();
      const deadline = spy.mock.calls.findIndex(([, ms]) => ms === DEFAULT_LISTEN_OPTIONS.pingTimeoutMs);
      expect((spy.mock.results[deadline].value as NodeJS.Timeout).hasRef()).toBe(false);
      await until(() => instance.listening);
    } finally {
      spy.mockRestore();
      await instance.stop();
    }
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
    // The 2 ms pauses are the test's own polling; the longest ones are the time a connect may take.
    const own = [2, DEFAULT_LISTEN_OPTIONS.pingTimeoutMs];
    expect(delays.filter((ms) => !own.includes(ms)).slice(0, 4)).toEqual([5, 10, 12, 12]);
  });

  describe('on a half-open connection, where no answer and no error comes', () => {
    const { pingMs, pingTimeoutMs } = DEFAULT_LISTEN_OPTIONS;
    const never = () => new Promise<void>(() => undefined);
    const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('notices that a ping stays without an answer, logs the loss, connects again and catches up', async () => {
      const [first, second] = [new FakeListenClient(), new FakeListenClient()];
      const { instance, log, metrics, created } = listener([first, second]);
      const wakes: Array<string | undefined> = [];
      instance.on('btc_outgoing', (payload) => wakes.push(payload));
      instance.start();
      await pass(pingMs);
      expect(first.queries).toEqual(['LISTEN "btc_outgoing"', 'SELECT 1']);
      // Answered: nothing is lost, also once the time of the ping is over.
      await pass(pingTimeoutMs);
      expect(instance.listening).toBe(true);
      first.query = never;
      await pass(pingMs - 1);
      expect(instance.listening).toBe(true);
      await pass(1);
      expect(instance.listening).toBe(false);
      expect(metrics.get('wallet_sync_database_listening')).toBe(0);
      expect(first.ended).toBe(true);
      expect(log.messages('warn')).toEqual(['database listener lost']);
      await pass(5);
      expect([instance.listening, created.length]).toEqual([true, 2]);
      expect(wakes).toEqual([undefined, undefined]);
      // Only the connection of now is asked.
      await pass(pingMs);
      expect(second.queries).toEqual(['LISTEN "btc_outgoing"', 'SELECT 1']);
      await instance.stop();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('gives up a connect that stays without an answer, also when the connection never ends', async () => {
      const silent = new FakeListenClient();
      silent.connect = never;
      silent.end = never;
      const { instance, log, created } = listener([silent]);
      instance.on('btc_outgoing', () => undefined);
      instance.start();
      await pass(pingTimeoutMs - 1);
      expect(created).toHaveLength(1);
      await pass(1 + 5);
      expect([instance.listening, created.length]).toEqual([true, 2]);
      expect(log.messages('warn')).toEqual(['database listener connect failed']);
      await instance.stop();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('uses a pg client of its own by default', () => {
    const pings = { pingMs: 30_000, pingTimeoutMs: 10_000 };
    expect(DEFAULT_LISTEN_OPTIONS).toEqual({ minBackoffMs: 1_000, maxBackoffMs: 30_000, ...pings });
    expect(pgListenClient('postgres://sync@db/wallet')).toBeInstanceOf(Client);
    const instance = new DatabaseListener('postgres://sync@db/wallet', new MemoryLogger(), new SyncMetrics());
    expect(instance.listening).toBe(false);
  });
});
