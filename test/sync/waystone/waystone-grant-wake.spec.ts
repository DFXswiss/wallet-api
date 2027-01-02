import { RETRY_MIN_MS, WAKE_DISTANCE_MS, WaystoneRun, WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { MemoryLogger } from '../support/fakes';
import { ManualTimers } from '../support/timers';

const FAILED = 'waystone event path failed: the interval found what no event announced';

/**
 * The way of a welcome grant through the event path, and the pace of the runs of the shared job (docs/sync-service.md,
 * "Welcome grant" and "Events of the Waystone jobs"). What holds for every kind of work is in waystone-wake.spec.ts.
 */
describe('the event path of the welcome grant into the shared Waystone job', () => {
  const grant = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const announced = (n: number) => `grant:${grant(n)}`;
  const none = async () => true;
  /** A run that finds these grants waiting. */
  const found =
    (...grants: number[]) =>
    async (run: WaystoneRun) => {
      run.open('grant', grants.map(grant));
      return true;
    };
  /** A run that signed a grant: the next one hands it out. */
  const signed = async (run: WaystoneRun) => {
    run.open('grant', [grant(1)]);
    run.again();
    return true;
  };

  function setup(distanceMs = 0) {
    const trigger = jest.fn();
    const log = new MemoryLogger();
    const timers = new ManualTimers();
    const clock = { time: 1_000 };
    const wake = new WaystoneWake(trigger, log, { distanceMs, now: () => clock.time, timers });
    return { trigger, log, timers, clock, wake };
  }

  /** With the distance of production, a clock and timers the test moves by hand. */
  const paced = () => setup(WAKE_DISTANCE_MS);

  it('wakes the run that hands a grant out once the run that signed it is through, and none after it', async () => {
    const { trigger, log, wake } = setup();
    wake.work(announced(1));
    expect(trigger).toHaveBeenCalledTimes(1);
    await wake.run(async (run) => {
      await signed(run);
      // Not before the run is committed: a grant is handed out only once its signature is stored.
      expect(trigger).toHaveBeenCalledTimes(1);
      return true;
    });
    expect(trigger).toHaveBeenCalledTimes(2);
    await wake.run(none);
    expect(trigger).toHaveBeenCalledTimes(2);
    expect(log.entries).toEqual([]);
  });

  it('logs a grant only the interval found as a failure of the event path, once', async () => {
    const { log, wake } = setup();
    // The start of the service counts as an event: what waits already was announced to nobody.
    await wake.run(found(10));
    expect(log.entries).toEqual([]);
    // The same grant still waits for its turn: no failure. Another one without an event is one.
    await wake.run(found(10));
    expect(log.entries).toEqual([]);
    await wake.run(found(10, 11));
    expect(log.messages('warn')).toEqual([FAILED]);
    await wake.run(found(11));
    expect(log.messages('warn')).toEqual([FAILED]);
  });

  it('counts an event that comes during a run for that run and for the next one', async () => {
    const { log, wake } = setup();
    await wake.run(none);
    await wake.run(async (run) => {
      wake.work(announced(10));
      wake.work(announced(11));
      return found(10)(run);
    });
    await wake.run(found(10, 11));
    expect(log.entries).toEqual([]);
    await wake.run(found(12));
    expect(log.messages('warn')).toEqual([FAILED]);
  });

  it('leaves no grant to the interval when a run does not get through: the next try comes after the backoff', async () => {
    const { trigger, log, timers, wake } = setup();
    await wake.run(none);
    wake.work(announced(10));
    await wake.run(async () => false);
    expect([trigger.mock.calls.length, timers.delays()]).toEqual([1, [RETRY_MIN_MS]]);
    await timers.fire();
    expect(trigger).toHaveBeenCalledTimes(2);
    await expect(
      wake.run(async () => {
        throw new Error('database down');
      }),
    ).rejects.toThrow('database down');
    expect(timers.delays()).toEqual([2 * RETRY_MIN_MS]);
    // The event is kept for the run that gets through.
    await wake.run(found(10));
    expect([log.entries, timers.size]).toEqual([[], 0]);
  });

  it('keeps the event and the open grants of a kind a run does not look at', async () => {
    const { log, wake } = setup();
    const short = async (run: WaystoneRun) => {
      run.skip(['grant']);
      return true;
    };
    // Also the start of the service, which names nothing.
    await wake.run(short);
    await wake.run(found(10));
    wake.work(announced(11));
    await wake.run(short);
    await wake.run(short);
    await wake.run(found(10, 11));
    expect(log.entries).toEqual([]);
    // Logged once, also over a run that looks at other things.
    await wake.run(async (run) => {
      await found(10, 11, 12)(run);
      return false;
    });
    await wake.run(short);
    await wake.run(found(10, 11, 12));
    expect(log.messages('warn')).toEqual([FAILED]);
  });

  it('starts the run of a lone event at once, and keeps the distance to the last run for the next ones', async () => {
    const { trigger, timers, clock, wake } = paced();
    expect(wake.paced).toBe(true);
    wake.wake();
    // Asked for once: a second trigger would only add a run behind the one that comes.
    wake.wake();
    expect([trigger.mock.calls.length, timers.size]).toEqual([1, 0]);
    await wake.run(none);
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
      return true;
    });
    expect([trigger.mock.calls.length, timers.delays()]).toEqual([2, [WAKE_DISTANCE_MS]]);
    // A run of the interval comes first: it takes the events up, and the timer is gone.
    await wake.run(none);
    expect([trigger.mock.calls.length, timers.size]).toEqual([2, 0]);
    // Once the distance has passed an event starts its run at once again.
    clock.time += WAKE_DISTANCE_MS;
    wake.wake();
    expect([trigger.mock.calls.length, timers.size]).toEqual([3, 0]);
  });

  it('keeps the distance also for the run that hands a grant out, below the second an event may take', async () => {
    const { trigger, timers, wake } = paced();
    await wake.run(signed);
    expect([trigger.mock.calls.length, timers.delays()]).toEqual([0, [WAKE_DISTANCE_MS]]);
    expect(WAKE_DISTANCE_MS).toBeLessThan(1_000);
    await timers.fire();
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('starts a run for work behind the last one after its wait, unless a run or the stop comes first', async () => {
    const { trigger, timers, wake } = setup();
    await wake.run(none);
    wake.wakeIn(1_000);
    wake.wakeIn(2_000);
    expect([trigger.mock.calls.length, timers.delays()]).toEqual([0, [2_000]]);
    await timers.fire();
    expect(trigger).toHaveBeenCalledTimes(1);
    wake.wakeIn(1_000);
    await wake.run(none);
    expect(timers.size).toBe(0);
    wake.wakeIn(1_000);
    wake.stop();
    wake.wakeIn(1_000);
    expect([trigger.mock.calls.length, timers.size]).toEqual([1, 0]);
  });

  it('forgets a wake that waits when it stops', async () => {
    const { trigger, timers, wake } = paced();
    await wake.run(signed);
    expect(timers.size).toBe(1);
    wake.stop();
    wake.stop();
    expect(timers.size).toBe(0);
    wake.work(announced(2));
    expect([trigger.mock.calls.length, timers.size]).toEqual([0, 0]);
  });

  it('works without a trigger and a log (a job run by hand)', async () => {
    const wake = new WaystoneWake();
    expect(wake.paced).toBe(false);
    await wake.run(signed);
    await wake.run(none);
    await expect(wake.run(found(2))).resolves.toBeUndefined();
  });
});
