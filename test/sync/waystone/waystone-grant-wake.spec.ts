import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { GrantRun, WaystoneGrantWake } from '../../../src/sync/waystone/waystone-grant-wake';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { ManualTimers } from '../support/timers';

const FAILED = 'waystone grant event path failed: the interval found a grant no event announced';

describe('the event path of the welcome grant into the shared Waystone job', () => {
  const none: GrantRun = { newestPending: null, signed: 0 };
  const found =
    (newestPending: number, signed = 0) =>
    async (): Promise<GrantRun> => ({ newestPending, signed });

  function setup() {
    const trigger = jest.fn();
    const log = new MemoryLogger();
    return { trigger, log, wake: new WaystoneGrantWake(trigger, log) };
  }

  it('wakes the run that hands a grant out once the run that signed it is through, and none after it', async () => {
    const { trigger, log, wake } = setup();
    wake.wake();
    expect(trigger).toHaveBeenCalledTimes(1);
    await wake.run(async () => {
      // Not before the run is committed: a grant is handed out only once its signature is stored.
      expect(trigger).toHaveBeenCalledTimes(1);
      return { newestPending: 1, signed: 1 };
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
      return { newestPending: 10, signed: 0 };
    });
    await wake.run(found(11));
    expect(log.entries).toEqual([]);
    await wake.run(found(12));
    expect(log.messages('warn')).toEqual([FAILED]);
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
    expect(log.entries).toEqual([]);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('works without a trigger and a log (a job run by hand)', async () => {
    const wake = new WaystoneGrantWake();
    await wake.run(found(1, 1));
    await wake.run(async () => none);
    await expect(wake.run(found(2))).resolves.toBeUndefined();
  });

  it('turns a burst of registrations into one run, and one more when they come during a run', async () => {
    const timers = new ManualTimers();
    const log = new MemoryLogger();
    const wake = new WaystoneGrantWake(() => runner.trigger('grants'), log);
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
