import {
  LIVE_LISTEN_KEEPALIVE_MS,
  LiveEventsListener,
  poolConnectionSource,
} from '../../src/live-events/live-events.listener';
import { FakeConnectionSource, settle } from './live-events.fixtures';

const OPTIONS = { minBackoffMs: 100, maxBackoffMs: 400, pingMs: 1_000, pingTimeoutMs: 300 };

function listener(source: FakeConnectionSource) {
  const delivered: (string | undefined)[] = [];
  const resync = jest.fn();
  const log = { log: jest.fn(), warn: jest.fn() };
  const subject = new LiveEventsListener(source, (payload) => delivered.push(payload), resync, OPTIONS, log);
  return { subject, delivered, resync, log };
}

describe('the live events listener', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('listens on the channel and hands over the payloads of that channel only', async () => {
    const source = new FakeConnectionSource();
    const { subject, delivered, resync } = listener(source);
    subject.start();
    subject.start();
    await settle();
    expect(source.clients).toHaveLength(1);
    expect(source.last.queries).toEqual(['LISTEN "wallet_account_changed"']);
    expect(subject.listening).toBe(true);
    source.last.notify('a:chain');
    source.last.notify('b:chain', 'other_channel');
    source.last.notify(undefined);
    expect(delivered).toEqual(['a:chain', undefined]);
    // Also the first connect resyncs: a stream may have opened while the listener was still connecting.
    expect(resync).toHaveBeenCalledTimes(1);
    subject.stop();
    expect(subject.listening).toBe(false);
    expect(source.released).toHaveLength(1);
    expect(source.released[0]).toBeInstanceOf(Error);
  });

  it('opens a lost connection again with doubling backoff and resyncs after the reconnect', async () => {
    const source = new FakeConnectionSource();
    const { subject, delivered, resync, log } = listener(source);
    subject.start();
    await settle();
    const first = source.last;
    first.emit('error', new Error('terminated'));
    first.emit('end');
    expect(subject.listening).toBe(false);
    expect(source.released).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledWith('live events listener lost: terminated');
    first.notify('stale');
    expect(delivered).toEqual([]);

    source.failures = [new Error('refused'), new Error('refused')];
    await jest.advanceTimersByTimeAsync(100);
    expect(source.clients).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(199);
    expect(source.clients).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(source.clients).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(400);
    await settle();
    expect(source.clients).toHaveLength(2);
    expect(subject.listening).toBe(true);
    expect(resync).toHaveBeenCalledTimes(2);

    // The backoff starts again from its minimum after a connect.
    source.last.emit('end');
    await jest.advanceTimersByTimeAsync(100);
    await settle();
    expect(source.clients).toHaveLength(3);
    expect(resync).toHaveBeenCalledTimes(3);
    subject.stop();
  });

  it('resyncs after a first connect that succeeds only after a failed start', async () => {
    const source = new FakeConnectionSource();
    source.failures = [new Error('refused')];
    const { subject, resync } = listener(source);
    subject.start();
    await settle();
    // A stream opened now got its ready, but nobody listens yet: what happens until the connect is lost to it.
    expect(subject.listening).toBe(false);
    expect(resync).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(100);
    await settle();
    expect(subject.listening).toBe(true);
    expect(resync).toHaveBeenCalledTimes(1);
    subject.stop();
  });

  it('counts a failed resync as a lost connection, keeps doubling the backoff, and resyncs after the next connect', async () => {
    const source = new FakeConnectionSource();
    const log = { log: jest.fn(), warn: jest.fn() };
    const resync = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('read failed'))
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValue(undefined);
    const subject = new LiveEventsListener(source, () => undefined, resync, OPTIONS, log, {
      channel: 'other_channel',
      name: 'other',
    });
    subject.start();
    await settle(10);
    expect(subject.listening).toBe(false);
    expect(source.last.queries).toEqual(['LISTEN "other_channel"']);
    expect(source.released).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledWith('other listener lost: read failed');
    await jest.advanceTimersByTimeAsync(100);
    await settle(10);
    expect(resync).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(199);
    expect(resync).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    await settle(10);
    expect(resync).toHaveBeenCalledTimes(3);
    expect(subject.listening).toBe(true);
    subject.stop();
  });

  it('pings the listening connection and keeps it while it answers', async () => {
    const source = new FakeConnectionSource();
    const { subject, resync } = listener(source);
    subject.start();
    await settle();
    await jest.advanceTimersByTimeAsync(OPTIONS.pingMs * 2);
    await settle();
    expect(source.last.queries).toEqual(['LISTEN "wallet_account_changed"', 'SELECT 1', 'SELECT 1']);
    expect(source.clients).toHaveLength(1);
    expect(subject.listening).toBe(true);
    expect(resync).toHaveBeenCalledTimes(1);
    subject.stop();
    await jest.advanceTimersByTimeAsync(OPTIONS.pingMs * 3);
    expect(source.last.queries).toHaveLength(3);
  });

  it('counts a failed ping as a lost connection, reconnects and resyncs', async () => {
    const source = new FakeConnectionSource();
    const { subject, resync, log } = listener(source);
    subject.start();
    await settle();
    const first = source.last;
    first.failQuery = new Error('connection terminated');
    await jest.advanceTimersByTimeAsync(OPTIONS.pingMs);
    await settle();
    expect(subject.listening).toBe(false);
    expect(source.released).toEqual([first.failQuery]);
    expect(log.warn).toHaveBeenCalledWith('live events listener lost: connection terminated');
    await jest.advanceTimersByTimeAsync(OPTIONS.minBackoffMs);
    await settle();
    expect(source.clients).toHaveLength(2);
    expect(subject.listening).toBe(true);
    expect(resync).toHaveBeenCalledTimes(2);
    // The lost connection is pinged no more.
    await jest.advanceTimersByTimeAsync(OPTIONS.pingMs);
    expect(first.queries.filter((sql) => sql === 'SELECT 1')).toHaveLength(1);
    subject.stop();
  });

  it('counts a ping without an answer as a lost connection (half-open), once, and reconnects', async () => {
    const source = new FakeConnectionSource();
    const { subject, resync, log } = listener(source);
    subject.start();
    await settle();
    const first = source.last;
    first.hang = true;
    await jest.advanceTimersByTimeAsync(OPTIONS.pingMs);
    expect(subject.listening).toBe(true);
    await jest.advanceTimersByTimeAsync(OPTIONS.pingTimeoutMs - 1);
    expect(subject.listening).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await settle();
    expect(subject.listening).toBe(false);
    expect(log.warn).toHaveBeenCalledWith('live events listener lost: ping timed out');
    expect(source.released).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(OPTIONS.minBackoffMs);
    await settle();
    expect(source.clients).toHaveLength(2);
    expect(subject.listening).toBe(true);
    expect(resync).toHaveBeenCalledTimes(2);
    subject.stop();
  });

  it('sends no second ping while one is unanswered', async () => {
    const source = new FakeConnectionSource();
    const slow = { ...OPTIONS, pingTimeoutMs: OPTIONS.pingMs * 3 };
    const subject = new LiveEventsListener(
      source,
      () => undefined,
      () => undefined,
      slow,
      {
        log: jest.fn(),
        warn: jest.fn(),
      },
    );
    subject.start();
    await settle();
    source.last.hang = true;
    await jest.advanceTimersByTimeAsync(OPTIONS.pingMs * 2);
    expect(source.last.queries.filter((sql) => sql === 'SELECT 1')).toHaveLength(1);
    expect(subject.listening).toBe(true);
    subject.stop();
  });

  it('gives a connection back whose LISTEN fails, and tries again', async () => {
    const source = new FakeConnectionSource();
    const failing = new Error('permission denied');
    const original = source.open.bind(source);
    let calls = 0;
    source.open = async () => {
      const connection = await original();
      calls += 1;
      if (calls === 1) {
        (connection.client as unknown as { failQuery: Error }).failQuery = failing;
      }
      return connection;
    };
    const { subject, log } = listener(source);
    subject.start();
    await settle();
    expect(subject.listening).toBe(false);
    expect(source.released).toEqual([failing]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('could not listen'));
    await jest.advanceTimersByTimeAsync(100);
    await settle();
    expect(subject.listening).toBe(true);
    subject.stop();
  });

  it('gives back a connection that arrives after stop, and schedules nothing after stop', async () => {
    const source = new FakeConnectionSource();
    let open!: () => void;
    source.gate = new Promise((resolve) => (open = resolve));
    const { subject } = listener(source);
    subject.start();
    subject.stop();
    open();
    await settle(10);
    expect(subject.listening).toBe(false);
    expect(source.released).toHaveLength(1);

    const failingSource = new FakeConnectionSource();
    failingSource.failures = [new Error('down')];
    const second = listener(failingSource);
    second.subject.start();
    second.subject.stop();
    await settle();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(failingSource.clients).toHaveLength(0);
  });

  it('takes its connection from the TypeORM pool and gives it back with the error', async () => {
    const client = {};
    const release = jest.fn();
    const source = poolConnectionSource({
      driver: { obtainMasterConnection: async () => [client, release] },
    } as never);
    const connection = await source.open();
    expect(connection.client).toBe(client);
    const error = new Error('done');
    connection.release(error);
    expect(release).toHaveBeenCalledWith(error);
  });

  it('switches TCP keepalive on for the socket of a pg client', async () => {
    const setKeepAlive = jest.fn();
    const client = { connection: { stream: { setKeepAlive } } };
    const source = poolConnectionSource({
      driver: { obtainMasterConnection: async () => [client, jest.fn()] },
    } as never);
    await source.open();
    expect(setKeepAlive).toHaveBeenCalledWith(true, LIVE_LISTEN_KEEPALIVE_MS);

    // A client without a socket of that shape is taken as it is.
    const bare = poolConnectionSource({
      driver: { obtainMasterConnection: async () => [{ connection: {} }, jest.fn()] },
    } as never);
    await expect(bare.open()).resolves.toBeDefined();
  });
});
