import { RETRY_MAX_MS, RETRY_MIN_MS } from '../../src/sync/next-run';
import { Work, WokenJob, unjudged } from '../../src/sync/woken-job';
import { MemoryLogger } from './support/fakes';

describe('WokenJob', () => {
  const defect = (found: number) => ({
    level: 'warn',
    message: 'work found without an event: a defect of the event path',
    fields: { job: 'a.job', found },
  });

  const themselves = (id: string) => [id];

  /**
   * A job with its work in `left`, one id per row, that read nothing yet. A run reads all of it and follows each row, with
   * `working` before; a row `working` throws for stays, and the run goes on and fails at its end.
   */
  const setup = (working: (id: string) => void | Promise<void> = () => undefined) => {
    const log = new MemoryLogger();
    const left = new Set<string>();
    /** Notifications on their way: they arrive once the job waits for them. */
    const late: string[] = [];
    const trigger = jest.fn();
    const present = jest.fn(async () => [...left]);
    const arrived = jest.fn(async () => late.splice(0).forEach((id) => job.wake(id)));
    const job: WokenJob = new WokenJob(
      'a.job',
      log,
      async (work) => {
        const failures: unknown[] = [];
        for (const id of await work.read(async () => [...left], themselves)) {
          try {
            await working(id);
            left.delete(id);
            work.done([id]);
          } catch (error) {
            failures.push(error);
          }
        }
        work.readAll();
        if (failures.length > 0) {
          throw failures[0];
        }
      },
      { present, trigger, arrived },
    );
    /** The transaction that leaves this work; its notification arrives unless it is lost. */
    const leave = (id: string, event: 'arrives' | 'lost') => {
      left.add(id);
      if (event === 'arrives') {
        job.wake(id);
      }
    };
    return { log, job, left, late, trigger, present, arrived, leave };
  };

  it('logs work no notification named as a defect, and no work one did', async () => {
    const { log, job, left, leave, trigger, arrived } = setup();
    // What was left while no process listened is no lost event.
    left.add('before');
    await job.run();
    leave('announced', 'arrives');
    expect(trigger).toHaveBeenCalledTimes(1);
    await job.run();
    expect(log.entries).toEqual([]);
    // Nothing to wait for while every row is announced.
    expect(arrived).not.toHaveBeenCalled();
    leave('a', 'lost');
    leave('b', 'lost');
    await job.run();
    expect(log.entries).toEqual([defect(2)]);
    await job.run();
    expect(log.entries).toHaveLength(1);
    expect(left.size).toBe(0);
  });

  it('logs a lost event also in a run another notification woke', async () => {
    const { log, job, leave } = setup();
    await job.run();
    leave('lost', 'lost');
    leave('announced', 'arrives');
    await job.run();
    expect(log.entries).toEqual([defect(1)]);
  });

  it('logs every lost event of a run, whatever arrives while it works on the first one', async () => {
    const log = new MemoryLogger();
    const phases = [new Set<string>(), new Set<string>()];
    const job: WokenJob = new WokenJob(
      'a.job',
      log,
      async (work) => {
        for (const left of phases) {
          for (const id of await work.read(async () => [...left], themselves)) {
            left.delete(id);
            work.done([id]);
            if (id === 'first') {
              // The job's own work sends a notification, as the new window of a bound wallet does.
              phases[1].add('own');
              job.wake('own');
            }
          }
        }
      },
      { present: async () => [], trigger: () => undefined, arrived: async () => undefined },
    );
    await job.run();
    phases[0].add('first');
    phases[1].add('second');
    await job.run();
    expect(log.entries).toEqual([defect(2)]);
    expect(phases.map(({ size }) => size)).toEqual([0, 0]);
  });

  it('takes no change for lost that is visible a moment before its notification arrives', async () => {
    const { log, job, left, late } = setup();
    await job.run();
    left.add('visible');
    late.push('visible');
    await job.run();
    expect(log.entries).toEqual([]);
  });

  it('needs an event for work that comes again under the id it was done with', async () => {
    const { log, job, leave } = setup((id) => {
      // A notification that comes while the job works on the row announces a later change of it.
      if (id === 'key' && again) {
        again = false;
        job.wake('key');
      }
    });
    let again = true;
    await job.run();
    leave('key', 'arrives');
    await job.run();
    leave('key', 'lost');
    await job.run();
    expect(log.entries).toEqual([]);
    leave('key', 'lost');
    await job.run();
    expect(log.entries).toEqual([defect(1)]);
  });

  it('forgets what was announced and is gone: it excuses nothing later', async () => {
    const { log, job, left, leave } = setup();
    await job.run();
    leave('key', 'arrives');
    left.clear();
    await job.run();
    leave('key', 'lost');
    await job.run();
    expect(log.entries).toEqual([defect(1)]);
  });

  describe('after a run that failed', () => {
    it('expects the work that run read, and logs what it read without an event once', async () => {
      let fails = true;
      const { log, job, left, leave } = setup(() => {
        if (fails) {
          throw new Error('no server');
        }
      });
      await job.run();
      leave('announced', 'arrives');
      leave('lost', 'lost');
      await expect(job.run()).rejects.toThrow('no server');
      await expect(job.run()).rejects.toThrow('no server');
      fails = false;
      await job.run();
      expect(log.entries).toEqual([defect(1)]);
      expect(left.size).toBe(0);
    });

    it('logs the lost event of work that came since, though the failure lasts', async () => {
      const { log, job, left, leave } = setup((id) => {
        if (id === 'failing') {
          throw new Error('not derived');
        }
      });
      await job.run();
      leave('failing', 'arrives');
      await expect(job.run()).rejects.toThrow('not derived');
      leave('since', 'lost');
      await expect(job.run()).rejects.toThrow('not derived');
      expect(log.entries).toEqual([defect(1)]);
      expect([...left]).toEqual(['failing']);
      // Followed by then: the same work again needs its event, the failing one is known.
      leave('since', 'lost');
      await expect(job.run()).rejects.toThrow('not derived');
      expect(log.entries).toEqual([defect(1), defect(1)]);
    });

    it('forgets the work it did not follow once that is gone', async () => {
      let fails = true;
      const { log, job, left, leave } = setup(() => {
        if (fails) {
          throw new Error('not derived');
        }
      });
      await job.run();
      leave('failing', 'arrives');
      await expect(job.run()).rejects.toThrow('not derived');
      left.clear();
      await job.run();
      fails = false;
      leave('failing', 'lost');
      await job.run();
      expect(log.entries).toEqual([defect(1)]);
    });
  });

  describe('when the listener connects', () => {
    it('expects what is there then, and nothing that comes later', async () => {
      const { log, job, leave, trigger } = setup();
      await job.run();
      leave('while none listened', 'lost');
      job.connected();
      expect(trigger).toHaveBeenCalledTimes(1);
      await new Promise(setImmediate);
      leave('later', 'lost');
      await job.run();
      expect(log.entries).toEqual([defect(1)]);
    });

    it('takes a connect into account that ends while the run waits for its notifications', async () => {
      const { log, job, leave, arrived } = setup();
      await job.run();
      leave('while none listened', 'lost');
      arrived.mockImplementationOnce(async () => job.connected());
      await job.run();
      expect(log.entries).toEqual([]);
    });

    it('looks again in the next run when the look at the present work failed, and judges nothing before', async () => {
      const { log, job, left, present } = setup();
      left.add('before');
      present.mockRejectedValueOnce(new Error('no database'));
      await expect(job.run()).rejects.toThrow('no database');
      await job.run();
      expect(log.entries).toEqual([]);
      // One that fails after a newer connect leaves the look of that one alone.
      present.mockRejectedValueOnce(new Error('no database'));
      job.connected();
      job.connected();
      await job.run();
      expect(present).toHaveBeenCalledTimes(4);
    });
  });

  describe('with a planned time', () => {
    beforeEach(() => void jest.useFakeTimers());
    afterEach(() => void jest.useRealTimers());

    it('is started at that time alone', () => {
      const { trigger, job } = setup();
      job.wakeIn(5_000);
      job.wakeIn(3_000);
      jest.advanceTimersByTime(2_999);
      expect(trigger).not.toHaveBeenCalled();
      jest.advanceTimersByTime(10_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('excuses only the rows that came due: the lost event of other work is logged in the run at that time', async () => {
      const log = new MemoryLogger();
      const rows = [{ id: 'wallet', planned: true }];
      const job = new WokenJob(
        'a.job',
        log,
        (work) =>
          work.read(
            async () => rows,
            ({ id, planned }) => (planned ? [] : [id]),
          ),
        { present: async () => [], trigger: () => undefined, arrived: async () => undefined },
      );
      await job.run();
      job.wakeIn(1_000);
      // Two seconds before the time a transaction leaves work, and its notification is lost.
      rows.push({ id: 'lost', planned: false });
      jest.advanceTimersByTime(1_000);
      await job.run();
      expect(log.entries).toEqual([defect(1)]);
    });

    it('forgets the time, and plans no longer than a timer runs', () => {
      const { trigger, job } = setup();
      job.wakeIn(1_000);
      job.wakeIn(null);
      jest.advanceTimersByTime(2_000);
      expect(trigger).not.toHaveBeenCalled();
      job.wakeIn(30 * 24 * 60 * 60 * 1_000);
      jest.advanceTimersByTime(2 ** 31 - 2);
      expect(trigger).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('is started at once for work that came due while a run ended, and with a growing pause while it stays', () => {
      const { trigger, job } = setup();
      const pauses: number[] = [];
      /** The run left `overdue`; the next work comes due in `ms`. */
      const left = (overdue: string | null, ms: number | null = null) => {
        trigger.mockClear();
        job.wakeDue({ ms, overdue });
        let waited = 0;
        while (waited <= 60_000) {
          jest.advanceTimersByTime(waited === 0 ? 0 : 500);
          if (trigger.mock.calls.length > 0) {
            break;
          }
          waited += 500;
        }
        pauses.push(waited);
      };
      left('a');
      left('a');
      left('a');
      // The next time comes before the pause ends.
      left('a', 1_000);
      // Another one that came due is work of its own, also when it is the same row at another time.
      left('b');
      left('b');
      left(null, 2_000);
      left('b');
      left(null);
      expect(pauses).toEqual([0, 500, 1_000, 1_000, 0, 500, 2_000, 0, 60_500]);
    });

    it('waits no longer than the longest pause for work that stays overdue, and not after the service stopped', () => {
      const { trigger, job } = setup();
      for (let run = 0; run < 40; run += 1) {
        job.wakeDue({ ms: null, overdue: 'held' });
      }
      jest.advanceTimersByTime(RETRY_MAX_MS - 1);
      expect(trigger).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(trigger).toHaveBeenCalledTimes(1);
      job.wakeDue({ ms: null, overdue: 'new' });
      job.stop();
      jest.advanceTimersByTime(120_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });
  });

  describe('repeats a run without any event or interval', () => {
    beforeEach(() => void jest.useFakeTimers());
    afterEach(() => void jest.useRealTimers());

    /** The milliseconds until the job is started by itself; it must not be before. */
    const pause = (trigger: jest.Mock): number => {
      trigger.mockClear();
      let ms = 0;
      while (trigger.mock.calls.length === 0 && ms < 120_000) {
        jest.advanceTimersByTime(100);
        ms += 100;
      }
      return ms;
    };

    it('that failed, with a pause that grows up to its bound and ends with the first run that succeeds', async () => {
      let fails = true;
      const { job, left, leave, trigger } = setup(() => {
        if (fails) {
          throw new Error('no server');
        }
      });
      await job.run();
      expect(pause(trigger)).toBe(120_000);
      leave('work', 'arrives');
      const pauses: number[] = [];
      for (let run = 0; run < 9; run += 1) {
        await expect(job.run()).rejects.toThrow('no server');
        pauses.push(pause(trigger));
      }
      expect(pauses).toEqual([500, 1_000, 2_000, 4_000, 8_000, 16_000, RETRY_MAX_MS, RETRY_MAX_MS, RETRY_MAX_MS]);
      fails = false;
      await job.run();
      expect(left.size).toBe(0);
      expect(pause(trigger)).toBe(120_000);
      // The next failure starts again with the short pause.
      fails = true;
      leave('later', 'arrives');
      await expect(job.run()).rejects.toThrow('no server');
      expect(pause(trigger)).toBe(RETRY_MIN_MS);
    });

    it('with the short pause for work that fails for the first time beside work that fails for long', async () => {
      const failing = new Set(['for long']);
      const { job, leave, trigger } = setup((id) => {
        if (failing.has(id)) {
          throw new Error('not derived');
        }
      });
      await job.run();
      leave('for long', 'arrives');
      for (const expected of [500, 1_000, 2_000]) {
        await expect(job.run()).rejects.toThrow('not derived');
        expect(pause(trigger)).toBe(expected);
      }
      // New work that succeeds changes nothing for the other.
      leave('new', 'arrives');
      await expect(job.run()).rejects.toThrow('not derived');
      expect(pause(trigger)).toBe(4_000);
      failing.add('newer');
      leave('newer', 'arrives');
      await expect(job.run()).rejects.toThrow('not derived');
      expect(pause(trigger)).toBe(RETRY_MIN_MS);
      await expect(job.run()).rejects.toThrow('not derived');
      expect(pause(trigger)).toBe(1_000);
    });

    it('that could not look at the work there is', async () => {
      const { job, present, trigger } = setup();
      present.mockRejectedValueOnce(new Error('no database'));
      await expect(job.run()).rejects.toThrow('no database');
      expect(pause(trigger)).toBe(RETRY_MIN_MS);
    });

    it('that left work without a failure, until one leaves none', async () => {
      const rows = new Set<string>();
      let leaves = true;
      const trigger = jest.fn();
      const job = new WokenJob(
        'a.job',
        new MemoryLogger(),
        async (work) => {
          work.done(await work.read(async () => [...rows], themselves));
          rows.clear();
          if (leaves) {
            work.unfinished();
          }
        },
        { present: async () => [...rows], trigger, arrived: async () => undefined },
      );
      for (const expected of [500, 1_000, 2_000]) {
        await job.run();
        expect(pause(trigger)).toBe(expected);
      }
      rows.add('new');
      job.wake('new');
      await job.run();
      expect(pause(trigger)).toBe(RETRY_MIN_MS);
      leaves = false;
      await job.run();
      expect(pause(trigger)).toBe(120_000);
    });

    it('beside the time it was planned for, and neither once the service stops', async () => {
      const { job, leave, trigger } = setup(() => {
        throw new Error('no server');
      });
      await job.run();
      leave('work', 'arrives');
      job.wakeIn(2_000);
      await expect(job.run()).rejects.toThrow('no server');
      expect(pause(trigger)).toBe(500);
      expect(pause(trigger)).toBe(1_500);
      await expect(job.run()).rejects.toThrow('no server');
      job.wakeIn(2_000);
      job.stop();
      expect(pause(trigger)).toBe(120_000);
    });
  });

  it('judges nothing outside of a job', async () => {
    const work: Work = unjudged;
    expect(await work.read(async () => ['a', 'b'], themselves)).toEqual(['a', 'b']);
    expect([work.done(['a']), work.readAll(), work.unfinished()]).toEqual([undefined, undefined, undefined]);
  });
});
