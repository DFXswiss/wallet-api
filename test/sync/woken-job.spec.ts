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
