import { Look, WokenJob, justRead } from '../../src/sync/woken-job';
import { MemoryLogger } from './support/fakes';

const rows = (count: number) => Array.from({ length: count }, (_v, index) => index);

describe('WokenJob', () => {
  const setup = (work: (look: Look) => Promise<unknown>, arrived?: () => Promise<void>) => {
    const log = new MemoryLogger();
    return { log, job: new WokenJob('a.job', log, work, undefined, arrived) };
  };

  const defect = (found: number) => ({
    level: 'warn',
    message: 'work found without an event: a defect of the event path',
    fields: { job: 'a.job', found },
  });

  it('logs work an interval found without an event as a defect, and no work a notification announced', async () => {
    let found = 3;
    const { log, job } = setup((look) => look(async () => rows(found)));
    // The first run finds what was left while nobody listened.
    await job.run();
    job.wake();
    await job.run();
    expect(log.entries).toEqual([]);
    await job.run();
    expect(log.entries).toEqual([defect(3)]);
    found = 0;
    await job.run();
    expect(log.entries).toHaveLength(1);
  });

  describe('with a notification that comes during a run', () => {
    /** A job with work in `left`, one read after the other until none is left; `working` runs with each row it takes. */
    const draining = (working: (job: WokenJob, row: string) => void) => {
      const left: string[] = [];
      const made = setup(async (look) => {
        for (;;) {
          const [row] = await look(async () => left.slice(0, 1));
          if (row === undefined) {
            return;
          }
          left.splice(left.indexOf(row), 1);
          working(made.job, row);
        }
      });
      return { ...made, left };
    };

    it.each([
      ['of its own work', 'own'],
      ['of other work, which the run reads as well', 'other'],
    ])('logs the lost event of the rows it read before one %s', async (_whose, kind) => {
      const { log, job, left } = draining((of, row) => {
        if (row === 'lost') {
          if (kind === 'other') {
            left.push('other');
          }
          of.wake();
        }
      });
      await job.run();
      left.push('lost');
      await job.run();
      expect(log.entries).toEqual([defect(1)]);
      expect(left).toEqual([]);
      // The notification announces the next run.
      left.push('announced');
      await job.run();
      expect(log.entries).toHaveLength(1);
    });

    it('logs it also when the rest of the work comes after the last read', async () => {
      const left = ['first'];
      const { log, job } = setup(async (look) => {
        const read = await look(async () => [...left]);
        if (read.includes('lost')) {
          left.push('late');
          job.wake();
        }
        left.splice(0, read.length);
      });
      await job.run();
      left.push('lost');
      await job.run();
      expect([log.entries, left]).toEqual([[defect(1)], ['late']]);
      await job.run();
      expect([log.entries.length, left]).toEqual([1, []]);
    });

    it('logs nothing when one came before the job read its work, before the run or in it', async () => {
      let before: () => void = () => undefined;
      const { log, job } = setup(async (look) => {
        before();
        await look(async () => rows(2));
        await look(async () => rows(1));
      });
      await job.run();
      job.wake();
      await job.run();
      before = () => job.wake();
      await job.run();
      expect(log.entries).toEqual([]);
    });

    it('logs nothing for a change that is visible a moment before its notification arrives', async () => {
      const late: (() => void)[] = [];
      const { log, job } = setup(
        (look) => look(async () => rows(1)),
        async () => late.splice(0).forEach((notify) => notify()),
      );
      await job.run();
      late.push(() => job.wake());
      await job.run();
      expect(log.entries).toEqual([]);
      // That notification wakes the run after it, and nothing is on its way for the next one.
      await job.run();
      await job.run();
      expect(log.entries).toEqual([defect(1)]);
    });
  });

  describe('with a planned time', () => {
    beforeEach(() => void jest.useFakeTimers());
    afterEach(() => void jest.useRealTimers());

    const planned = () => {
      const log = new MemoryLogger();
      const trigger = jest.fn();
      const job = new WokenJob('a.job', log, (look) => look(async () => rows(1)), trigger);
      return { log, trigger, job };
    };

    it('is woken at that time alone, and its work is no defect then', async () => {
      const { log, trigger, job } = planned();
      await job.run();
      job.wakeIn(5_000);
      job.wakeIn(3_000);
      jest.advanceTimersByTime(2_999);
      expect(trigger).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(trigger).toHaveBeenCalledTimes(1);
      await job.run();
      jest.advanceTimersByTime(10_000);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(log.entries).toEqual([]);
    });

    it('takes a run of the interval at that very time for the planned one', async () => {
      const { log, job } = planned();
      await job.run();
      job.wakeIn(1_000);
      jest.setSystemTime(Date.now() + 1_000);
      await job.run();
      expect(log.entries).toEqual([]);
    });

    it('forgets the time, and plans no longer than a timer runs', async () => {
      const { trigger, job } = planned();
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
  });

  it('logs what a failing run found without an event, once, and expects its work in the next one', async () => {
    let fails = false;
    const { log, job } = setup(async (look) => {
      await look(async () => rows(1));
      if (fails) {
        throw new Error('no database');
      }
    });
    await job.run();
    fails = true;
    await expect(job.run()).rejects.toThrow('no database');
    expect(log.entries).toEqual([defect(1)]);
    await expect(job.run()).rejects.toThrow('no database');
    fails = false;
    await job.run();
    expect(log.entries).toHaveLength(1);
  });

  it('judges nothing outside of a job', async () => {
    expect(await justRead(async () => rows(2))).toEqual([0, 1]);
  });
});
