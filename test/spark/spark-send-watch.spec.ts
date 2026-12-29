import { SparkSendWatch, SparkSendWatcher } from '../../src/spark/spark-send-watch';

// The one poll of all waiting `GET send/:id` of the process (src/spark/spark-send-watch.ts), on a clock of the test.
const INTERVAL = 250;
const V1 = { status: 'prepared', version: '1' };

function setup() {
  const clock = { now: 0 };
  const sleeps: number[] = [];
  /** Pauses a test ends itself (`gated`); otherwise a pause ends at once and moves the clock. */
  const gate = { on: false, pending: [] as Array<() => void> };
  const versions = new Map<string, { status: string; version: string }>([
    ['send-1', V1],
    ['send-2', V1],
  ]);
  const live = new Set(['session-1', 'session-2']);
  const store = { sendVersions: jest.fn(async () => new Map(versions)) };
  const liveSessions = jest.fn(async (): Promise<ReadonlySet<string>> => new Set(live));
  const watch = new SparkSendWatch(
    store,
    liveSessions,
    () => clock.now,
    (ms) => {
      sleeps.push(ms);
      if (gate.on) {
        return new Promise<void>((resolve) =>
          gate.pending.push(() => {
            clock.now += ms;
            resolve();
          }),
        );
      }
      clock.now += ms;
      return Promise.resolve();
    },
    INTERVAL,
  );
  const watcher = (overrides: Partial<SparkSendWatcher> = {}): SparkSendWatcher => ({
    accountId: 'account-1',
    id: 'send-1',
    sessionId: 'session-1',
    knownStatus: 'prepared',
    version: '1',
    deadline: 20_000,
    signal: { aborted: false },
    ...overrides,
  });
  const settle = async (done: () => boolean) => {
    while (!done()) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { clock, sleeps, gate, versions, live, store, liveSessions, watch, watcher, settle };
}

describe('SparkSendWatch', () => {
  it('ends a wait at its deadline, the scheduled time, and shortens the last pause to it', async () => {
    const { watch, watcher, sleeps, store } = setup();
    await expect(watch.until(watcher({ deadline: 600 }))).resolves.toBe(600);
    expect(sleeps).toEqual([INTERVAL, INTERVAL, 100]);
    // A poll after each pause but the last.
    expect(store.sendVersions).toHaveBeenCalledTimes(2);
  });

  it.each<[string, (state: ReturnType<typeof setup>) => void]>([
    ['the status changes', ({ versions }) => versions.set('send-1', { status: 'signed', version: '2' })],
    [
      'the row changes under the same status',
      ({ versions }) => versions.set('send-1', { status: 'prepared', version: '2' }),
    ],
    ['the send is gone', ({ versions }) => versions.delete('send-1')],
    ['the session is no longer live', ({ live }) => live.delete('session-1')],
  ])('ends a wait at the answer of the poll that sees that %s', async (_label, change) => {
    const state = setup();
    change(state);
    await expect(state.watch.until(state.watcher())).resolves.toBe(INTERVAL);
    expect(state.store.sendVersions).toHaveBeenCalledTimes(1);
  });

  it('ends the wait of a client that has gone after the pause that runs, without a poll', async () => {
    const { watch, watcher, store } = setup();
    const signal = { aborted: true };
    await expect(watch.until(watcher({ signal }))).resolves.toBe(INTERVAL);
    expect(store.sendVersions).not.toHaveBeenCalled();
  });

  it('polls all waits in one read of the versions and one check of the sessions', async () => {
    const { watch, watcher, store, liveSessions, versions } = setup();
    const first = watcher();
    const second = watcher({ accountId: 'account-2', id: 'send-2', sessionId: 'session-2', deadline: 2 * INTERVAL });
    const ends = [watch.until(first), watch.until(second)];
    versions.set('send-1', { status: 'signed', version: '2' });
    await expect(Promise.all(ends)).resolves.toEqual([INTERVAL, 2 * INTERVAL]);
    expect(store.sendVersions).toHaveBeenCalledTimes(1);
    expect(store.sendVersions.mock.calls[0]).toEqual([
      [expect.objectContaining(first), expect.objectContaining(second)],
    ]);
    expect(liveSessions.mock.calls[0]).toEqual([[expect.objectContaining(first), expect.objectContaining(second)]]);
  });

  it('ends every wait of a poll that fails, so each request meets the error in its own read', async () => {
    const { watch, watcher, store } = setup();
    store.sendVersions.mockRejectedValueOnce(new Error('connection lost'));
    const ends = [watch.until(watcher()), watch.until(watcher({ id: 'send-2' }))];
    await expect(Promise.all(ends)).resolves.toEqual([INTERVAL, INTERVAL]);
  });

  it('ends the running pause early for a wait whose deadline comes before it', async () => {
    const { watch, watcher, sleeps, gate, settle } = setup();
    gate.on = true;
    const signal = { aborted: false };
    const long = watch.until(watcher({ signal }));
    await settle(() => sleeps.length === 1);
    // A wait that ends in 100 ms while a pause of 250 ms runs: the watch takes a new pause of 100 ms at once.
    const short = watch.until(watcher({ id: 'send-2', deadline: 100 }));
    await settle(() => sleeps.length === 2);
    expect(sleeps).toEqual([INTERVAL, 100]);
    gate.pending[1]();
    await expect(short).resolves.toBe(100);
    // The other wait goes on until its client has gone.
    signal.aborted = true;
    gate.on = false;
    gate.pending.splice(0).forEach((end) => end());
    await expect(long).resolves.toEqual(expect.any(Number));
  });

  it('keeps the running pause for a wait that ends after it, and takes a wait that comes during a poll into the next', async () => {
    const { watch, watcher, sleeps, gate, store, settle } = setup();
    gate.on = true;
    const first = watch.until(watcher({ deadline: 2 * INTERVAL }));
    await settle(() => sleeps.length === 1);
    const later = watch.until(watcher({ id: 'send-2', deadline: 10 * INTERVAL }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(sleeps).toHaveLength(1);
    // A wait that comes while the poll runs joins the next pause.
    let poll!: () => void;
    store.sendVersions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          poll = () => resolve(new Map([['send-1', V1]]));
        }),
    );
    gate.pending[0]();
    await settle(() => poll !== undefined);
    const during = watch.until(watcher({ id: 'send-1', deadline: 3 * INTERVAL }));
    poll();
    await settle(() => sleeps.length === 2);
    gate.on = false;
    gate.pending[1]();
    // At 2 intervals the first wait ends; `later` and `during` were polled: send-2 is missing from that poll's answer.
    await expect(first).resolves.toBe(2 * INTERVAL);
    await expect(later).resolves.toBe(INTERVAL);
    await expect(during).resolves.toBe(3 * INTERVAL);
  });

  it('stops when no wait is left and starts again with the next one', async () => {
    const { watch, watcher, sleeps } = setup();
    await watch.until(watcher({ deadline: INTERVAL }));
    expect(sleeps).toEqual([INTERVAL]);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(watch.until(watcher({ deadline: 2 * INTERVAL }))).resolves.toBe(2 * INTERVAL);
    expect(sleeps).toEqual([INTERVAL, INTERVAL]);
  });
});
