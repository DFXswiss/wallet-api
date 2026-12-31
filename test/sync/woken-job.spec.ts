import { WokenJob } from '../../src/sync/woken-job';
import { MemoryLogger } from './support/fakes';

describe('WokenJob', () => {
  const setup = (work: () => Promise<number>) => {
    const log = new MemoryLogger();
    return { log, job: new WokenJob('a.job', log, work) };
  };

  it('logs work an interval found without an event as a defect, and no work a notification announced', async () => {
    let found = 3;
    const { log, job } = setup(async () => found);
    // The first run finds what was left while nobody listened.
    await job.run();
    job.wake();
    await job.run();
    expect(log.entries).toEqual([]);
    await job.run();
    expect(log.entries).toEqual([
      {
        level: 'warn',
        message: 'work found without an event: a defect of the event path',
        fields: { job: 'a.job', found: 3 },
      },
    ]);
    found = 0;
    await job.run();
    expect(log.entries).toHaveLength(1);
  });

  it('counts a notification that arrives during the run, and the run after it', async () => {
    const { log, job } = setup(async () => {
      if (wakes) {
        wakes = false;
        job.wake();
      }
      return 1;
    });
    let wakes = false;
    await job.run();
    wakes = true;
    await job.run();
    await job.run();
    expect(log.entries).toEqual([]);
    await job.run();
    expect(log.entries).toHaveLength(1);
  });

  describe('with a planned time', () => {
    beforeEach(() => void jest.useFakeTimers());
    afterEach(() => void jest.useRealTimers());

    const planned = () => {
      const log = new MemoryLogger();
      const trigger = jest.fn();
      const job = new WokenJob('a.job', log, async () => 1, trigger);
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

  it('expects the work of a failed run in the next one', async () => {
    let fails = false;
    const { log, job } = setup(async () => {
      if (fails) {
        throw new Error('no database');
      }
      return 1;
    });
    await job.run();
    fails = true;
    await expect(job.run()).rejects.toThrow('no database');
    fails = false;
    await job.run();
    expect(log.entries).toEqual([]);
  });
});
