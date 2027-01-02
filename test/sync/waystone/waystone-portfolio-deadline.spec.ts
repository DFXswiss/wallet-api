import type { Timers } from '../../../src/sync/job-runner';
import {
  WAYSTONE_DEADLINE_MISSED,
  WAYSTONE_DEADLINE_WAIT_MS,
  waystonePortfolioDeadline,
} from '../../../src/sync/waystone/waystone-portfolio-deadline';
import { MemoryLogger, RecordingDb } from '../support/fakes';

// The event of a Waystone balance that becomes old because nobody checks the node or scans any more, with a fake time.
// On a database: test/portfolio/portfolio-waystone.db-spec.ts.

const START = Date.UTC(2027, 0, 2);
const FRESH_MS = 60_000;

describe('the end of the current state of Waystone', () => {
  beforeEach(() => jest.useFakeTimers({ now: START }));
  afterEach(() => jest.useRealTimers());

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

  /** The deadline with a database whose node was checked now; `runs` are the times at which it started the job. */
  const build = (timers?: Timers) => {
    const log = new MemoryLogger();
    const node = { checkedAt: Date.now(), fail: false };
    const db = new RecordingDb(() => {
      if (node.fail) {
        throw new Error('read failed');
      }
      const at = Date.now();
      const end = node.checkedAt + FRESH_MS;
      const current = at >= node.checkedAt && at < end;
      return [{ current, at, changesAt: at < node.checkedAt ? node.checkedAt : current ? end : null }];
    });
    const runs: number[] = [];
    const deadline = waystonePortfolioDeadline(
      db,
      log,
      () => {
        runs.push(Date.now() - START);
        void deadline.look();
      },
      { timers },
    );
    return {
      deadline,
      node,
      runs,
      /** A check that ends as the one before, with its notification. */
      check: async () => {
        node.checkedAt = Date.now();
        await deadline.checked();
      },
      logged: () => log.entries.map(({ level, message }) => [level, message]),
    };
  };

  it('starts the job once at the time at which the state ends, and never again while nobody checks', async () => {
    const { deadline, runs, logged } = build();
    await deadline.look();
    await pass(FRESH_MS);
    expect(runs).toEqual([]);
    await pass(1);
    expect(runs).toEqual([FRESH_MS + 1]);
    await pass(10 * FRESH_MS);
    expect(runs).toHaveLength(1);
    expect(logged()).toEqual([]);
  });

  it('is set again by every check, and by no look of a run between two', async () => {
    const { deadline, runs, check } = build();
    await deadline.look();
    for (let n = 0; n < 12; n++) {
      await pass(10_000);
      await check();
      await deadline.look();
    }
    expect(runs).toEqual([]);
    expect(jest.getTimerCount()).toBe(1);
    await pass(FRESH_MS + 1);
    expect(runs).toEqual([120_000 + FRESH_MS + 1]);
  });

  it('only starts a run too many when the notification of a check is lost, which sets the next time', async () => {
    const { deadline, node, runs } = build();
    await deadline.look();
    await pass(30_000);
    node.checkedAt = Date.now();
    await pass(30_001);
    expect(runs).toEqual([FRESH_MS + 1]);
    await pass(30_000);
    expect(runs).toEqual([FRESH_MS + 1, 90_001]);
    await pass(FRESH_MS);
    expect(runs).toHaveLength(2);
  });

  it('starts the job by a check that was committed only after the one before had ended', async () => {
    const { deadline, node, runs } = build();
    await deadline.look();
    await pass(FRESH_MS + 1);
    expect(runs).toHaveLength(1);
    // Written while the one before still counted: for the triggers no change, so only the check is told.
    node.checkedAt = START + FRESH_MS - 100;
    await deadline.checked();
    expect(runs).toHaveLength(2);
    await deadline.checked();
    expect(runs).toHaveLength(2);
  });

  it('starts the job by a check that replaces an end that has passed, also when its timer is late and both looks agree', async () => {
    const { deadline, node, runs, logged } = build();
    await deadline.look();
    // The state has ended and its timer fires a moment later; no look has seen the end.
    await pass(FRESH_MS);
    node.checkedAt = START + FRESH_MS - 100;
    await deadline.checked();
    expect(runs).toEqual([FRESH_MS]);
    // The late timer fires all the same, once, and the next end has its own.
    await pass(FRESH_MS - 100);
    expect(runs).toEqual([FRESH_MS, FRESH_MS + 1]);
    await pass(1);
    expect(runs).toEqual([FRESH_MS, FRESH_MS + 1, 2 * FRESH_MS - 99]);
    expect(logged()).toEqual([]);
  });

  it('waits for a time in the future after the clock of the database was set back', async () => {
    const { deadline, node, runs } = build();
    node.checkedAt = START + 5_000;
    await deadline.look();
    await pass(5_001);
    expect(runs).toEqual([5_001]);
    await pass(FRESH_MS);
    expect(runs).toEqual([5_001, 5_001 + FRESH_MS]);
    // Longer than a timer can be: Node would fire it at once, and again after every run.
    node.checkedAt = Date.now() + 2 ** 32;
    await deadline.look();
    await pass(FRESH_MS);
    expect(runs).toHaveLength(2);
  });

  it('starts nothing after the stop, also not by a look that was under way', async () => {
    const { deadline, runs } = build();
    await deadline.look();
    const late = deadline.checked();
    deadline.stop();
    await late;
    expect(jest.getTimerCount()).toBe(0);
    await pass(2 * FRESH_MS);
    expect(runs).toEqual([]);
  });

  it('keeps its timer when a check cannot be read, and fails the run that cannot', async () => {
    const { deadline, node, runs, check, logged } = build();
    await deadline.look();
    await pass(10_000);
    node.fail = true;
    await check();
    expect(logged()).toEqual([['warn', 'state of Waystone not read after a check']]);
    await expect(deadline.look()).rejects.toThrow('read failed');
    node.fail = false;
    await pass(50_001);
    expect(runs).toEqual([FRESH_MS + 1]);
    await pass(10_000);
    expect(runs).toEqual([FRESH_MS + 1, 70_001]);
  });

  describe('found by a run of the interval', () => {
    /** Timers that leave out the one of the state, as if it were lost. */
    const lossy: Timers = {
      setTimeout: (callback, ms) => (ms === WAYSTONE_DEADLINE_WAIT_MS ? setTimeout(callback, ms) : undefined),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    };

    it('is logged once as a defect when the timer does not fire', async () => {
      const { deadline, runs, logged } = build(lossy);
      await deadline.look();
      await pass(75_000);
      await deadline.look();
      expect(logged()).toEqual([]);
      await pass(WAYSTONE_DEADLINE_WAIT_MS);
      await deadline.look();
      await pass(FRESH_MS);
      expect(logged()).toEqual([['warn', WAYSTONE_DEADLINE_MISSED]]);
      expect(runs).toEqual([]);
    });

    it('is logged once also when a check and other runs look while the timer may still fire', async () => {
      const { deadline, runs, check, logged } = build(lossy);
      await deadline.look();
      await pass(75_000);
      await deadline.look();
      await pass(500);
      await check();
      expect(runs).toEqual([75_500]);
      await deadline.look();
      await pass(WAYSTONE_DEADLINE_WAIT_MS - 501);
      expect(logged()).toEqual([]);
      await pass(1);
      expect(logged()).toEqual([['warn', WAYSTONE_DEADLINE_MISSED]]);
      await pass(FRESH_MS / 2);
      expect(logged()).toHaveLength(1);
    });

    it('is logged also when a check finds it first', async () => {
      const { deadline, runs, logged } = build(lossy);
      await deadline.look();
      await pass(75_000);
      await deadline.checked();
      expect(runs).toEqual([75_000]);
      await pass(WAYSTONE_DEADLINE_WAIT_MS);
      expect(logged()).toEqual([['warn', WAYSTONE_DEADLINE_MISSED]]);
    });

    it.each([
      ['a check, which starts the job', true, [65_000]],
      ['a run, which starts no other', false, []],
    ])('is logged once also when the state is current again by then, found by %s', async (_case, byCheck, started) => {
      const { deadline, node, runs, logged } = build(lossy);
      await deadline.look();
      await pass(65_000);
      node.checkedAt = START + FRESH_MS - 100;
      await (byCheck ? deadline.checked() : deadline.look());
      expect(runs).toEqual(started);
      await deadline.look();
      await pass(WAYSTONE_DEADLINE_WAIT_MS);
      expect(logged()).toEqual([['warn', WAYSTONE_DEADLINE_MISSED]]);
      await deadline.look();
      await pass(WAYSTONE_DEADLINE_WAIT_MS);
      expect(logged()).toHaveLength(1);
      expect(runs).toEqual(started);
    });

    it('is logged for a state that becomes current at a known time, after the clock was set back', async () => {
      const { deadline, node, logged } = build(lossy);
      node.checkedAt = START + 5_000;
      await deadline.look();
      await pass(6_000);
      await deadline.look();
      await pass(WAYSTONE_DEADLINE_WAIT_MS);
      expect(logged()).toEqual([['warn', WAYSTONE_DEADLINE_MISSED]]);
    });

    it('leaves no timer after a stop while it waits', async () => {
      const { deadline, runs, logged } = build();
      await deadline.look();
      await pass(FRESH_MS);
      await deadline.look();
      expect(jest.getTimerCount()).toBe(2);
      deadline.stop();
      expect(jest.getTimerCount()).toBe(0);
      await pass(FRESH_MS);
      expect([runs, logged()]).toEqual([[], []]);
    });

    it('is not logged when the timer fires right after the run looked', async () => {
      const { deadline, runs, logged } = build();
      await deadline.look();
      await pass(FRESH_MS);
      await deadline.look();
      await pass(FRESH_MS);
      expect(runs).toEqual([FRESH_MS + 1]);
      expect(logged()).toEqual([]);
    });

    it('is not logged after the stop', async () => {
      const { deadline, logged } = build(lossy);
      await deadline.look();
      await pass(75_000);
      await deadline.look();
      deadline.stop();
      await pass(FRESH_MS);
      expect(logged()).toEqual([]);
    });
  });
});
