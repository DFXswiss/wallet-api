import { LiveEventsListener, poolConnectionSource } from '../../src/live-events/live-events.listener';
import { FakeConnectionSource, settle } from './live-events.fixtures';

const OPTIONS = { minBackoffMs: 100, maxBackoffMs: 400 };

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
    expect(resync).not.toHaveBeenCalled();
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
    expect(resync).toHaveBeenCalledTimes(1);

    // The backoff starts again from its minimum after a connect.
    source.last.emit('end');
    await jest.advanceTimersByTimeAsync(100);
    await settle();
    expect(source.clients).toHaveLength(3);
    expect(resync).toHaveBeenCalledTimes(2);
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
});
