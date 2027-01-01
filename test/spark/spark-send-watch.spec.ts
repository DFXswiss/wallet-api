import { sendWaitPayload, sessionWaitPayload } from '../../src/spark/spark-send-wait.channel';
import {
  LATE_EVENT_MS,
  SparkSendPause,
  SparkSendWatch,
  SparkSendWatched,
  sparkSleep,
} from '../../src/spark/spark-send-watch';
import { scheduledSleep } from '../support/scheduled-sleep';

// The waiting `GET send/:id` of the process (src/spark/spark-send-watch.ts), on a clock of the test.
const V1 = { status: 'prepared', version: '1' };
const V2 = { status: 'prepared', version: '2' };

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
  const log = { warn: jest.fn() };
  const watch = new SparkSendWatch(store, liveSessions, () => clock.now, sleep, log);
  const register = (overrides: Partial<SparkSendWatched> = {}) =>
    watch.register({ accountId: 'account-1', id: 'send-1', sessionId: 'session-1', ...overrides });
  const pause = (overrides: Partial<SparkSendPause> = {}): SparkSendPause => ({
    seen: V1,
    deadline: 20_000,
    signal: new AbortController().signal,
    ...overrides,
  });
  /** Runs `step` once the clock of the test has come to `ms`. */
  const at = (ms: number, step: () => void) => void sleep(ms - clock.now).then(step);
  return { clock, sleeps, pending, versions, live, calls, store, liveSessions, log, watch, register, pause, at };
}

describe('SparkSendWatch', () => {
  it('ends a wait at its deadline, the scheduled time, by a timer alone: no statement runs', async () => {
    const { register, pause, sleeps, calls, clock } = setup(() => 40);
    await expect(register().until(pause({ deadline: 600 }))).resolves.toBe(600);
    // The timer fired 40 ms late, which the end of the wait does not hide.
    expect(clock.now).toBe(640);
    expect(sleeps).toEqual([600]);
    expect(calls).toEqual([]);
  });

  it.each([
    ['its send', sendWaitPayload('send-1')],
    ['its session', sessionWaitPayload('session-1')],
  ])('ends a wait at the event of %s, without a statement, and stops its timer', async (_label, payload) => {
    const { watch, register, pause, at, pending, calls } = setup();
    at(70, () => watch.notify(payload));
    await expect(register().until(pause())).resolves.toBe(70);
    expect(pending()).toBe(0);
    expect(calls).toEqual([]);
  });

  it('ends every wait of the send or the session an event names, and no other', async () => {
    const { watch, register, pause, at } = setup();
    const waits = [
      register().until(pause({ deadline: 1000 })),
      register({ accountId: 'account-1', sessionId: 'session-2' }).until(pause({ deadline: 1000 })),
      register({ id: 'send-2', sessionId: 'session-2' }).until(pause({ deadline: 1000 })),
    ];
    at(70, () => watch.notify(sendWaitPayload('send-1')));
    at(90, () => {
      watch.notify(sendWaitPayload('send-3'));
      watch.notify(sessionWaitPayload('send-2'));
      watch.notify(undefined);
    });
    await expect(Promise.all(waits)).resolves.toEqual([70, 70, 1000]);
  });

  it('keeps an event between the registration and the wait: the wait ends as it begins', async () => {
    const { watch, register, pause, clock, sleeps } = setup();
    const registration = register();
    watch.notify(sendWaitPayload('send-1'));
    clock.now = 30;
    await expect(registration.until(pause())).resolves.toBe(30);
    expect(sleeps).toEqual([]);
    // The event is taken: the next wait of the request runs to its deadline.
    await expect(registration.until(pause({ deadline: 500 }))).resolves.toBe(500);
  });

  it('keeps an event between two waits of a request', async () => {
    const { watch, register, pause, at, clock } = setup();
    const registration = register();
    at(70, () => watch.notify(sendWaitPayload('send-1')));
    await registration.until(pause());
    watch.notify(sessionWaitPayload('session-1'));
    clock.now = 75;
    await expect(registration.until(pause())).resolves.toBe(75);
  });

  it('never ends a wait past its deadline', async () => {
    const { watch, register, pause, at } = setup((ms) => (ms === 400 ? 300 : 0));
    // The timer of the deadline fires 300 ms late, and the event comes before it.
    at(500, () => watch.notify(sendWaitPayload('send-1')));
    await expect(register().until(pause({ deadline: 400 }))).resolves.toBe(400);
  });

  it('ends the wait of a client that has gone at once, also of one that went before it began', async () => {
    const { register, pause, at, sleeps, pending } = setup();
    const client = new AbortController();
    at(260, () => client.abort());
    const registration = register();
    await expect(registration.until(pause({ signal: client.signal }))).resolves.toBe(260);
    expect(pending()).toBe(0);
    await expect(registration.until(pause({ signal: client.signal }))).resolves.toBe(260);
    expect(sleeps).toEqual([260, 20_000]);
  });

  it('finds a send and a session named in upper case, as PostgreSQL writes them in lower case', async () => {
    const { watch, register, pause } = setup();
    const id = 'aaaaaaaa-0000-4000-8000-00000000000a';
    const sessionId = 'bbbbbbbb-0000-4000-8000-00000000000b';
    const registration = register({ id: id.toUpperCase(), sessionId: sessionId.toUpperCase() });
    watch.notify(sendWaitPayload(id));
    await expect(registration.until(pause())).resolves.toBe(0);
    watch.notify(sessionWaitPayload(sessionId));
    await expect(registration.until(pause())).resolves.toBe(0);
  });

  it('forgets a registration once it is closed, and keeps the others of the same send', async () => {
    const { watch, register, pause } = setup();
    const entries = (watch as unknown as { entries: Map<string, unknown> }).entries;
    const [first, second] = [register(), register()];
    first.close();
    first.close();
    watch.notify(sendWaitPayload('send-1'));
    await expect(second.until(pause())).resolves.toBe(0);
    second.close();
    second.close();
    expect(entries.size).toBe(0);
  });

  describe('a change the request reads itself', () => {
    const size = (watch: SparkSendWatch) => (watch as unknown as { entries: Map<string, unknown> }).entries.size;

    it('is logged once as a missed event after the deadline, and the registration goes then', async () => {
      const { watch, register, pause, log, clock, sleeps, at } = setup();
      const registration = register();
      await registration.until(pause({ deadline: 600 }));
      registration.foundChange();
      registration.foundChange();
      registration.close();
      expect(log.warn).not.toHaveBeenCalled();
      expect(size(watch)).toBe(2);
      await new Promise<void>((resolve) => at(600 + LATE_EVENT_MS + 1, resolve));
      expect(clock.now).toBe(600 + LATE_EVENT_MS + 1);
      expect(sleeps.filter((ms) => ms === LATE_EVENT_MS)).toHaveLength(1);
      expect(log.warn.mock.calls).toEqual([[expect.stringContaining('found by the read at its deadline')]]);
      expect(size(watch)).toBe(0);
    });

    it('is not logged when its event comes right after the deadline', async () => {
      const { watch, register, pause, log, at } = setup();
      const registration = register();
      await registration.until(pause({ deadline: 600 }));
      registration.foundChange();
      registration.close();
      at(700, () => watch.notify(sendWaitPayload('send-1')));
      await new Promise<void>((resolve) => at(600 + LATE_EVENT_MS + 1, resolve));
      expect(log.warn).not.toHaveBeenCalled();
      expect(size(watch)).toBe(0);
    });

    it('is not logged when its event ended the wait', async () => {
      const { watch, register, pause, log, at, sleeps } = setup();
      const registration = register();
      at(70, () => watch.notify(sendWaitPayload('send-1')));
      await registration.until(pause());
      registration.foundChange();
      registration.close();
      expect(size(watch)).toBe(0);
      expect(sleeps).not.toContain(LATE_EVENT_MS);
      expect(log.warn).not.toHaveBeenCalled();
    });
  });

  describe('the comparison after a connect of the listener', () => {
    it('reads nothing while no request waits', async () => {
      const { watch, calls, log } = setup();
      await watch.resync();
      expect(calls).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it.each<[string, (state: ReturnType<typeof setup>) => void]>([
      ['the status changed', ({ versions }) => versions.set('send-1', { status: 'signed', version: '1' })],
      ['the row changed under the same status', ({ versions }) => versions.set('send-1', V2)],
      ['the send is gone', ({ versions }) => versions.delete('send-1')],
      ['the session is no longer live', ({ live }) => live.delete('session-1')],
    ])('ends the wait that missed that %s, logs it, and leaves the others', async (_label, change) => {
      const state = setup();
      const { watch, register, pause, at, calls, log, store, liveSessions } = state;
      const missed = register().until(pause());
      const unchanged = register({ id: 'send-2', sessionId: 'session-2' }).until(pause({ deadline: 1000 }));
      change(state);
      at(300, () => void watch.resync());
      await expect(missed).resolves.toBe(300);
      await expect(unchanged).resolves.toBe(1000);
      // One statement for all sends, then one for all sessions: a change after a session ended finds it ended.
      expect(calls).toEqual(['sendVersions', 'liveSessions']);
      expect(store.sendVersions.mock.calls[0][0]).toHaveLength(2);
      expect(liveSessions.mock.calls[0][0]).toHaveLength(2);
      expect(log.warn.mock.calls).toEqual([[expect.stringContaining('1 of 2 waiting send requests')]]);
    });

    it('logs nothing when no wait missed an event', async () => {
      const { watch, register, pause, at, log } = setup();
      const wait = register().until(pause({ deadline: 1000 }));
      at(300, () => void watch.resync());
      await expect(wait).resolves.toBe(1000);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('wakes a request that reads meanwhile, without a statement: its read may be older than the connect', async () => {
      const { watch, register, pause, calls, log } = setup();
      const registration = register();
      await watch.resync();
      await expect(registration.until(pause())).resolves.toBe(0);
      expect(calls).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('does not count a wait that an event ended during the comparison', async () => {
      const { watch, register, pause, store, log } = setup();
      const wait = register().until(pause());
      store.sendVersions.mockImplementationOnce(async () => {
        watch.notify(sendWaitPayload('send-1'));
        return new Map([['send-1', V2]]);
      });
      await watch.resync();
      await expect(wait).resolves.toBe(0);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('fails with its statement, so the listener connects and compares again, and ends no wait', async () => {
      const { watch, register, pause, store, versions, at } = setup();
      const wait = register().until(pause());
      versions.set('send-1', V2);
      store.sendVersions.mockRejectedValueOnce(new Error('connection lost'));
      await expect(watch.resync()).rejects.toThrow('connection lost');
      at(300, () => void watch.resync());
      await expect(wait).resolves.toBe(300);
    });
  });

  it('pauses with a timer that an aborted signal ends at once', async () => {
    jest.useFakeTimers();
    try {
      let ended = false;
      void sparkSleep(1).then(() => (ended = true));
      await jest.advanceTimersByTimeAsync(1);
      expect(ended).toBe(true);
      // A pause of a minute ends with its signal, without any time passing, and leaves no timer behind.
      const timer = new AbortController();
      ended = false;
      void sparkSleep(60_000, timer.signal).then(() => (ended = true));
      expect(jest.getTimerCount()).toBe(1);
      timer.abort();
      await Promise.resolve();
      expect(ended).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
