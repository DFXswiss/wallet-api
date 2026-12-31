import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { GrantRun, WAKE_DISTANCE_MS, WaystoneGrantWake } from '../../../src/sync/waystone/waystone-grant-wake';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { ManualTimers } from '../support/timers';

const FAILED = 'waystone grant event path failed: the interval found a grant no event announced';
const LEFT = 'waystone grant event path: a woken run left its grants to the interval';

describe('the event path of the welcome grant into the shared Waystone job', () => {
  const none: GrantRun = { newestPending: null, signed: 0, waits: null };
  const found = (newestPending: number, signed = 0) => async (): Promise<GrantRun> => ({
    newestPending,
    signed,
    waits: null,
  });

  function setup() {
    const trigger = jest.fn();
    const log = new MemoryLogger();
    return { trigger, log, wake: new WaystoneGrantWake(trigger, log, { distanceMs: 0 }) };
  }

  /** With the distance of production, a clock and timers the test moves by hand. */
  function paced() {
    const trigger = jest.fn();
    const timers = new ManualTimers();
    const clock = { time: 1_000 };
    const wake = new WaystoneGrantWake(trigger, new MemoryLogger(), { now: () => clock.time, timers });
    return { trigger, timers, clock, wake };
  }

  it('wakes the run that hands a grant out once the run that signed it is through, and none after it', async () => {
    const { trigger, log, wake } = setup();
    wake.wake();
    expect(trigger).toHaveBeenCalledTimes(1);
    await wake.run(async () => {
      // Not before the run is committed: a grant is handed out only once its signature is stored.
      expect(trigger).toHaveBeenCalledTimes(1);
      return { newestPending: 1, signed: 1, waits: null };
    });
    expect(trigger).toHaveBeenCalledTimes(2);
    await wake.run(async () => none);
    expect(trigger).toHaveBeenCalledTimes(2);
    expect(log.entries).toEqual([]);
  });

  it('logs a grant only the interval found as a failure of the event path, once', async () => {
    const { log, wake } = setup();
    // The start of the service counts as an event: what waits already was announced to nobody.
    await wake.run(found(10));
    expect(log.entries).toEqual([]);
    // The same grant still waits for its turn: no failure. A newer one without an event is one.
    await wake.run(found(10));
    expect(log.entries).toEqual([]);
    await wake.run(found(11));
    expect(log.messages('warn')).toEqual([FAILED]);
    await wake.run(found(11));
    await wake.run(async () => none);
    await wake.run(found(11));
    expect(log.messages('warn')).toEqual([FAILED]);
  });

  it('counts an event that comes during a run for that run and for the next one', async () => {
    const { log, wake } = setup();
    await wake.run(async () => none);
    await wake.run(async () => {
      wake.wake();
      return { newestPending: 10, signed: 0, waits: null };
    });
    await wake.run(found(11));
    expect(log.entries).toEqual([]);
    await wake.run(found(12));
    expect(log.messages('warn')).toEqual([FAILED]);
  });

  it('logs once per event that its run left the grants to the interval, with the reason', async () => {
    const { log, wake } = setup();
    const waiting = async (): Promise<GrantRun> => ({ newestPending: 10, signed: 0, waits: 'behind the node' });
    const failing = async () => {
      throw new Error('database down');
    };
    const reasons = () => log.entries.splice(0).map((entry) => [entry.message, entry.fields?.reason]);
    // The start of the service is no event a grant waits for.
    await wake.run(waiting);
    expect(reasons()).toEqual([]);
    wake.wake();
    await wake.run(waiting);
    expect(reasons()).toEqual([[LEFT, 'behind the node']]);
    // The runs of the interval after it: the same event, no other line.
    await wake.run(waiting);
    await wake.run(async () => null);
    expect(reasons()).toEqual([]);
    wake.wake();
    await expect(wake.run(failing)).rejects.toThrow('database down');
    expect(reasons()).toEqual([[LEFT, 'database down']]);
    // An event during the run starts the next one, so nothing is left to the interval.
    wake.wake();
    await wake.run(async () => {
      wake.wake();
      return null;
    });
    expect(reasons()).toEqual([]);
    await wake.run(async () => null);
    expect(reasons()).toEqual([[LEFT, 'the run did not get through']]);
  });

  it('keeps an event for the next run when a run did not get through', async () => {
    const { trigger, log, wake } = setup();
    await wake.run(async () => none);
    wake.wake();
    await wake.run(async () => null);
    await expect(
      wake.run(async () => {
        throw new Error('database down');
      }),
    ).rejects.toThrow('database down');
    await wake.run(found(10));
    expect(log.messages('warn')).toEqual([LEFT]);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('starts the run of a lone event at once, and keeps the distance to the last run for the next ones', async () => {
    const { trigger, timers, clock, wake } = paced();
    expect(wake.paced).toBe(true);
    wake.wake();
    // Asked for once: a second trigger would only add a run behind the one that comes.
    wake.wake();
    expect([trigger.mock.calls.length, timers.size]).toEqual([1, 0]);
    await wake.run(async () => none);
    expect([trigger.mock.calls.length, timers.size]).toEqual([1, 0]);
    // A burst shortly after the run: one timer for the rest of the distance.
    clock.time += 100;
    Array.from({ length: 100 }).forEach(() => wake.wake());
    expect([trigger.mock.calls.length, timers.delays()]).toEqual([1, [WAKE_DISTANCE_MS - 100]]);
    await timers.fire();
    expect([trigger.mock.calls.length, timers.size]).toEqual([2, 0]);
    // Events during a run: one run, the whole distance after its end.
    await wake.run(async () => {
      wake.wake();
      wake.wake();
      expect(timers.size).toBe(0);
      return none;
    });
    expect([trigger.mock.calls.length, timers.delays()]).toEqual([2, [WAKE_DISTANCE_MS]]);
    // A run of the interval comes first: it takes the events up, and the timer is gone.
    await wake.run(async () => none);
    expect([trigger.mock.calls.length, timers.size]).toEqual([2, 0]);
    // Once the distance has passed an event starts its run at once again.
    clock.time += WAKE_DISTANCE_MS;
    wake.wake();
    expect([trigger.mock.calls.length, timers.size]).toEqual([3, 0]);
  });

  it('keeps the distance also for the run that hands a grant out, below the second an event may take', async () => {
    const { trigger, timers, wake } = paced();
    await wake.run(found(1, 1));
    expect([trigger.mock.calls.length, timers.delays()]).toEqual([0, [WAKE_DISTANCE_MS]]);
    expect(WAKE_DISTANCE_MS).toBeLessThan(1_000);
    await timers.fire();
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('forgets a wake that waits when it stops', async () => {
    const { trigger, timers, wake } = paced();
    await wake.run(found(1, 1));
    expect(timers.size).toBe(1);
    wake.stop();
    wake.stop();
    expect(timers.size).toBe(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('works without a trigger and a log (a job run by hand)', async () => {
    const wake = new WaystoneGrantWake();
    expect(wake.paced).toBe(false);
    await wake.run(found(1, 1));
    await wake.run(async () => none);
    await expect(wake.run(found(2))).resolves.toBeUndefined();
  });

  it('turns a burst of registrations into one run, and one more when they come during a run', async () => {
    const timers = new ManualTimers();
    const log = new MemoryLogger();
    const wake = new WaystoneGrantWake(() => runner.trigger('grants'), log, { distanceMs: 0 });
    const burst = () => Array.from({ length: 100 }).forEach(() => wake.wake());
    let runs = 0;
    const runner: JobRunner = new JobRunner(
      [
        {
          name: 'grants',
          intervalMs: 10_000,
          run: () =>
            wake.run(async () => {
              runs += 1;
              if (runs === 3) {
                burst();
              }
              return none;
            }),
        },
      ],
      new JobStateStore(new RecordingDb()),
      new SyncMetrics(),
      log,
      60_000,
      () => 0,
      timers,
    );
    runner.start();
    await timers.fire();
    expect([runs, timers.delays()]).toEqual([1, [10_000]]);
    // Between two runs: one run at once instead of the interval, then the interval again.
    burst();
    expect(timers.delays()).toEqual([0]);
    await timers.fire();
    expect([runs, timers.delays()]).toEqual([2, [10_000]]);
    // During the third run: exactly one more right after it.
    await timers.fire();
    expect([runs, timers.delays()]).toEqual([3, [0]]);
    await timers.fire();
    expect([runs, timers.delays()]).toEqual([4, [10_000]]);
    await runner.stop();
  });
});
