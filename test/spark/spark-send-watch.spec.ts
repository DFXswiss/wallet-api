import { SparkSendWatch, SparkSendWatcher } from '../../src/spark/spark-send-watch';
import { scheduledSleep } from '../support/scheduled-sleep';

// The one poll of all waiting `GET send/:id` of the process (src/spark/spark-send-watch.ts), on a clock of the test.
const INTERVAL = 250;
const V1 = { status: 'prepared', version: '1' };

function setup(late?: (ms: number) => number) {
  const clock = { now: 0 };
  const { sleep, sleeps, pending } = scheduledSleep(clock, late);
  const versions = new Map<string, { status: string; version: string }>([
    ['send-1', V1],
    ['send-2', V1],
  ]);
  const live = new Set(['session-1', 'session-2']);
  const calls: string[] = [];
  const store = {
    sendVersions: jest.fn(async (_sends: readonly unknown[]) => {
      calls.push('sendVersions');
      return new Map(versions);
    }),
  };
  const liveSessions = jest.fn(async (_sessions: readonly unknown[]): Promise<ReadonlySet<string>> => {
    calls.push('liveSessions');
    return new Set(live);
  });
  const watch = new SparkSendWatch(store, liveSessions, () => clock.now, sleep, INTERVAL);
  const watcher = (overrides: Partial<SparkSendWatcher> = {}): SparkSendWatcher => ({
    accountId: 'account-1',
    id: 'send-1',
    sessionId: 'session-1',
    knownStatus: 'prepared',
    version: '1',
    deadline: 20_000,
    signal: new AbortController().signal,
    ...overrides,
  });
  const settle = async (done: () => boolean) => {
    while (!done()) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { clock, sleeps, pending, versions, live, calls, store, liveSessions, watch, watcher, settle };
}

describe('SparkSendWatch', () => {
  it('ends a wait at its deadline, the scheduled time, by a timer of its own; the polls keep their beat', async () => {
    const { watch, watcher, sleeps, store, pending } = setup();
    await expect(watch.until(watcher({ deadline: 600 }))).resolves.toBe(600);
    // The timer of the deadline, then the pauses of the polls: none is shortened to the deadline.
    expect(sleeps).toEqual([600, INTERVAL, INTERVAL, INTERVAL]);
    expect(store.sendVersions).toHaveBeenCalledTimes(2);
    // The last wait stopped the pause to the beat at 750 ms.
    expect(pending()).toBe(0);
  });

  it('polls no more often than every interval while deadlines fall between the polls', async () => {
    const { watch, watcher, store, versions } = setup();
    // Five unchanged waits that end 50 ms apart, all within the first two intervals.
    [0, 1, 2, 3, 4].forEach((i) => versions.set(`send-${i}`, V1));
    const ends = [100, 150, 200, 300, 350].map((deadline, i) => watch.until(watcher({ id: `send-${i}`, deadline })));
    await expect(Promise.all(ends)).resolves.toEqual([100, 150, 200, 300, 350]);
    // One poll at 250 ms; the waits that ended at their deadlines took no poll of their own.
    expect(store.sendVersions).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (state: ReturnType<typeof setup>) => void]>([
    ['the status changes', ({ versions }) => versions.set('send-1', { status: 'signed', version: '2' })],
    [
      'the row changes under the same status',
      ({ versions }) => versions.set('send-1', { status: 'prepared', version: '2' }),
    ],
    ['the send is gone', ({ versions }) => versions.delete('send-1')],
    ['the session is no longer live', ({ live }) => live.delete('session-1')],
  ])('ends a wait at the time the poll that sees that %s was due', async (_label, change) => {
    const state = setup();
    change(state);
    await expect(state.watch.until(state.watcher())).resolves.toBe(INTERVAL);
    expect(state.store.sendVersions).toHaveBeenCalledTimes(1);
  });

  it('leaves the delay of a late timer and the time of the poll out of the end of a change', async () => {
    // Every timer fires 40 ms late, and the poll takes 7 ms.
    const state = setup(() => 40);
    state.store.sendVersions.mockImplementation(async () => {
      state.clock.now += 7;
      return new Map([['send-1', { status: 'signed', version: '2' }]]);
    });
    await expect(state.watch.until(state.watcher())).resolves.toBe(INTERVAL);
    expect(state.clock.now).toBe(INTERVAL + 40 + 7);
  });

  it('ends a wait at its deadline while a poll is still running, and never later for the answer of that poll', async () => {
    const { watch, watcher, store, settle, clock } = setup();
    let answer!: () => void;
    store.sendVersions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(new Map([['send-1', { status: 'signed', version: '2' }]]));
        }),
    );
    const wait = watch.until(watcher({ deadline: 300 }));
    await settle(() => answer !== undefined);
    // The poll that began at 250 ms has not answered at the deadline: the timer of the deadline ends the wait.
    await expect(wait).resolves.toBe(300);
    expect(clock.now).toBe(300);
    // Its late answer of a change ends nothing again.
    answer();
    await settle(() => true);
  });

  it('caps the end of a change at the deadline when the timer of the deadline fires after the poll', async () => {
    // The timer of the deadline fires 300 ms late, the pauses of the polls on time.
    const { watch, watcher, versions, store } = setup((ms) => (ms === INTERVAL ? 0 : 300));
    store.sendVersions.mockImplementationOnce(async () => new Map(versions));
    store.sendVersions.mockImplementation(async () => new Map([['send-1', { status: 'signed', version: '2' }]]));
    // The second poll, due at 500 ms, sees the change after the deadline at 400 ms.
    await expect(watch.until(watcher({ deadline: 400 }))).resolves.toBe(400);
    expect(store.sendVersions).toHaveBeenCalledTimes(2);
  });

  it('ends the wait of a client that has gone at once, also while a poll is running', async () => {
    const { watch, watcher, store, settle, clock } = setup();
    let answer!: () => void;
    store.sendVersions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(new Map([['send-1', V1]]));
        }),
    );
    const client = new AbortController();
    const wait = watch.until(watcher({ signal: client.signal }));
    await settle(() => answer !== undefined);
    clock.now = 260;
    client.abort();
    await expect(wait).resolves.toBe(260);
    answer();
  });

  it('ends the wait of a client that went before it began, without a poll', async () => {
    const { watch, watcher, store, sleeps } = setup();
    const client = new AbortController();
    client.abort();
    await expect(watch.until(watcher({ signal: client.signal }))).resolves.toBe(0);
    expect(store.sendVersions).not.toHaveBeenCalled();
    expect(sleeps).toEqual([]);
  });

  it('polls all waits in one read of the versions, then one check of the sessions', async () => {
    const { watch, watcher, store, liveSessions, versions, calls } = setup();
    const first = watcher();
    const second = watcher({ accountId: 'account-2', id: 'send-2', sessionId: 'session-2', deadline: 2 * INTERVAL });
    const ends = [watch.until(first), watch.until(second)];
    versions.set('send-1', { status: 'signed', version: '2' });
    await expect(Promise.all(ends)).resolves.toEqual([INTERVAL, 2 * INTERVAL]);
    expect(store.sendVersions.mock.calls[0]).toEqual([
      [expect.objectContaining(first), expect.objectContaining(second)],
    ]);
    expect(liveSessions.mock.calls[0]).toEqual([[expect.objectContaining(first), expect.objectContaining(second)]]);
    // The sessions are read after the sends, so a change committed after a session ended finds it ended.
    expect(calls.slice(0, 2)).toEqual(['sendVersions', 'liveSessions']);
  });

  it('keeps the waits of a poll that fails for the next poll', async () => {
    const { watch, watcher, store, liveSessions, versions } = setup();
    store.sendVersions.mockRejectedValueOnce(new Error('connection lost'));
    liveSessions.mockRejectedValueOnce(new Error('connection lost'));
    const unchanged = watch.until(watcher({ deadline: 4 * INTERVAL }));
    const changed = watch.until(watcher({ id: 'send-2', sessionId: 'session-2' }));
    versions.set('send-2', { status: 'signed', version: '2' });
    // The first poll fails in its read of the versions, the second in its check of the sessions: the third sees the
    // change; the unchanged send waits up to its deadline.
    await expect(changed).resolves.toBe(3 * INTERVAL);
    await expect(unchanged).resolves.toBe(4 * INTERVAL);
  });

  it('finds a send and a session named in upper case, as PostgreSQL answers them in lower case', async () => {
    const { watch, watcher, versions, live, store } = setup();
    const id = 'aaaaaaaa-0000-4000-8000-00000000000a';
    const sessionId = 'bbbbbbbb-0000-4000-8000-00000000000b';
    versions.set(id, V1);
    live.add(sessionId);
    await expect(
      watch.until(watcher({ id: id.toUpperCase(), sessionId: sessionId.toUpperCase(), deadline: 3 * INTERVAL })),
    ).resolves.toBe(3 * INTERVAL);
    // Two polls found the send and the session unchanged; the wait ended at its deadline.
    expect(store.sendVersions).toHaveBeenCalledTimes(2);
    expect(store.sendVersions.mock.calls[0][0]).toEqual([expect.objectContaining({ id, sessionId })]);
  });

  it('stops the timer of the deadline at an early end, and the pause of the loop with the last wait', async () => {
    const { watch, watcher, versions, pending } = setup();
    versions.set('send-1', { status: 'signed', version: '2' });
    await expect(watch.until(watcher())).resolves.toBe(INTERVAL);
    // The change ended the wait at the first poll: no timer of its 20 s deadline and no pause is left.
    expect(pending()).toBe(0);
  });

  it('keeps the beat of the polls when a poll takes longer than an interval, skipping the beat it ran past', async () => {
    const { watch, watcher, store, sleeps, clock, versions } = setup();
    // The first poll takes 300 ms: it ends at 550 ms, past the beat at 500 ms.
    store.sendVersions.mockImplementationOnce(async () => {
      clock.now += 300;
      return new Map(versions);
    });
    store.sendVersions.mockImplementation(async () => new Map([['send-1', { status: 'signed', version: '2' }]]));
    await expect(watch.until(watcher())).resolves.toBe(3 * INTERVAL);
    // The timer of the deadline, the pause to the beat at 250 ms, then the pause to the beat at 750 ms.
    expect(sleeps).toEqual([20_000, INTERVAL, 200]);
    expect(store.sendVersions).toHaveBeenCalledTimes(2);
  });

  it('polls on the beat of the process, whether other waits run or not', async () => {
    for (const other of [false, true]) {
      const { watch, watcher, versions, clock } = setup();
      if (other) {
        void watch.until(watcher({ id: 'send-2', sessionId: 'session-2', deadline: 1000 }));
      }
      // A wait that begins at 100 ms gets its first poll at the beat at 250 ms either way.
      clock.now = 100;
      versions.set('send-1', { status: 'signed', version: '2' });
      await expect(watch.until(watcher())).resolves.toBe(INTERVAL);
    }
  });

  it('polls a new wait at its first beat while a poll of other waits still runs, and that wait not twice', async () => {
    const { watch, watcher, store, settle, clock, versions } = setup();
    let answer!: () => void;
    // The first poll, of the first wait alone, does not answer.
    store.sendVersions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(new Map(versions));
        }),
    );
    const first = watch.until(watcher({ deadline: 1000 }));
    await settle(() => answer !== undefined);
    // The second wait begins while that poll runs; its send has changed. Its first poll comes at the next beat.
    const beat = (Math.floor(clock.now / INTERVAL) + 1) * INTERVAL;
    versions.set('send-2', { status: 'signed', version: '2' });
    await expect(watch.until(watcher({ id: 'send-2', sessionId: 'session-2' }))).resolves.toBe(beat);
    // That poll read only the second wait: the first is still in its running poll.
    expect(store.sendVersions.mock.calls.at(-1)?.[0]).toEqual([expect.objectContaining({ id: 'send-2' })]);
    answer();
    await expect(first).resolves.toBe(1000);
  });

  it('reads no session when every wait of the poll ended during its read of the versions', async () => {
    const { watch, watcher, store, liveSessions, settle } = setup();
    let answer!: () => void;
    store.sendVersions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(new Map([['send-1', V1]]));
        }),
    );
    const client = new AbortController();
    const wait = watch.until(watcher({ signal: client.signal }));
    await settle(() => answer !== undefined);
    client.abort();
    await expect(wait).resolves.toBe(INTERVAL);
    answer();
    await settle(() => true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(liveSessions).not.toHaveBeenCalled();
  });

  it('stops when no wait is left and starts again with the next one', async () => {
    const { watch, watcher, sleeps } = setup();
    await watch.until(watcher({ deadline: INTERVAL }));
    // The loop's pause that runs ends without a poll, and the loop stops.
    await new Promise((resolve) => setImmediate(resolve));
    await expect(watch.until(watcher({ deadline: 2 * INTERVAL }))).resolves.toBe(2 * INTERVAL);
    expect(sleeps).toEqual([INTERVAL, INTERVAL, INTERVAL, INTERVAL]);
  });
});
