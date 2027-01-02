import type { SyncDatabase } from '../../../src/sync/database';
import { waystoneJob } from '../../../src/sync/waystone/waystone-job';
import { NODE_TIMEOUT_MS, WaystoneNodeClient } from '../../../src/sync/waystone/waystone-node-client';
import { GrantReserve } from '../../../src/sync/waystone/waystone-grant-reserve';
import {
  FULL_PAUSE_MS,
  GRANTS_OPEN,
  GRANTS_PER_HOUR,
  MAX_BLOCKS_PER_RUN,
  waystoneSharedJob,
} from '../../../src/sync/waystone/waystone-shared-job';
import { SHARED_SUBMIT_BATCH } from '../../../src/sync/waystone/waystone-shared-store';
import { QueuedPayment, WAYSTONE_BATCH, waystoneTransactions } from '../../../src/sync/waystone/waystone-store';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { WaystoneStopped } from '../../../src/sync/waystone/waystone-http';
import { WaystoneBlockWatch } from '../../../src/sync/waystone/waystone-block-watch';
import {
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  WaystoneKind,
  WaystoneRun,
  WaystoneWake,
} from '../../../src/sync/waystone/waystone-wake';
import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { pollUntil } from '../../support/poll';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { ManualTimers } from '../support/timers';
import { WaystoneGrantRows, slotsOf } from '../support/waystone-grant-rows';
import { MOCK_COOKIE, MockRpcError, WaystoneNodeMock, scanOf } from '../support/waystone-node-mock';
import { MOCK_TOKEN, WaystoneQueueMock } from '../support/waystone-queue-mock';

const DEFECT = 'waystone event path failed: the interval found what no event announced';
const NAMELESS = 'waystone event path failed: an event names nothing the service knows';

const hex = (name: string, digits: number) => Buffer.from(name).toString('hex').padStart(digits, '0');
/** The id of a row, the hash of a block and the script of an address for a short name. */
const uuid = (name: string) => `00000000-0000-4000-8000-${hex(name, 12)}`;
const hashOf = (name: string) => hex(name, 64);
const scriptOf = (name: string) => `5220${hex(name, 64)}`;

describe('the event path into a Waystone job (docs/sync-service.md, "Events of the Waystone jobs")', () => {
  let log: MemoryLogger;
  let trigger: jest.Mock;
  let wake: WaystoneWake;
  const defects = () => log.entries.map((entry) => [entry.level, entry.message, entry.fields]);
  /** One run that finds these payments open. */
  const runWith = (ids: string[], more: (run: WaystoneRun) => boolean = () => true) =>
    wake.run(async (run) => {
      run.open('payment', ids.map(uuid));
      return more(run);
    });

  beforeEach(() => {
    log = new MemoryLogger();
    trigger = jest.fn();
    wake = new WaystoneWake(trigger, log);
  });

  it('starts the job on an event, and logs nothing for the work it named', async () => {
    await runWith(['a']);
    wake.work(`payment:${uuid('b')}`);
    expect(trigger).toHaveBeenCalledTimes(1);
    await runWith(['a', 'b']);
    await runWith(['b']);
    expect(defects()).toEqual([]);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('logs what the interval found and no event announced, once', async () => {
    await runWith([]);
    await runWith(['a'], (run) => {
      run.found('block', ['b1']);
      return true;
    });
    await runWith(['a']);
    expect(defects()).toEqual([['warn', DEFECT, { found: ['block', 'payment'] }]]);
  });

  it('takes a kind the run looked for in vain for no news', async () => {
    await runWith([]);
    await runWith([], (run) => {
      run.found('block', []);
      return true;
    });
    expect(defects()).toEqual([]);
  });

  it('takes an event that arrives during the run as the one that announced its news', async () => {
    await runWith([]);
    await runWith(['a'], () => {
      wake.work(`payment:${uuid('a')}`);
      return true;
    });
    // The run the event started.
    await runWith(['a']);
    expect(defects()).toEqual([]);
  });

  it.each<[WaystoneKind, string, string[]]>([
    ['address', scriptOf('a'), [`grant:${uuid('a')}`, `address:${scriptOf('b')}`]],
    ['grant', uuid('a'), [`payment:${uuid('a')}`, `grant:${uuid('b')}`]],
    ['faucet request', uuid('a'), [`payment:${uuid('a')}`, `faucet request:${uuid('b')}`]],
    ['payment', uuid('a'), [`faucet request:${uuid('a')}`, `payment:${uuid('b')}`]],
  ])('covers no news with an event of another kind or another id (%s)', async (kind, id, payloads) => {
    const events = () => {
      payloads.forEach((payload) => wake.work(payload));
      wake.block(hashOf('a'));
      wake.wake();
    };
    const look = (during: () => void) =>
      wake.run(async (run) => {
        run.open(kind, [id]);
        during();
        return true;
      });
    await wake.run(async () => true);
    events();
    // One run for all of them.
    expect(trigger).toHaveBeenCalledTimes(1);
    await look(events);
    expect(defects()).toEqual([['warn', DEFECT, { found: [kind] }]]);
  });

  it('takes a new connection of the listener for the event of what came before it', async () => {
    await runWith([]);
    // It connects under the run: that one found the payment without an event.
    await runWith(['a'], () => {
      wake.connected();
      return true;
    });
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(defects()).toHaveLength(1);
    await runWith(['a', 'b']);
    expect(defects()).toHaveLength(1);
    await runWith(['a', 'b', 'c']);
    expect(defects()).toHaveLength(2);
    // It says nothing about the chain.
    wake.connected();
    await runWith([], (run) => {
      run.found('block', [hashOf('b1')]);
      return true;
    });
    expect(defects().at(-1)).toEqual(['warn', DEFECT, { found: ['block'] }]);
  });

  describe('an event that names nothing the service knows', () => {
    const everything = (run: WaystoneRun) => {
      run.open('address', [scriptOf('a')]);
      run.open('grant', [uuid('a')]);
      run.open('faucet request', [uuid('a')]);
      run.found('block', [hashOf('a')]);
      return true;
    };
    const all = ['address', 'block', 'faucet request', 'grant', 'payment'];

    it.each([
      ['an empty payload', ''],
      ['a blank payload', ' '],
      ['no kind', uuid('a')],
      ['an unknown kind', `other:${uuid('a')}`],
      ['a block as stored work', `block:${hashOf('a')}`],
      ['no id', 'payment:'],
      ['an id that is too short', `payment:${uuid('a').slice(1)}`],
      ['an id that is too long', `payment:${uuid('a')}0`],
      ['an id without dashes', `payment:${uuid('a').replaceAll('-', '')}`],
      ['an id in upper case', `payment:${uuid('a').replace(/^0/, 'A')}`],
      ['an id with text behind it', `payment:${uuid('a')} `],
      ['the id of another kind', `address:${uuid('a')}`],
      ['more than one id', `payment:${uuid('a')}:${uuid('b')}`],
    ])('covers nothing and is logged itself: %s', async (_case, payload) => {
      await runWith([], (run) => {
        run.found('block', []);
        return true;
      });
      wake.work(payload);
      expect(trigger).toHaveBeenCalledTimes(1);
      const nameless = ['warn', NAMELESS, { event: 'notification', length: payload.length }];
      expect(defects()).toEqual([nameless]);
      await runWith(['a'], everything);
      expect(defects()).toEqual([nameless, ['warn', DEFECT, { found: all }]]);
    });

    it.each([
      ['nothing', ''],
      ['a short hash', 'ab'.repeat(31)],
      ['a long hash', 'ab'.repeat(33)],
      ['upper-case hex', 'AB'.repeat(32)],
      ['no hex', 'xy'.repeat(32)],
    ])('covers no block when its hash has a wrong form: %s', async (_case, hash) => {
      await runWith([]);
      wake.block(hash);
      expect(trigger).toHaveBeenCalledTimes(1);
      const nameless = ['warn', NAMELESS, { event: 'block', length: hash.length }];
      expect(defects()).toEqual([nameless]);
      // Not even the block of that name.
      await runWith([], (run) => {
        run.found('block', [hash]);
        return true;
      });
      expect(defects()).toEqual([nameless, ['warn', DEFECT, { found: ['block'] }]]);
    });
  });

  describe('the blocks of a run', () => {
    /** The headers of these blocks, each on the one before it. */
    const linked = (...names: string[]) =>
      names.map((name, n) => ({ hash: hashOf(name), previousblockhash: n === 0 ? undefined : hashOf(names[n - 1]) }));
    /** A run that finds these blocks, each on the one before it. */
    const blocks = (...hashes: string[]) =>
      wake.run(async (run) => {
        run.link(linked(...hashes));
        run.found('block', hashes.map(hashOf));
        return true;
      });
    /** A run that reads the first of these blocks as the parent of the others, which it finds. */
    const blocksOn = (...[parent, ...hashes]: string[]) =>
      wake.run(async (run) => {
        run.link(linked(parent, ...hashes));
        run.found('block', hashes.map(hashOf));
        return true;
      });
    const late = (...hashes: string[]) =>
      wake.run(async (run) => {
        run.late(hashes.map(hashOf));
        return true;
      });
    const lost = ['warn', DEFECT, { found: ['block'] }];

    it('are announced by their own event and by the one of a block above them, not by one below', async () => {
      await blocks();
      wake.block(hashOf('b3'));
      await blocks('b1', 'b2', 'b3');
      expect(defects()).toEqual([]);
      wake.block(hashOf('b4'));
      await blocks('b4', 'b5');
      expect(defects()).toEqual([lost]);
    });

    it('are not announced by the order in which a run names them: only their headers put one below another', async () => {
      await blocks();
      wake.block(hashOf('b2'));
      await wake.run(async (run) => {
        run.found('block', ['b1', 'b2'].map(hashOf));
        return true;
      });
      expect(defects()).toEqual([lost]);
    });

    describe('while the scan is behind the tip', () => {
      const behind = (tip: string, ...hashes: string[]) =>
        wake.run(async (run) => {
          run.link(linked(...hashes));
          run.found('block', hashes.slice(1).map(hashOf));
          run.behind(hashOf(tip));
          // The node names the same tip at the end of the run.
          run.late([hashOf(tip)]);
          return true;
        });

      it('wait for the run that reads up to the tip, whose event announces those below it', async () => {
        await blocks();
        wake.block(hashOf('b9'));
        await behind('b9', 'b0', 'b1', 'b2');
        await behind('b9', 'b2', 'b3', 'b4');
        await blocksOn('b4', 'b5', 'b9');
        expect(defects()).toEqual([]);
        await blocksOn('b9', 'b10');
        expect(defects()).toEqual([lost]);
      });

      it('are logged when the announced tip turns out to be on another block', async () => {
        await blocks();
        wake.block(hashOf('b9'));
        await behind('b9', 'b0', 'b1', 'b2');
        expect(defects()).toEqual([]);
        await blocksOn('b1', 'r2', 'b9');
        expect(defects()).toEqual([lost]);
        await blocks();
        expect(defects()).toHaveLength(1);
      });

      it('are announced by the start of the process up to the tip of its first run', async () => {
        await behind('b9', 'b0', 'b1', 'b2');
        await blocksOn('b2', 'b3', 'b9');
        expect(defects()).toEqual([]);
        await blocksOn('b9', 'b10');
        expect(defects()).toEqual([lost]);
      });
    });

    it.each([
      ['the same parent', ['b1', 'r2']],
      ['another parent', ['b0', 'r1', 'r2']],
    ])('are not announced by the block that replaced them at their height, on %s', async (_case, replacement) => {
      await blocks('b0', 'b1');
      await wake.run(async (run) => {
        run.link(linked('b1', 'b2'));
        run.late([hashOf('b2')]);
        return true;
      });
      wake.block(hashOf('r2'));
      await blocksOn(...replacement);
      expect(defects()).toEqual([lost]);
      await blocks();
      expect(defects()).toHaveLength(1);
    });

    it('forget the oldest headers beyond a bound', async () => {
      await blocks();
      wake.block(hashOf('b2'));
      await wake.run(async (run) => {
        run.link(linked('b1', 'b2'));
        run.link(Array.from({ length: 10_000 }, (_, n) => ({ hash: `x${n}`, previousblockhash: `y${n}` })));
        run.found('block', ['b1', 'b2'].map(hashOf));
        return true;
      });
      expect(defects()).toEqual([lost]);
    });

    it.each([false, true])('seen only at its end are judged with the next run (the first one: %s)', async (first) => {
      if (!first) {
        await blocks();
      }
      await late('b1');
      expect(defects()).toEqual([]);
      // A run that does not come to the chain says nothing about it.
      await runWith([], () => false);
      expect(defects()).toEqual([]);
      await blocks();
      await blocks();
      expect(defects()).toEqual([lost]);
    });

    it('seen only at its end are announced by an event under the run, after it, or of the next block', async () => {
      await blocks();
      await wake.run(async (run) => {
        run.late([hashOf('b1')]);
        wake.block(hashOf('b1'));
        return true;
      });
      await blocks('b1');
      await late('b2');
      wake.block(hashOf('b2'));
      await blocks('b2');
      await late('b3');
      wake.block(hashOf('b4'));
      await blocksOn('b3', 'b4');
      expect(defects()).toEqual([]);
    });

    it('seen only at its end are judged while the tip changes under every run', async () => {
      await blocks();
      await late('b1');
      await late('b2');
      expect(defects()).toEqual([lost]);
      await blocks();
      expect(defects()).toEqual([lost, lost]);
    });
  });

  describe.each<[string, () => boolean]>([
    ['did not get through', () => false],
    [
      'failed',
      () => {
        throw new Error('database gone');
      },
    ],
  ])('a run that %s', (_case, end) => {
    const ended = (ids: string[], more: (run: WaystoneRun) => void = () => undefined) =>
      runWith(ids, (run) => {
        more(run);
        return end();
      }).catch(() => undefined);

    it('logs what it found and no event announced, once, also over the runs after it', async () => {
      await runWith([]);
      await ended(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
      await ended(['a']);
      await runWith(['a']);
      expect(defects()).toHaveLength(1);
      await runWith(['a', 'b']);
      expect(defects()).toHaveLength(2);
    });

    it('keeps its event for the run that gets through', async () => {
      await runWith([]);
      wake.work(`payment:${uuid('a')}`);
      await ended(['a']);
      await ended(['a']);
      await runWith(['a']);
      expect(defects()).toEqual([]);
    });

    it('keeps no event for other news of a kind it looked at, over any number of runs', async () => {
      const block = (id: string) => (run: WaystoneRun) => run.found('block', [hashOf(id)]);
      await runWith([]);
      wake.work(`payment:${uuid('a')}`);
      wake.block(hashOf('b1'));
      await ended(['a'], block('b1'));
      await ended(['a'], block('b1'));
      expect(defects()).toEqual([]);
      await ended(['a'], block('b2'));
      expect(defects()).toEqual([['warn', DEFECT, { found: ['block'] }]]);
      await runWith(['a', 'c'], (run) => {
        block('b2')(run);
        return true;
      });
      expect(defects().slice(1)).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
    });

    it('keeps its event for a kind it did not come to, until a run looks at it', async () => {
      await runWith([]);
      wake.block(hashOf('b1'));
      await ended([]);
      await ended([], (run) => run.found('block', [hashOf('b1')]));
      expect(defects()).toEqual([]);
      await ended([], (run) => run.found('block', [hashOf('b2')]));
      expect(defects()).toEqual([['warn', DEFECT, { found: ['block'] }]]);
    });

    it('takes an event that arrives during it as the one that announced its news', async () => {
      await runWith([]);
      await ended(['a'], () => wake.work(`payment:${uuid('a')}`));
      await runWith(['a']);
      expect(defects()).toEqual([]);
    });

    it('is no event for what comes after it', async () => {
      await runWith([]);
      await ended([]);
      await runWith(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
    });
  });

  it('takes what a run left as known, and nothing it found before', async () => {
    const block = (start: string, end: string) =>
      wake.run(async (run) => {
        run.open('block', [start]);
        run.left('block', [end]);
        return true;
      });
    await block('a', 'b');
    await block('b', 'b');
    expect(defects()).toEqual([]);
    // Back to the block the run started with.
    await block('a', 'a');
    expect(defects()).toEqual([['warn', DEFECT, { found: ['block'] }]]);
  });

  it('ends a run the stop of the service ended without a failure', async () => {
    await wake.run(async () => {
      wake.stop();
      throw new WaystoneStopped();
    });
    expect(defects()).toEqual([['info', 'waystone run ended by the stop of the service', {}]]);
  });

  it('knows the work a run opened itself', async () => {
    await runWith([], (run) => {
      run.opened('payment', [uuid('a')]);
      // A kind the run did not look at before.
      run.opened('grant', ['g']);
      return true;
    });
    await runWith(['a'], (run) => {
      run.open('grant', ['g']);
      return true;
    });
    expect(defects()).toEqual([]);
  });

  describe('the announced work a run may take although it skips its kind', () => {
    const address = (name: string) => `address:${scriptOf(name)}`;
    /** What a run that skips the addresses sees of them; it takes the ones of `names`. */
    const skipping = async (names: string[] = [], done = true, during: () => void = () => undefined) => {
      let seen: string[] | null = [];
      await wake.run(async (run) => {
        run.skip(['address']);
        seen = run.announced('address');
        during();
        run.took('address', names.map(scriptOf));
        return done;
      });
      return seen;
    };
    const addresses = (...names: string[]) =>
      wake.run(async (run) => {
        run.open('address', names.map(scriptOf));
        return true;
      });

    it('has no names before the first look at the kind, and after a new connection of the listener', async () => {
      expect(await skipping()).toBeNull();
      await addresses();
      expect(await skipping()).toEqual([]);
      wake.connected();
      wake.work(address('a'));
      expect(await skipping()).toBeNull();
      await addresses('a');
      expect(await skipping()).toEqual([]);
    });

    it('is named until a run that got through has taken it, and known from then on', async () => {
      await addresses();
      wake.work(address('a'));
      wake.work(address('b'));
      const both = [scriptOf('a'), scriptOf('b')];
      expect(await skipping()).toEqual(both);
      expect(await skipping(['a', 'b'], false)).toEqual(both);
      expect(await skipping(['a'])).toEqual(both);
      expect(await skipping()).toEqual([scriptOf('b')]);
      await addresses('a', 'b');
      expect(defects()).toEqual([]);
      await addresses('a', 'b', 'c');
      expect(defects()).toEqual([['warn', DEFECT, { found: ['address'] }]]);
    });

    it('is named again when its event comes again under the run that took it', async () => {
      await addresses();
      wake.work(address('a'));
      await skipping(['a'], true, () => wake.work(address('a')));
      expect(await skipping()).toEqual([scriptOf('a')]);
    });
  });

  it('starts the next run right away for work that waits for nothing, once this run is over', async () => {
    await runWith([], (run) => {
      run.again();
      expect(trigger).not.toHaveBeenCalled();
      return true;
    });
    expect(trigger).toHaveBeenCalledTimes(1);
    // It is no event: what came meanwhile is judged.
    await runWith(['a']);
    expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
  });

  describe('a wait that ends by itself', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    const waiting = (...waits: number[]) =>
      runWith([], (run) => {
        waits.forEach((ms) => run.after(ms));
        return true;
      });

    it('starts one run at the end of the earliest wait', async () => {
      await waiting(5_000, 2_000);
      jest.advanceTimersByTime(1_999);
      expect(trigger).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(trigger).toHaveBeenCalledTimes(1);
      // The end of a wait is no event, so the run it started is judged.
      await runWith(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
      jest.advanceTimersByTime(10_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('forgets the wait once a run finds none, keeps it over a run that did not get through', async () => {
      await waiting(400);
      await runWith([], () => false);
      jest.advanceTimersByTime(400);
      expect(trigger).toHaveBeenCalledTimes(1);
      await waiting(1_000);
      await waiting();
      jest.advanceTimersByTime(10_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it.each<[string, (run: WaystoneRun) => boolean]>([
      ['did not get through', () => false],
      [
        'asks for a retry',
        (run) => {
          run.retry();
          return true;
        },
      ],
    ])('tries a run that %s again, later each time, and at once again after one that got through', async (_c, end) => {
      const pauses = [500, 1_000, 2_000, 4_000, RETRY_MAX_MS, RETRY_MAX_MS];
      for (const [n, pause] of [...pauses, RETRY_MIN_MS].entries()) {
        if (n === pauses.length) {
          await runWith([]);
        }
        await runWith([], end);
        jest.advanceTimersByTime(pause - 1);
        expect(trigger).toHaveBeenCalledTimes(n);
        jest.advanceTimersByTime(1);
        expect(trigger).toHaveBeenCalledTimes(n + 1);
      }
      // The retry is no event, so a run it starts is judged.
      await runWith([]);
      await runWith([], end);
      jest.advanceTimersByTime(RETRY_MIN_MS);
      await runWith(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
    });

    it('takes the work of a run that asks for a retry as known, and logs a rejection nobody announced', async () => {
      const retried = (rejected: string[]) =>
        runWith(['a'], (run) => {
          run.found('rejection', rejected);
          run.retry();
          return true;
        });
      await runWith([]);
      wake.work(`payment:${uuid('a')}`);
      await retried([]);
      await retried([]);
      expect(defects()).toEqual([]);
      await retried(['a']);
      await retried([]);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['rejection'] }]]);
    });

    it('starts nothing after the stop', async () => {
      await waiting(1_000);
      await runWith([], () => false);
      wake.stop();
      await waiting(1_000);
      await runWith([], () => false);
      jest.advanceTimersByTime(10_000);
      expect(trigger).not.toHaveBeenCalled();
    });
  });

  it('turns a burst of registrations into one run, and one more when they come during a run', async () => {
    const timers = new ManualTimers();
    const burst = () => Array.from({ length: 100 }).forEach((_, n) => wake.work(`grant:${uuid(String(n))}`));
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
              return true;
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
    trigger.mockImplementation(() => runner.trigger('grants'));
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

  it('wakes and judges nothing for a job run by hand', async () => {
    const plain = new WaystoneWake();
    await plain.run(async () => true);
    await plain.run(async (run) => {
      run.found('block', [hashOf('b1')]);
      run.again();
      return true;
    });
    expect([log.entries, trigger.mock.calls]).toEqual([[], []]);
  });
});

/**
 * What the jobs tell the event path, with the rows in memory; the statements themselves run in the database specs of
 * the jobs.
 */
describe('the Waystone jobs on the event path', () => {
  /** Every run of the shared job is a full one, whatever started it. */
  /** The time of the looks at the tip in these tests: no slow machine fails one. */
  const WIDE_LOOKS = { tipCheckMs: NODE_TIMEOUT_MS };
  const AT_ONCE = { fullPauseMs: 0, ...WIDE_LOOKS };
  type Payment = QueuedPayment & { submitted_at: Date | null; checked: number };
  let node: WaystoneNodeMock;
  let queue: WaystoneQueueMock;
  let log: MemoryLogger;
  let trigger: jest.Mock;
  let wake: WaystoneWake;
  let payments: Payment[];
  /** The scanned blocks, lowest first. */
  let chain: { height: number; hash: string }[];
  /** The grants signed within the hour; one more is pending. */
  let grantsSigned: number;
  /** The grants of a test that follows them; then `grantsSigned` says nothing. */
  let grants: WaystoneGrantRows | undefined;
  /** Another process holds the lock of the run. */
  let lockHeld: boolean;
  let db: SyncDatabase;
  /** The scripts of the live addresses, and every statement of the jobs. */
  let scripts: string[];
  let calls: RecordingDb['calls'];
  let client: WaystoneNodeClient;
  let nodePort: number;
  const defects = () => log.entries.filter((entry) => entry.message === DEFECT).map((entry) => entry.fields.found);
  /** The last state of the node a job wrote: status, height and reason. */
  const stored = () =>
    calls
      .filter((call) => call.sql.includes('INTO "waystone_node_state"'))
      .at(-1)
      ?.params.slice(0, 3);
  const SCRIPT = `5220${'aa'.repeat(32)}`;
  /** A block no test mined, at 101 or at 100: the mock reads the height of a block from the end of its hash. */
  const OTHER = `${'cd'.repeat(28)}00000101`;
  const OTHER_100 = `${'cd'.repeat(28)}00000100`;
  const store = (n: number) => {
    const raw = `02${String(n).padStart(4, '0')}`;
    const txid = WaystoneQueueMock.txid(raw);
    node.txids.set(raw, txid);
    payments.push({
      id: uuid(String(n)),
      txid,
      signed_tx: raw,
      // An earlier run of the isolated mode recorded the attempt, so the next one mines.
      attempt_height: 100,
      attempt_hash: node.blockHash(100),
      submitted_at: null,
      // Before every answer of the queue.
      checked: -1,
    });
  };
  /** Stores a payment with its notification. */
  const pay = (n: number) => {
    store(n);
    wake.work(`payment:${uuid(String(n))}`);
  };
  /** Stores a live address with its notification. */
  const register = () => {
    scripts = [SCRIPT];
    wake.work(`address:${SCRIPT}`);
  };
  /** Mines a block the watch announces. */
  const mine = () => {
    const hash = node.mineTxids([]);
    wake.block(hash);
    return hash;
  };

  beforeEach(async () => {
    node = new WaystoneNodeMock();
    queue = new WaystoneQueueMock();
    log = new MemoryLogger();
    trigger = jest.fn();
    wake = new WaystoneWake(trigger, log);
    payments = [];
    chain = [];
    grantsSigned = GRANTS_PER_HOUR;
    grants = undefined;
    lockHeld = false;
    scripts = [];
    let turn = 0;
    const rows = new RecordingDb((sql, params) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return [{ locked: !lockHeld }];
      }
      if (grants && /"waystone_grant(_input)?"/.test(sql)) {
        return grants.answer(sql.trim(), params);
      }
      if (sql.includes('FROM "waystone_live_address"')) {
        const among = params[1] as string[] | undefined;
        return scripts.filter((script) => among?.includes(script) ?? true).map((script) => ({ script_pubkey: script }));
      }
      if (/^SELECT DISTINCT "(attempt_height|block_hash)"/.test(sql)) {
        return [];
      }
      if (sql.startsWith('INSERT INTO "waystone_chain_block"')) {
        chain.push({ height: params[0] as number, hash: params[1] as string });
      } else if (sql.startsWith('DELETE FROM "waystone_chain_block"')) {
        const bound = params[0] as number;
        chain = chain.filter((block) =>
          sql.includes('"height" > $1') ? block.height <= bound : block.height >= bound,
        );
      } else if (sql.includes('FROM "waystone_chain_block"') && sql.startsWith('SELECT')) {
        return [...chain].reverse();
      } else if (sql.includes(`"waystone_payment" SET "status" = 'rejected'`)) {
        payments = payments.filter((row) => row.id !== params[0]);
      } else if (sql.includes('SET "submitted_at"')) {
        payments.find((row) => row.id === params[0])!.submitted_at = new Date();
      } else if (sql.includes(`"waystone_payment" SET "queue_checked_at"`)) {
        // A refused payment has left the list.
        Object.assign(payments.find((row) => row.id === params[0]) ?? {}, { checked: turn++ });
      } else if (sql.startsWith('SELECT') && sql.includes('FROM "waystone_payment"')) {
        // Copies, as a database answers them. The slots: in the order the statement asks for.
        const rows = payments.map((row) => ({ ...row }));
        if (sql.includes('"turn"')) {
          return slotsOf(rows, sql, params);
        }
        // The batch of the isolated job.
        return sql.includes('LIMIT')
          ? rows.sort((a, b) => a.checked - b.checked).slice(0, (params[0] as number | null) ?? undefined)
          : rows;
      } else if (sql.includes('FROM "waystone_grant"')) {
        // One pending grant, for the job that signs grants.
        if (sql.includes('AS "n"')) return [{ n: grantsSigned }];
        if (sql.includes('AS "ms"')) return [{ ms: 40 }];
        if (sql.includes('FOR UPDATE')) return [{ id: uuid('grant'), script_pubkey: '5220' }];
      }
      return [];
    });
    calls = rows.calls;
    db = Object.assign(rows, {
      transaction: async (work: (tx: RecordingDb) => Promise<unknown>) => {
        const before = [...chain];
        const undo = grants?.begin();
        try {
          return await work(rows);
        } catch (error) {
          chain = before;
          undo?.();
          throw error;
        }
      },
    }) as unknown as SyncDatabase;
    nodePort = await node.listen();
    client = new WaystoneNodeClient(nodePort, '/c', undefined, async () => MOCK_COOKIE);
  });

  afterEach(async () => {
    wake.stop();
    await node.close();
    await queue.close();
  });

  describe('of the shared mode', () => {
    let run: () => Promise<unknown>;
    let submit: WaystoneSubmitClient;
    /** The answer of the queue for a transaction the node refused. */
    const rejection = (txid: string) =>
      JSON.stringify({ txid, status: 'rejected', reason: 'bad-txns-inputs-missingorspent' });
    const triggered = async (times: number) => {
      for (let n = 0; n < 200 && trigger.mock.calls.length < times; n++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(trigger).toHaveBeenCalledTimes(times);
    };

    beforeEach(async () => {
      submit = new WaystoneSubmitClient(await queue.listen(), '/t', undefined, async () => MOCK_TOKEN);
      const job = waystoneSharedJob(db, client, submit, log, Date.now, null, false, AT_ONCE, wake);
      run = () => job.run();
      await run();
    });

    it('hands a payment on in the run its event starts, and logs one the interval found', async () => {
      pay(1);
      await run();
      expect(queue.submitted()).toEqual([payments[0].signed_tx]);
      expect(defects()).toEqual([]);
      // The notification of the second one is lost; neither the block nor the other payment announces it.
      store(2);
      mine();
      pay(3);
      await run();
      expect(queue.submitted()).toHaveLength(3);
      expect(defects()).toEqual([['payment']]);
    });

    describe('between two full runs', () => {
      let time: number;
      let short: () => Promise<unknown>;

      beforeEach(async () => {
        time = 0;
        const job = waystoneSharedJob(db, client, submit, log, Date.now, null, false, { clock: () => time }, wake);
        short = () => job.run();
        await short();
        node.calls.splice(0);
      });

      it('hands a new payment on, and reads no block and no output', async () => {
        pay(1);
        await short();
        await short();
        expect(queue.submitted()).toEqual([payments[0].signed_tx]);
        expect(queue.requests).toHaveLength(1);
        // The check of the node, twice, and the height stays the one of the stored outputs.
        expect(node.methods()).toEqual(Array(2).fill(['getblockchaininfo', 'getblockhash']).flat());
        expect(stored()).toEqual(['ok', null, null]);
        time += FULL_PAUSE_MS;
        await short();
        expect(stored()).toEqual(['ok', 100, null]);
        expect(defects()).toEqual([]);
      });

      it('reads a new block at once, with everything a full run does', async () => {
        register();
        mine();
        await short();
        expect(chain.at(-1)?.height).toBe(101);
        expect(node.methods()).toContain('scantxoutset');
        node.calls.splice(0);
        await short();
        expect(node.methods()).not.toContain('scantxoutset');
      });

      it('does everything again after the backoff when the full run failed', async () => {
        time += FULL_PAUSE_MS;
        node.chain = 'main';
        await short();
        node.chain = 'regtest';
        // Stored without an event, so only a full run scans for it.
        scripts = [SCRIPT];
        time += RETRY_MIN_MS / 2;
        await short();
        expect(node.methods()).not.toContain('scantxoutset');
        time += RETRY_MIN_MS / 2;
        await short();
        expect(node.methods()).toContain('scantxoutset');
      });

      it('keeps a refusal nobody announced over a short run below the tip a failed full run met', async () => {
        pay(1);
        await short();
        const { txid } = payments[0];
        queue.answer = (method) => (method === 'GET' ? { status: 200, body: rejection(txid) } : undefined);
        time += FULL_PAUSE_MS;
        await short();
        expect(payments).toEqual([]);
        mine();
        const { getblock } = node.handlers;
        node.handlers.getblock = () => {
          throw new MockRpcError('Block not available');
        };
        await short();
        node.handlers.getblock = getblock;
        await short();
        // Both blocks and refusals wait for the next full run.
        expect(chain.at(-1)?.height).toBe(100);
        expect(defects()).toEqual([]);
        // The block leaves again, so none came with the refusal.
        node.invalidate(101);
        time += RETRY_MIN_MS;
        await short();
        expect(defects()).toEqual([['rejection']]);
      });

      it('takes a block of a run that was rolled back for none that announced a refusal', async () => {
        register();
        pay(1);
        await short();
        const { txid } = payments[0];
        queue.answer = (method) => (method === 'GET' ? { status: 200, body: rejection(txid) } : undefined);
        time += FULL_PAUSE_MS;
        await short();
        expect(payments).toEqual([]);
        // The next run reads the block and fails at its last step.
        mine();
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = () => {
          throw new MockRpcError('Out of memory');
        };
        await short();
        expect(stored()?.[0]).toBe('unavailable');
        expect(chain.at(-1)?.height).toBe(100);
        node.handlers.scantxoutset = scantxoutset;
        // The block leaves the chain before any run has stored it.
        node.invalidate(101);
        time += RETRY_MIN_MS;
        await short();
        expect(defects()).toEqual([['rejection']]);
      });

      it('plans the full run for the end of the pause, not for the interval', async () => {
        const job = waystoneSharedJob(db, client, submit, log, Date.now, null, false, { fullPauseMs: 50 }, wake);
        await job.run();
        trigger.mockClear();
        await job.run();
        await triggered(1);
      });
    });

    // CONTRIBUTING.md, hard rule on events: no work has a timer as its first cause, the interval is the safety net.
    describe('with the interval and the timer of the next full run switched off', () => {
      const OTHER_SCRIPT = `5220${'bb'.repeat(32)}`;
      let time: number;
      /** The pauses after a run that failed; every longer timer is the safety net and never ends. */
      let backoff: ManualTimers;
      let settle: () => Promise<void>;
      let runs: number;
      const busy = () => {
        throw new MockRpcError('Scan already in progress');
      };
      const scans = () =>
        node.calls
          .splice(0)
          .filter((call) => call.method === 'scantxoutset')
          .map((call) => (call.params[1] as { desc: string }[]).map(({ desc }) => desc.slice(4, -1)));
      const unspent = (script: string, byte: string) => ({
        txid: byte.repeat(32),
        vout: 0,
        scriptPubKey: script,
        amount: 0.5,
        height: 90,
        coinbase: false,
      });
      /** The scripts of the outputs each statement stored. */
      const outputs = () =>
        calls.filter((call) => call.sql.includes('INSERT INTO "waystone_utxo"')).map((call) => call.params[3]);
      const retry = async () => {
        time += RETRY_MAX_MS;
        await backoff.fire();
        await settle();
      };

      /** The longer timers that were set: they never fire by themselves. */
      let waits: { callback: () => void; ms: number }[];

      /** A service that just started: it runs the job once, and then whenever something asks for it. */
      const startService = async (reserve: GrantReserve | null = null) => {
        wake.stop();
        let asked = true;
        backoff = new ManualTimers();
        waits = [];
        const timers = {
          setTimeout: (callback: () => void, ms: number) =>
            ms > RETRY_MAX_MS ? void waits.push({ callback, ms }) : backoff.setTimeout(callback, ms),
          clearTimeout: backoff.clearTimeout,
        };
        wake = new WaystoneWake(() => (asked = true), log, { timers });
        const bounds = { clock: () => time, scanPauseMs: 0, ...WIDE_LOOKS };
        const now = () => Date.now();
        const job = waystoneSharedJob(db, client, submit, log, now, reserve, reserve !== null, bounds, wake);
        settle = async () => {
          while (asked) {
            asked = false;
            runs += 1;
            await job.run().catch(() => undefined);
          }
        };
        await settle();
      };

      beforeEach(async () => {
        time = 0;
        runs = 0;
        node.unspents = [unspent(SCRIPT, 'aa'), unspent(OTHER_SCRIPT, 'bb')];
        scripts = [OTHER_SCRIPT];
        await startService();
        expect([scans(), outputs(), runs]).toEqual([[[OTHER_SCRIPT]], [[OTHER_SCRIPT]], 1]);
      });

      it('reads the outputs of exactly the new address in the run its registration starts', async () => {
        scripts = [OTHER_SCRIPT, SCRIPT];
        wake.work(`address:${SCRIPT}`);
        await settle();
        expect(scans()).toEqual([[SCRIPT]]);
        expect(outputs()).toEqual([[OTHER_SCRIPT], [SCRIPT]]);
        // The height stays the one of the other outputs, which were read at the same block.
        expect(stored()).toEqual(['ok', null, null]);
        // Done: the next event asks for nothing of it again, and a later full run takes it for known.
        wake.wake();
        await settle();
        expect([scans(), runs]).toEqual([[], 3]);
        time += FULL_PAUSE_MS;
        wake.wake();
        await settle();
        expect(defects()).toEqual([]);
      });

      it('asks the node for nothing when the announced address is none of this generation', async () => {
        wake.work(`address:${SCRIPT}`);
        await settle();
        expect([scans(), runs]).toEqual([[], 2]);
      });

      it('takes an address that is registered under a run with the next one', async () => {
        const { getblockchaininfo } = node.handlers;
        node.handlers.getblockchaininfo = (params) => {
          node.handlers.getblockchaininfo = getblockchaininfo;
          scripts = [OTHER_SCRIPT, SCRIPT];
          wake.work(`address:${SCRIPT}`);
          return getblockchaininfo(params);
        };
        wake.wake();
        await settle();
        expect(outputs().at(-1)).toEqual([SCRIPT]);
        expect(defects()).toEqual([]);
      });

      it('tries a new address again after the backoff while the node is busy', async () => {
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = busy;
        scripts = [OTHER_SCRIPT, SCRIPT];
        wake.work(`address:${SCRIPT}`);
        await settle();
        expect(outputs()).toHaveLength(1);
        node.handlers.scantxoutset = scantxoutset;
        scans();
        await retry();
        expect([scans(), outputs().at(-1)]).toEqual([[[SCRIPT]], [SCRIPT]]);
      });

      it('reads everything again at once when a new address is scanned at another block', async () => {
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = (params) => {
          node.handlers.scantxoutset = scantxoutset;
          node.mineTxids([]);
          return scantxoutset(params);
        };
        scripts = [OTHER_SCRIPT, SCRIPT];
        wake.work(`address:${SCRIPT}`);
        await settle();
        expect(scans()).toEqual([[SCRIPT], [OTHER_SCRIPT, SCRIPT]]);
        expect(chain.at(-1)?.height).toBe(101);
        expect(stored()).toEqual(['ok', 101, null]);
      });

      it.each([
        ['while the node can scan', false],
        ['while the node is busy with the scan of another caller', true],
      ])('reads every block up to the tip, run after run, %s', async (_case, isBusy) => {
        for (let n = 0; n < 2 * MAX_BLOCKS_PER_RUN + 1; n++) {
          node.mineTxids([]);
        }
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = isBusy ? busy : scantxoutset;
        wake.block(node.blockHash(node.height));
        await settle();
        expect(chain.at(-1)?.height).toBe(node.height);
        expect(runs).toBe(4);
        expect(defects()).toEqual([]);
        // The outputs the busy node left out come with the try after the backoff.
        node.handlers.scantxoutset = scantxoutset;
        if (isBusy) {
          expect(stored()).toEqual(['ok', null, null]);
          await retry();
        }
        expect(stored()).toEqual(['ok', node.height, null]);
      });

      it('reads the outputs of all addresses at once for a new one when the last full run had to leave them out', async () => {
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = busy;
        wake.block(node.mineTxids([]));
        await settle();
        node.handlers.scantxoutset = scantxoutset;
        scans();
        scripts = [OTHER_SCRIPT, SCRIPT];
        wake.work(`address:${SCRIPT}`);
        await settle();
        expect(scans()).toEqual([[OTHER_SCRIPT, SCRIPT]]);
        expect(stored()).toEqual(['ok', 101, null]);
      });

      it('finds what was stored while the listener was away, after its reconnect', async () => {
        scripts = [OTHER_SCRIPT, SCRIPT];
        store(1);
        wake.connected();
        await settle();
        expect(scans()).toEqual([[OTHER_SCRIPT, SCRIPT]]);
        expect(queue.entries.size).toBe(1);
        expect([defects(), runs]).toEqual([[], 2]);
      });

      it('finds what came while the service was down, after its restart', async () => {
        scripts = [OTHER_SCRIPT, SCRIPT];
        store(1);
        for (let n = 0; n <= MAX_BLOCKS_PER_RUN; n++) {
          node.mineTxids([]);
        }
        await startService();
        expect(scans().at(-1)).toEqual([OTHER_SCRIPT, SCRIPT]);
        expect(chain.at(-1)?.height).toBe(node.height);
        expect(stored()).toEqual(['ok', node.height, null]);
        expect(queue.entries.size).toBe(1);
        expect(defects()).toEqual([]);
      });

      it('hands a new payment on after the backoff although the queue has more payments than a run has slots', async () => {
        for (let n = 1; n <= SHARED_SUBMIT_BATCH; n++) {
          pay(n);
        }
        await settle();
        expect(queue.entries.size).toBe(SHARED_SUBMIT_BATCH);
        // No clear answer for the next one: it was asked for after all the others.
        queue.answer = () => ({ status: 400, body: '{"error":""}' });
        pay(SHARED_SUBMIT_BATCH + 1);
        await settle();
        queue.answer = undefined;
        await retry();
        expect(queue.entries.size).toBe(SHARED_SUBMIT_BATCH + 1);
        expect(defects()).toEqual([]);
      });

      it('hands a payment the queue has lost over again although the slots of the first submissions stay full', async () => {
        pay(1);
        await settle();
        const { txid } = payments[0];
        expect(queue.entries.has(txid)).toBe(true);
        const lookups = () => queue.requests.filter((request) => request.path.endsWith(txid)).length;
        queue.answer = (method) => (method === 'POST' ? { status: 400, body: '{"error":""}' } : undefined);
        for (let n = 2; n <= SHARED_SUBMIT_BATCH + 2; n++) {
          pay(n);
        }
        const earlier = runs;
        await settle();
        // Without a clear answer the next run waits for the backoff, also when every slot was used.
        expect(runs).toBe(earlier + 1);
        queue.forget();
        const before = lookups();
        // The next full run, without a block.
        time += FULL_PAUSE_MS;
        wake.wake();
        await settle();
        expect(lookups()).toBe(before + 1);
        // Its turn comes again with the same bytes, whatever becomes of the others.
        queue.answer = undefined;
        time += FULL_PAUSE_MS;
        wake.wake();
        await settle();
        expect(queue.entries.has(txid)).toBe(true);
      });

      describe('a submitted payment', () => {
        /** Stores payments the queue has, and lets the time of the next full run come. */
        const submitted = async (count: number) => {
          for (let n = 1; n <= count; n++) {
            pay(n);
          }
          await settle();
          expect(queue.entries.size).toBe(count);
          time += FULL_PAUSE_MS;
          scans();
        };
        const event = async () => {
          wake.wake();
          await settle();
        };

        it('the queue has lost is handed over again by the short run after a 503', async () => {
          await submitted(1);
          queue.forget();
          queue.answer = (method) => (method === 'POST' ? { status: 503, body: '{}' } : undefined);
          await event();
          expect(scans()).toEqual([[OTHER_SCRIPT]]);
          queue.answer = undefined;
          await retry();
          // That run was short: it read no outputs.
          expect(scans()).toEqual([]);
          expect(queue.entries.size).toBe(1);
          // Answered: the next short run asks for nothing.
          queue.requests.splice(0);
          await event();
          expect(queue.requests).toEqual([]);
        });

        it('the queue has lost is handed over again at the end of the Retry-After', async () => {
          await submitted(1);
          queue.forget();
          queue.answer = () => ({ status: 429, body: '{"error":"queue-full"}', headers: { 'retry-after': '4' } });
          await event();
          queue.answer = undefined;
          // Another event meanwhile keeps the end of the wait.
          await event();
          expect(queue.entries.size).toBe(0);
          const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 4_000);
          try {
            await retry();
          } finally {
            clock.mockRestore();
          }
          expect(queue.entries.size).toBe(1);
        });

        it('the queue has lost is handed over at the end of a wait that began without it', async () => {
          pay(1);
          await settle();
          queue.forget();
          queue.answer = () => ({ status: 429, body: '{"error":"queue-full"}', headers: { 'retry-after': '4' } });
          // A short run asks for the new payment alone; the full run comes during the wait.
          pay(2);
          await settle();
          time += FULL_PAUSE_MS;
          await event();
          queue.answer = undefined;
          const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 4_000);
          try {
            await retry();
          } finally {
            clock.mockRestore();
          }
          expect(queue.entries.size).toBe(2);
        });

        it('is asked for again with all others without a clear answer, also when they are more than a batch', async () => {
          const all = SHARED_SUBMIT_BATCH + 2;
          await submitted(all);
          queue.forget();
          queue.answer = (method) => (method === 'POST' ? { status: 400, body: '{"error":""}' } : undefined);
          await event();
          time += FULL_PAUSE_MS;
          await event();
          queue.answer = undefined;
          scans();
          await retry();
          expect(scans()).toEqual([]);
          expect(queue.entries.size).toBe(all);
        });

        it('is asked for with all others by the retry when the run of a block was rolled back', async () => {
          const all = SHARED_SUBMIT_BATCH + 2;
          await submitted(all);
          const { scantxoutset } = node.handlers;
          node.handlers.scantxoutset = () => {
            throw new MockRpcError('Out of memory');
          };
          wake.block(node.mineTxids([payments[9].txid]));
          await settle();
          expect(stored()?.[0]).toBe('unavailable');
          node.handlers.scantxoutset = scantxoutset;
          calls.splice(0);
          queue.requests.splice(0);
          await retry();
          const closed = calls.filter((call) => call.sql.includes(`"waystone_payment" SET "status" = 'confirmed'`));
          expect(closed.map((call) => call.params[0])).toContain(payments[9].id);
          expect(new Set(queue.requests.map((request) => request.path)).size).toBe(all);
        });

        it('is refused once the scan has caught up although its turn was in the run before', async () => {
          await submitted(SHARED_SUBMIT_BATCH + 2);
          const { txid } = payments[SHARED_SUBMIT_BATCH - 1];
          Object.assign(queue.entries.get(txid)!, { status: 'rejected', reason: 'bad-txns-inputs-missingorspent' });
          // The chain moves while its first new block is read, after the check of the tip, and the block leaves again.
          const { getblock } = node.handlers;
          let reads = 0;
          node.handlers.getblock = (params) => {
            const block = { ...(getblock(params) as object), previousblockhash: OTHER_100 };
            if (++reads === 2) {
              node.handlers.getblock = getblock;
              node.invalidate(101);
            }
            return block;
          };
          mine();
          await settle();
          expect(chain.at(-1)?.height).toBe(100);
          expect(log.messages('warn')).toContain('waystone shared chain moved during the scan');
          expect(payments.map((payment) => payment.txid)).not.toContain(txid);
          expect(payments).toHaveLength(SHARED_SUBMIT_BATCH + 1);
        });
      });

      describe('a pending grant', () => {
        const reserve = GrantReserve.fromHex('05'.repeat(32));
        const LOW = 'waystone grant reserve low: grants stay pending';
        const REFUSED = 'waystone grant refused by the block producer: failed, never paid again';
        let table: WaystoneGrantRows;

        /** The job with this many outputs of the reserve, and grants whose notifications came. */
        const start = async (reserveOutputs: number, pending: number) => {
          node.unspents = Array.from({ length: reserveOutputs }, (_, n) =>
            unspent(reserve.scriptPubKey, `c${n.toString(16)}`),
          );
          table = new WaystoneGrantRows((txHex, txid) => queue.txids.set(txHex, txid));
          grants = table;
          await startService(reserve);
          for (let n = 0; n < pending; n++) {
            table.add(uuid(`g${n}`), scriptOf(`g${n}`));
            wake.work(`grant:${uuid(`g${n}`)}`);
          }
        };
        const counts = () => [table.count('pending'), table.count('queued'), table.count('failed')];

        it('is signed and handed out after a block although the producer has refused one of the open ones', async () => {
          await start(GRANTS_OPEN + 2, GRANTS_OPEN + 1);
          await settle();
          expect(counts()).toEqual([1, GRANTS_OPEN, 0]);
          expect(queue.entries.size).toBe(GRANTS_OPEN);
          const [refused] = queue.entries.values();
          Object.assign(refused, { status: 'rejected', reason: 'bad-txns-inputs-missingorspent' });
          // The producer mines a block when it refuses one: the one event there is.
          wake.block(node.mineTxids([]));
          await settle();
          expect(counts()).toEqual([0, GRANTS_OPEN, 1]);
          expect(queue.entries.size).toBe(GRANTS_OPEN + 1);
          expect(log.messages('warn')).toEqual([REFUSED]);
        });

        it('is signed when the producer refuses an open one as it is handed over', async () => {
          await start(GRANTS_OPEN + 2, GRANTS_OPEN + 1);
          let posts = 0;
          queue.answer = (method) =>
            method === 'POST' && ++posts === GRANTS_OPEN
              ? { status: 400, body: '{"error":"not-a-transaction"}' }
              : undefined;
          await settle();
          expect(counts()).toEqual([0, GRANTS_OPEN, 1]);
          expect(queue.entries.size).toBe(GRANTS_OPEN);
          expect(log.messages('warn')).toEqual([REFUSED]);
        });

        it('is signed in the run that confirms an open one', async () => {
          await start(GRANTS_OPEN + 2, GRANTS_OPEN + 1);
          await settle();
          const [mined] = queue.entries.values();
          wake.block(node.mineTxids([mined.txid]));
          await settle();
          expect(counts()).toEqual([0, GRANTS_OPEN, 0]);
          expect(table.count('confirmed')).toBe(1);
          expect(log.messages('warn')).toEqual([]);
        });

        it('is signed from the reserve output a refused grant frees, although the reserve was too small before', async () => {
          await start(1, 2);
          let posts = 0;
          queue.answer = (method) =>
            method === 'POST' && ++posts === 1 ? { status: 400, body: '{"error":"not-a-transaction"}' } : undefined;
          await settle();
          expect(log.messages('warn')).toEqual([LOW, REFUSED]);
          expect(counts()).toEqual([0, 1, 1]);
          expect(queue.entries.size).toBe(1);
        });

        it('is signed after the backoff when the run that found the reserve too small for the next was rolled back', async () => {
          await start(1, 2);
          const { scantxoutset } = node.handlers;
          node.handlers.scantxoutset = (params) => {
            if ((params[1] as { desc: string }[]).some(({ desc }) => desc.includes(SCRIPT))) {
              throw new MockRpcError('Out of memory');
            }
            return scantxoutset(params);
          };
          register();
          await settle();
          // One was signed and the reserve was too small for the other; then the scan of the new address failed.
          expect(log.messages('warn')).toContain(LOW);
          expect(counts()).toEqual([2, 0, 0]);
          node.handlers.scantxoutset = scantxoutset;
          await retry();
          expect(counts()).toEqual([1, 1, 0]);
          expect(queue.entries.size).toBe(1);
        });

        it('is signed after the backoff when another process freed the reserve while it held the lock', async () => {
          await start(1, 2);
          await settle();
          expect(counts()).toEqual([1, 1, 0]);
          lockHeld = true;
          wake.wake();
          await settle();
          table.rows[0].status = 'failed';
          lockHeld = false;
          await retry();
          expect(counts()).toEqual([0, 1, 1]);
        });

        it('that is the tenth of twelve handed out is confirmed by the retry when the run of its block was rolled back', async () => {
          await start(GRANTS_OPEN + 4, GRANTS_OPEN + 2);
          await settle();
          // The first ten are older than an hour, so two more are signed.
          table.rows.forEach((row) => row.signedAt && (row.signedAt -= 3_600_000));
          wake.wake();
          await settle();
          expect(counts()).toEqual([0, 12, 0]);
          expect(queue.entries.size).toBe(12);
          const { scantxoutset } = node.handlers;
          node.handlers.scantxoutset = (params) => {
            if ((params[1] as { desc: string }[]).some(({ desc }) => desc.includes(OTHER_SCRIPT))) {
              throw new MockRpcError('Out of memory');
            }
            return scantxoutset(params);
          };
          const tenth = table.rows[9];
          wake.block(node.mineTxids([tenth.txid as string]));
          await settle();
          expect(counts()).toEqual([0, 12, 0]);
          node.handlers.scantxoutset = scantxoutset;
          queue.requests.splice(0);
          await retry();
          expect(table.rows[9].status).toBe('confirmed');
          expect(counts()).toEqual([0, 11, 0]);
          // The queue was asked for every other one after the block.
          expect(new Set(queue.requests.map((request) => request.path)).size).toBe(11);
        });

        it('waits for the end of the hour of the oldest open one when no block comes, not for the interval', async () => {
          await start(GRANTS_OPEN + 2, GRANTS_OPEN + 1);
          await settle();
          time += FULL_PAUSE_MS;
          wake.wake();
          await settle();
          expect(counts()).toEqual([1, GRANTS_OPEN, 0]);
          const wait = waits.at(-1)!;
          expect(wait.ms).toBeGreaterThan(3_590_000);
          expect(wait.ms).toBeLessThanOrEqual(3_600_000);
          table.rows[0].signedAt! -= 3_600_000;
          wait.callback();
          await settle();
          // The old one stays with the producer.
          expect(counts()).toEqual([0, GRANTS_OPEN + 1, 0]);
          expect(defects()).toEqual([]);
        });
      });
    });

    it('logs a block no event announced, and starts again while the scan is behind the node', async () => {
      node.mineTxids([]);
      await run();
      expect(defects()).toEqual([['block']]);
      expect(trigger).not.toHaveBeenCalled();
      for (let n = 0; n <= MAX_BLOCKS_PER_RUN; n++) {
        node.mineTxids([]);
      }
      // The event of the tip announces the blocks below it, also those the second run reads.
      wake.block(node.blockHash(node.height));
      await run();
      expect(trigger).toHaveBeenCalledTimes(2);
      await run();
      expect(chain.at(-1)?.height).toBe(node.height);
      expect(trigger).toHaveBeenCalledTimes(2);
      expect(defects()).toHaveLength(1);
    });

    it('starts again when more new payments than slots may wait, once', async () => {
      for (let n = 1; n <= SHARED_SUBMIT_BATCH + 1; n++) {
        pay(n);
      }
      trigger.mockClear();
      await run();
      expect(queue.submitted()).toHaveLength(SHARED_SUBMIT_BATCH);
      expect(trigger).toHaveBeenCalledTimes(1);
      await run();
      expect(queue.submitted()).toHaveLength(SHARED_SUBMIT_BATCH + 1);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(defects()).toEqual([]);
    });

    it('asks the queue after a block for every payment it has, else only for those of its slots', async () => {
      const all = SHARED_SUBMIT_BATCH + 2;
      for (let n = 1; n <= all; n++) {
        pay(n);
      }
      await run();
      await run();
      expect(queue.entries.size).toBe(all);
      const lookups = () => queue.requests.splice(0).filter((request) => request.method === 'GET').length;
      lookups();
      mine();
      await run();
      expect(lookups()).toBe(all);
      await run();
      expect(lookups()).toBe(SHARED_SUBMIT_BATCH);
      // The queue has no time at the block: the run after its wait asks for all.
      queue.answer = () => ({ status: 429, body: '{"error":"rate-limited"}', headers: { 'retry-after': '1' } });
      mine();
      const before = trigger.mock.calls.length;
      await run();
      queue.answer = undefined;
      lookups();
      await triggered(before + 1);
      await run();
      expect(lookups()).toBe(all);
      expect(defects()).toEqual([]);
    });

    it('asks the queue for every payment after a block another process has stored', async () => {
      const all = SHARED_SUBMIT_BATCH + 2;
      for (let n = 1; n <= all; n++) {
        pay(n);
      }
      await run();
      await run();
      expect(queue.entries.size).toBe(all);
      const hash = mine();
      chain.push({ height: 101, hash });
      queue.requests.splice(0);
      await run();
      expect(queue.requests).toHaveLength(all);
      await run();
      expect(queue.requests).toHaveLength(all + SHARED_SUBMIT_BATCH);
    });

    it('goes on after a 429 with the payments the queue did not answer for since the block', async () => {
      const all = 2 * SHARED_SUBMIT_BATCH + 5;
      for (let n = 1; n <= all; n++) {
        pay(n);
      }
      for (let n = 0; n < 3; n++) {
        await run();
      }
      expect(queue.entries.size).toBe(all);
      mine();
      // The queue answers for fewer payments a second than there are.
      const answered: string[] = [];
      let left = 0;
      queue.answer = (_method, path) => {
        if (left === 0) {
          return { status: 429, body: '{"error":"rate-limited"}', headers: { 'retry-after': '1' } };
        }
        left--;
        answered.push(path);
        return undefined;
      };
      for (let n = 0; n < 3; n++) {
        left = SHARED_SUBMIT_BATCH;
        const before = trigger.mock.calls.length;
        await run();
        if (n < 2) {
          await triggered(before + 1);
        }
      }
      expect(answered).toHaveLength(all);
      expect(new Set(answered).size).toBe(all);
      // All asked: the next run is one of the slots again.
      left = all;
      await run();
      expect(answered).toHaveLength(all + SHARED_SUBMIT_BATCH);
      expect(defects()).toEqual([]);
    });

    it('writes the height of the node in the transaction of its outputs, as the last statement', async () => {
      scripts = [SCRIPT];
      node.unspents = [
        { txid: 'aa'.repeat(32), vout: 0, scriptPubKey: SCRIPT, amount: 0.5, height: 90, coinbase: false },
      ];
      const statements: string[] = [];
      const recording = Object.assign(new RecordingDb(() => []), {
        transaction: async (work: (tx: SyncDatabase) => Promise<unknown>) => {
          const query = (sql: string, params: unknown[]) => {
            statements.push(sql);
            return db.query(sql, params);
          };
          const result = await work({ query } as unknown as SyncDatabase);
          statements.push('COMMIT');
          return result;
        },
      }) as unknown as SyncDatabase;
      await waystoneSharedJob(recording, client, submit, log).run();
      const [outputs, height, commit] = statements.slice(-3);
      expect(outputs).toContain('INSERT INTO "waystone_utxo"');
      expect(height).toContain('INSERT INTO "waystone_node_state"');
      expect(commit).toBe('COMMIT');
    });

    it('stores the height the outputs were scanned at, not the one of a longer chain the run started with', async () => {
      expect(stored()).toEqual(['ok', 100, null]);
      scripts = [SCRIPT];
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = (params) => {
        node.invalidate(99);
        return scan(params);
      };
      await run();
      // The height is believed by the header of that block.
      expect(node.calls.slice(-2).map((call) => [call.method, call.params[0]])).toEqual([
        ['scantxoutset', 'start'],
        ['getblock', node.blockHash(98)],
      ]);
      expect(stored()).toEqual(['ok', 98, null]);
    });

    describe('when the tip is another block for a moment, between two calls of the watch', () => {
      /** The outputs of the run after this are read at a block the blocks of the run do not hold. */
      const otherTip = (withAddress: boolean) => {
        const { scantxoutset, getblockchaininfo } = node.handlers;
        if (withAddress) {
          node.handlers.scantxoutset = () => ({ success: true, height: 101, bestblock: OTHER, ...scanOf([]) });
        } else {
          let asked = 0;
          node.handlers.getblockchaininfo = (params) => ({
            ...(getblockchaininfo(params) as object),
            ...(asked++ === 0 ? {} : { blocks: 101, bestblockhash: OTHER }),
          });
        }
        return () => Object.assign(node.handlers, { scantxoutset, getblockchaininfo });
      };

      it.each([
        ['with a live address', true],
        ['without one', false],
      ])('starts the next run at once, which stores the outputs again, and logs it (%s)', async (_case, address) => {
        if (address) {
          register();
          await run();
        }
        trigger.mockClear();
        const back = otherTip(address);
        await run();
        expect(chain.at(-1)).toEqual({ height: 100, hash: node.blockHash(100) });
        expect(stored()).toEqual(['ok', 101, null]);
        expect(trigger).toHaveBeenCalledTimes(1);
        // Its event may still be on the way, so the next run judges it.
        expect(defects()).toEqual([]);
        back();
        await run();
        expect(stored()).toEqual(['ok', 100, null]);
        expect(defects()).toEqual([['block']]);
        await run();
        expect(defects()).toHaveLength(1);
        expect(trigger).toHaveBeenCalledTimes(1);
      });

      it('starts the next run at once also when the block was announced, and logs nothing', async () => {
        const back = otherTip(false);
        wake.block(OTHER);
        await run();
        expect(trigger).toHaveBeenCalledTimes(2);
        back();
        await run();
        expect(stored()).toEqual(['ok', 100, null]);
        expect(trigger).toHaveBeenCalledTimes(2);
        expect(defects()).toEqual([]);
      });

      it('signs no grant from outputs of the other block', async () => {
        grantsSigned = 0;
        const reserve = GrantReserve.fromHex('05'.repeat(32));
        const job = waystoneSharedJob(db, client, submit, log, Date.now, reserve, true, AT_ONCE, wake);
        const low = 'waystone grant reserve low: grants stay pending';
        const back = otherTip(true);
        wake.work(`grant:${uuid('grant')}`);
        trigger.mockClear();
        await job.run();
        expect(node.methods()).toContain('scantxoutset');
        expect(log.messages()).toEqual([]);
        expect(trigger).toHaveBeenCalledTimes(1);
        back();
        await job.run();
        expect(log.messages()).toEqual([low, DEFECT]);
      });

      it('finds and logs a block that left the chain unseen, also one of the same height', async () => {
        const other = mine();
        await run();
        expect(chain.at(-1)).toEqual({ height: 101, hash: other });
        node.invalidate(101);
        const replaced = node.mineTxids([]);
        await run();
        expect(chain.at(-1)).toEqual({ height: 101, hash: replaced });
        node.invalidate(101);
        await run();
        expect(chain.at(-1)).toEqual({ height: 100, hash: node.blockHash(100) });
        expect(stored()).toEqual(['ok', 100, null]);
        expect(defects()).toEqual([['block'], ['block']]);
      });
    });

    describe('when an answer contradicts the blocks the node named before', () => {
      const { scriptPubKey } = GrantReserve.fromHex('05'.repeat(32));
      const written = () => calls.filter((call) => /^(INSERT|UPDATE|DELETE)/.test(call.sql.trim()));
      /** Nothing of the run is left: no block, output or grant, and the node is unavailable. */
      const refused = (from: number, reason: string) => {
        expect(stored()).toEqual(['unavailable', null, reason]);
        expect(chain).toEqual([{ height: 100, hash: node.blockHash(100) }]);
        const tables = /waystone_(utxo|grant|incoming|payment)"/;
        const kept = written().slice(from);
        expect(kept.filter((call) => tables.test(call.sql) && !call.sql.includes("'failed'"))).toEqual([]);
      };
      const twice = (hash: string) => `the node names the block ${hash} at two heights`;

      it.each([
        ['higher', 150],
        ['lower', 99],
      ])('refuses a scan at the scanned block with a %s height', async (_case, height) => {
        register();
        const scan = node.handlers.scantxoutset;
        node.handlers.scantxoutset = (params) => ({ ...(scan(params) as object), height });
        const before = written().length;
        await run();
        refused(before, twice(node.blockHash(100)));
      });

      it('signs no grant from a coinbase output a higher height makes look mature', async () => {
        grantsSigned = 0;
        node.unspents = [
          { txid: 'aa'.repeat(32), vout: 0, scriptPubKey, amount: 50, height: 2, coinbase: true },
          { txid: 'bb'.repeat(32), vout: 0, scriptPubKey, amount: 40, height: 1, coinbase: true },
        ];
        const reserve = GrantReserve.fromHex('05'.repeat(32));
        const job = waystoneSharedJob(db, client, submit, log, Date.now, reserve, true, AT_ONCE, wake);
        const signed = () => written().filter((call) => call.sql.includes('waystone_grant_input'));
        const scan = node.handlers.scantxoutset;
        const answer = (more: object, coin: object) => {
          node.handlers.scantxoutset = (params) => {
            const { unspents, ...rest } = scan(params) as { unspents: { amount: number }[] };
            return { ...rest, ...more, ...scanOf([{ ...unspents[0], ...coin }, unspents[1]]) };
          };
        };
        const another = `the output ${'aa'.repeat(32)}:0 is another one in its block`;
        for (const [more, coin, reason] of [
          [{ height: 101 }, {}, twice(node.blockHash(100))],
          [{}, { coinbase: false }, another],
          [{}, { amount: 60, height: 3, blockhash: node.blockHash(3), coinbase: false }, another],
        ] as const) {
          answer(more, coin);
          const before = written().length;
          await job.run();
          refused(before, reason);
          expect(signed()).toEqual([]);
        }
        // As the node has them only the second one is mature, and it is the one that is spent.
        node.handlers.scantxoutset = scan;
        await expect(job.run()).rejects.toThrow();
        expect(node.calls.slice(-4)).toEqual([
          { method: 'getblock', params: [node.blockHash(1), 2] },
          { method: 'getblockhash', params: [1] },
          // The best chain the node was asked for is the one of the scan.
          { method: 'getblockhash', params: [100] },
          // The look at the tip before the signature.
          { method: 'getblockchaininfo', params: [] },
        ]);
      });

      it('rolls no block back for a known tip at a lower height', async () => {
        mine();
        await run();
        const { getblockchaininfo } = node.handlers;
        node.handlers.getblockchaininfo = (params) => ({ ...(getblockchaininfo(params) as object), blocks: 100 });
        const before = [...chain];
        await run();
        expect(stored()).toEqual(['unavailable', null, twice(node.blockHash(101))]);
        expect(chain).toEqual(before);
      });

      it('stores no output of another block, height or amount than its block has', async () => {
        register();
        node.unspents = [
          { txid: 'aa'.repeat(32), vout: 1, scriptPubKey: SCRIPT, amount: 0.5, height: 90, coinbase: false },
        ];
        const scan = node.handlers.scantxoutset;
        for (const wrong of [{ amount: 5 }, { vout: 0 }, { vout: 9 }, { coinbase: true }, { txid: 'cc'.repeat(32) }]) {
          node.handlers.scantxoutset = (params) => {
            const answer = scan(params) as { unspents: { amount: number }[] };
            return { ...answer, ...scanOf(answer.unspents.map((unspent) => ({ ...unspent, ...wrong }))) };
          };
          const before = written().length;
          await run();
          refused(before, expect.stringMatching(/^the output .* is another one in its block$/) as unknown as string);
        }
        node.handlers.scantxoutset = scan;
        await run();
        expect(stored()).toEqual(['ok', 100, null]);
      });

      it('stores no output of the chain that left, although it was proven there before the fork', async () => {
        register();
        node.unspents = [
          { txid: 'aa'.repeat(32), vout: 0, scriptPubKey: SCRIPT, amount: 0.5, height: 90, coinbase: false },
        ];
        await run();
        expect(stored()).toEqual(['ok', 100, null]);
        const left = node.blockHash(90);
        node.invalidate(90);
        Array.from({ length: 12 }, () => node.mineTxids([]));
        const scan = node.handlers.scantxoutset;
        // The node still names the output with its old block.
        node.handlers.scantxoutset = (params) => {
          const answer = scan(params) as { unspents: object[] };
          return { ...answer, unspents: answer.unspents.map((unspent) => ({ ...unspent, blockhash: left })) };
        };
        const scanned = [...chain];
        const before = written().length;
        await run();
        const reason = `the output ${'aa'.repeat(32)}:0 is in no block of the best chain`;
        expect(stored()).toEqual(['unavailable', null, reason]);
        expect(chain).toEqual(scanned);
        expect(written().slice(before)).not.toContainEqual(
          expect.objectContaining({ sql: expect.stringContaining('"waystone_utxo"') }),
        );
        node.handlers.scantxoutset = scan;
        await run();
        expect(stored()).toEqual(['ok', 101, null]);
      });

      it.each<[string, () => void]>([
        [
          'a block with fewer transactions than it counts',
          () => {
            const { getblock } = node.handlers;
            node.handlers.getblock = (params) => {
              const block = getblock(params) as { height: number; tx: unknown[] };
              return block.height === 101 ? { ...block, tx: block.tx.slice(0, 1) } : block;
            };
          },
        ],
        [
          'a scan with fewer outputs than its total',
          () => {
            const { scantxoutset } = node.handlers;
            node.handlers.scantxoutset = (params) => ({ ...(scantxoutset(params) as object), unspents: [] });
          },
        ],
      ])('moves no block and erases no output after %s', async (_case, shorten) => {
        register();
        node.unspents = [
          { txid: 'aa'.repeat(32), vout: 0, scriptPubKey: SCRIPT, amount: 0.5, height: 90, coinbase: false },
        ];
        await run();
        wake.block(node.mineTxids(['payment']));
        const right = { ...node.handlers };
        shorten();
        const scanned = [...chain];
        const before = written().length;
        await run();
        expect(stored()).toEqual(['unavailable', null, expect.stringContaining('with a malformed result')]);
        expect(chain).toEqual(scanned);
        expect(written().slice(before)).not.toContainEqual(
          expect.objectContaining({ sql: expect.stringContaining('"waystone_utxo"') }),
        );
        Object.assign(node.handlers, right);
        await run();
        expect(stored()).toEqual(['ok', 101, null]);
        expect(chain.at(-1)).toEqual({ height: 101, hash: node.blockHash(101) });
      });
    });

    it('takes no refusal for final when another block came to the height of the tip it started with', async () => {
      pay(1);
      await run();
      mine();
      const { txid } = payments[0];
      queue.answer = (method) => (method === 'GET' ? { status: 200, body: rejection(txid) } : undefined);
      const { getblockchaininfo } = node.handlers;
      node.handlers.getblockchaininfo = (params) => {
        const info = getblockchaininfo(params);
        node.handlers.getblockchaininfo = getblockchaininfo;
        node.invalidate(101);
        wake.block(node.mineTxids([]));
        return info;
      };
      trigger.mockClear();
      await run();
      expect(chain.at(-1)).toEqual({ height: 101, hash: node.blockHash(101) });
      expect(payments).toHaveLength(1);
      // The block and the run itself ask for one run together.
      expect(trigger).toHaveBeenCalledTimes(1);
      await run();
      expect(payments).toEqual([]);
    });

    it('starts the next run at once when the chain moved at the first block it reads', async () => {
      node.mineTxids([]);
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => ({ ...(getblock(params) as object), previousblockhash: OTHER_100 });
      await run();
      expect(log.messages('warn')).toEqual(['waystone shared chain moved during the scan']);
      expect(trigger).toHaveBeenCalledTimes(1);
      node.handlers.getblock = getblock;
      await run();
      expect(chain.at(-1)?.height).toBe(101);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(defects()).toEqual([['block']]);
    });

    it('tries again soon after an error answer in the run, such as a chain that became shorter', async () => {
      node.mineTxids([]);
      const { getblockhash } = node.handlers;
      node.handlers.getblockhash = (params) => {
        if (params[0] === 101) {
          throw new MockRpcError('Block height out of range');
        }
        return getblockhash(params);
      };
      await run();
      expect(stored()).toEqual(['unavailable', null, 'Block height out of range']);
      await pollUntil(() => trigger.mock.calls.length === 1);
      node.handlers.getblockhash = getblockhash;
      await run();
      expect(stored()).toEqual(['ok', 101, null]);
      expect(defects()).toEqual([['block']]);
    });

    it('takes a block without its parent for an error answer, and pauses before the next run', async () => {
      node.mineTxids([]);
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => ({ ...(getblock(params) as object), previousblockhash: undefined });
      await run();
      expect(stored()).toEqual(['unavailable', null, 'the node answered getblock with a malformed result']);
      expect(trigger).not.toHaveBeenCalled();
      await pollUntil(() => trigger.mock.calls.length === 1);
      node.handlers.getblock = getblock;
      await run();
      expect(stored()).toEqual(['ok', 101, null]);
    });

    it.each<[string, () => unknown[], string[]]>([
      ['another process holds the lock', () => [{ locked: false }], []],
      [
        'the database fails',
        () => {
          throw new Error('database gone');
        },
        // The run was a full one: its missed scan is recorded, in a transaction of its own.
        ['statement_timeout', 'INSERT INTO "sync_job_state"'],
      ],
    ])('tries again soon when %s, and keeps the event', async (_case, answer, recorded) => {
      pay(1);
      // The first statement of a run, after the bound on it, takes the lock.
      const original = db.query.bind(db);
      const query = jest
        .spyOn(db, 'query')
        .mockImplementation(async (sql, params) =>
          sql.includes('pg_try_advisory_xact_lock') ? (answer() as never[]) : original(sql, params),
        );
      await run().catch(() => undefined);
      expect(query.mock.calls.map(([sql]) => sql)).toEqual([
        expect.stringContaining('statement_timeout'),
        expect.stringContaining('pg_try_advisory_xact_lock'),
        ...recorded.map((sql) => expect.stringContaining(sql)),
      ]);
      query.mockRestore();
      expect(queue.submitted()).toEqual([]);
      await pollUntil(() => trigger.mock.calls.length === 2);
      await run();
      expect(queue.submitted()).toHaveLength(1);
      expect(defects()).toEqual([]);
    });

    it('tries again soon after an unreachable queue, and keeps the event', async () => {
      queue.answer = () => ({ status: 503, body: '{}' });
      pay(1);
      await run();
      expect(log.messages('warn')).toEqual(['waystone submission queue unavailable: payments stay queued']);
      expect(stored()).toEqual(['ok', 100, null]);
      await pollUntil(() => trigger.mock.calls.length === 2);
      queue.answer = undefined;
      await run();
      expect(queue.entries.size).toBe(1);
      expect(defects()).toEqual([]);
    });

    it.each<[string, (txid: string) => { status: number; body: string }]>([
      ['a 400 with an empty error', () => ({ status: 400, body: '{"error":""}' })],
      [
        'a rejection without a reason',
        (txid) => ({ status: 202, body: JSON.stringify({ txid, status: 'rejected', reason: '' }) }),
      ],
    ])('keeps a payment queued after %s, hands on the others, and tries it again soon', async (_case, answer) => {
      pay(1);
      pay(2);
      let asked = 0;
      queue.answer = () => (asked++ === 0 ? answer(payments[0].txid) : undefined);
      await run();
      expect(payments).toHaveLength(2);
      expect([...queue.entries.keys()]).toEqual([payments[1].txid]);
      expect(log.entries.map((entry) => [entry.message, entry.fields.payment])).toEqual([
        ['waystone submission queue gave no clear answer: stays queued', payments[0].id],
      ]);
      await pollUntil(() => trigger.mock.calls.length === 2);
      await run();
      expect(queue.entries.size).toBe(2);
      expect(defects()).toEqual([]);
    });

    it.each<[string, number, () => void]>([
      [
        'the block above the fork is on another one',
        101,
        () => {
          const { getblock } = node.handlers;
          node.handlers.getblock = (params) => ({
            ...(getblock(params) as object),
            ...(params[0] === node.blockHash(101) ? { previousblockhash: OTHER_100 } : {}),
          });
        },
      ],
      [
        'no scanned block is left and the tip is not on the best chain',
        100,
        () => {
          const { getblockhash } = node.handlers;
          node.handlers.getblockhash = (params) => (params[0] === node.height ? OTHER : getblockhash(params));
        },
      ],
    ])('rolls nothing back when %s, and does it once the answers agree', async (_case, from, contradict) => {
      const lost = mine();
      await run();
      const before = [...chain];
      node.invalidate(from);
      mine();
      mine();
      const right = { ...node.handlers };
      contradict();
      await run();
      const reason = 'the node names blocks that are not one chain above the scanned ones';
      expect(stored()).toEqual(['unavailable', null, reason]);
      expect(chain).toEqual(before);
      Object.assign(node.handlers, right);
      await run();
      expect(stored()?.[0]).toBe('ok');
      expect(chain.map((block) => block.hash)).not.toContain(lost);
    });

    describe('while the queue is down', () => {
      const down = () => ({ status: 503, body: '{}' });
      /** The queue answers again, and has rejected the payment. */
      const rejects = (id: string) => {
        const { txid } = payments.find((payment) => payment.id === id)!;
        queue.answer = (method, path) =>
          method === 'GET' && path.endsWith(txid) ? { status: 200, body: rejection(txid) } : undefined;
      };

      it('logs a block no event announced, once', async () => {
        queue.answer = down;
        pay(1);
        await run();
        expect(defects()).toEqual([]);
        node.mineTxids([]);
        await run();
        expect(defects()).toEqual([['block']]);
        await run();
        await run();
        expect(defects()).toHaveLength(1);
      });

      it('logs a rejection no event announced, once the queue answers again', async () => {
        pay(1);
        await run();
        queue.answer = down;
        pay(2);
        await run();
        rejects(uuid('1'));
        await run();
        expect(payments.map((payment) => payment.id)).toEqual([uuid('2')]);
        // The producer mines a block when it refuses one, so the next run knows whether the refusal had an event.
        expect(defects()).toEqual([]);
        await run();
        expect(defects()).toEqual([['rejection']]);
      });

      it('takes a rejection for announced by the block the queue could not be asked about', async () => {
        pay(1);
        await run();
        mine();
        queue.answer = down;
        await run();
        await run();
        rejects(uuid('1'));
        await run();
        expect(payments).toEqual([]);
        await run();
        expect(defects()).toEqual([]);
      });

      it('takes a rejection for announced by the block that comes with it', async () => {
        pay(1);
        await run();
        rejects(uuid('1'));
        await run();
        expect(payments).toEqual([]);
        mine();
        await run();
        await run();
        expect(defects()).toEqual([]);
      });
    });

    it('logs a block no event announced in the run at the end of the Retry-After', async () => {
      queue.answer = () => ({ status: 429, body: '{"error":"queue-full"}', headers: { 'retry-after': '1' } });
      pay(1);
      await run();
      queue.answer = undefined;
      node.mineTxids([]);
      await triggered(2);
      await run();
      expect(queue.entries.size).toBe(1);
      expect(defects()).toEqual([['block']]);
    });

    it.each([
      ['rejects', 202],
      ['refuses', 400],
    ])('logs a payment the queue forgot and %s when it is handed over again', async (_case, status) => {
      pay(1);
      await run();
      const { txid } = payments[0];
      queue.answer = (method) =>
        method === 'GET'
          ? { status: 404, body: '{}' }
          : { status, body: status === 400 ? '{"error":"too-large"}' : rejection(txid) };
      await run();
      expect(payments).toEqual([]);
      await run();
      expect(defects()).toEqual([['rejection']]);
      // A payment refused at its first submission is announced by its own event.
      queue.answer = () => ({ status: 400, body: '{"error":"not-a-transaction"}' });
      pay(2);
      await run();
      expect(payments).toEqual([]);
      await run();
      expect(defects()).toHaveLength(1);
    });

    it('starts a run at the end of the Retry-After of the queue, not only with the interval', async () => {
      queue.answer = () => ({ status: 429, body: '{"error":"queue-full"}', headers: { 'retry-after': '1' } });
      pay(1);
      await run();
      queue.answer = undefined;
      // Another event meanwhile: the run asks nothing of the queue and keeps the end of the wait.
      wake.wake();
      await run();
      expect(queue.entries.size).toBe(0);
      await triggered(3);
      await run();
      expect(queue.entries.size).toBe(1);
      expect(defects()).toEqual([]);
    });

    it('starts a run when the hourly bound of the grants has room again', async () => {
      const reserve = GrantReserve.fromHex('05'.repeat(32));
      await waystoneSharedJob(db, client, submit, log, Date.now, reserve, true, AT_ONCE, wake).run();
      expect(log.messages('warn')).toContain('waystone grant hourly budget used: grants stay pending');
      await triggered(1);
    });

    it('keeps the event of a run without a node for the run that gets through', async () => {
      node.chain = 'main';
      pay(1);
      await run();
      node.chain = 'regtest';
      await run();
      expect(queue.submitted()).toHaveLength(1);
      expect(defects()).toEqual([]);
    });
  });

  it('of the isolated mode: works a payment off at its event, and takes its own blocks for no news', async () => {
    const job = waystoneJob(waystoneTransactions(db), client, log, wake);
    await job.run();
    pay(1);
    await job.run();
    expect(node.methods()).toContain('generateblock');
    payments = [];
    await job.run();
    expect(defects()).toEqual([]);
    store(2);
    node.mineTxids([]);
    await job.run();
    expect(defects()).toEqual([['block', 'payment']]);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  describe('of the isolated mode', () => {
    let run: () => Promise<unknown>;

    beforeEach(async () => {
      const job = waystoneJob(waystoneTransactions(db), client, log, wake);
      run = () => job.run();
      await run();
    });

    it('writes everything of a run in one transaction, its outputs and then their height last', async () => {
      scripts = [SCRIPT];
      node.unspents = [
        { txid: 'aa'.repeat(32), vout: 0, scriptPubKey: SCRIPT, amount: 0.5, height: 90, coinbase: false },
      ];
      const transactions: string[][] = [];
      const recording = {
        transaction: (work: (tx: SyncDatabase) => Promise<unknown>) => {
          const statements: string[] = [];
          transactions.push(statements);
          const query = (sql: string, params: unknown[]) => {
            statements.push(sql);
            return db.query(sql, params);
          };
          return work({ query } as unknown as SyncDatabase);
        },
      } as unknown as SyncDatabase;
      pay(1);
      await waystoneJob(waystoneTransactions(recording), client, log).run();
      // The second one only keeps the place of the event path, which the first one does not wait for.
      const [first, ...others] = transactions.map((all) => all.filter((sql) => !sql.includes('statement_timeout')));
      expect(others).toEqual([[expect.stringContaining('SET "linked_hash"')]]);
      expect(first[0]).toContain('pg_try_advisory_xact_lock');
      expect(first.slice(-2)).toEqual([
        expect.stringContaining('INSERT INTO "waystone_utxo"'),
        expect.stringContaining('INSERT INTO "waystone_node_state"'),
      ]);
      expect(first).toContainEqual(expect.stringContaining(`"status" = 'confirmed', "block_hash"`));
    });

    it('logs a block replaced by another of the same height, and the way back to a block it left', async () => {
      const first = node.handlers.getblockchaininfo;
      node.invalidate(100);
      node.mineTxids([]);
      await run();
      expect(defects()).toEqual([['block']]);
      await run();
      expect(defects()).toHaveLength(1);
      node.handlers.getblockchaininfo = (params) => ({ ...(first(params) as object), bestblockhash: OTHER_100 });
      await run();
      node.handlers.getblockchaininfo = first;
      await run();
      expect(defects()).toEqual([['block'], ['block'], ['block']]);
    });

    it('starts the next run at once when the outputs were read at another block than the one it ends with', async () => {
      register();
      await run();
      const { scantxoutset } = node.handlers;
      node.handlers.scantxoutset = () => ({ success: true, height: 101, bestblock: OTHER, ...scanOf([]) });
      trigger.mockClear();
      await run();
      expect([defects(), trigger.mock.calls.length]).toEqual([[], 1]);
      node.handlers.scantxoutset = scantxoutset;
      await run();
      expect([defects(), trigger.mock.calls.length]).toEqual([[['block']], 1]);
      expect(stored()).toEqual(['ok', 100, null]);
    });

    it.each([
      ['with a live address', true, 1],
      ['without one', false, 0],
    ])('logs a block the run did not mine that comes under it, once (%s)', async (_case, address, started) => {
      if (address) {
        register();
        await run();
      }
      trigger.mockClear();
      const { getblockchaininfo } = node.handlers;
      let asked = 0;
      node.handlers.getblockchaininfo = (params) => {
        // The second call is the one at the end of the run.
        if (++asked === 2) {
          node.mineTxids([]);
        }
        return getblockchaininfo(params);
      };
      await run();
      expect(defects()).toEqual([]);
      // The outputs were read before the block came, so their height is stored with them.
      expect(stored()).toEqual(['ok', address ? 100 : 101, null]);
      expect(trigger).toHaveBeenCalledTimes(started);
      await run();
      expect(defects()).toEqual([['block']]);
      await run();
      expect(defects()).toHaveLength(1);
    });

    it.each<[string, () => void, string[][]]>([
      ['is announced by a block mined on it', () => undefined, []],
      ['is not announced by one of its height on another parent', () => node.invalidate(100), [['block']]],
    ])('a block that comes under a run %s', async (_case, reorg, found) => {
      const { getblockchaininfo } = node.handlers;
      let asked = 0;
      node.handlers.getblockchaininfo = (params) => {
        if (++asked === 2) {
          node.mineTxids([]);
        }
        return getblockchaininfo(params);
      };
      await run();
      reorg();
      // Only the block of the tip is announced.
      node.mineTxids([]);
      if (node.height === 100) {
        node.mineTxids([]);
      }
      wake.block(node.blockHash(node.height));
      await run();
      expect(defects()).toEqual(found);
      await run();
      expect(defects()).toEqual(found);
    });

    it.each<[string, boolean, string[][]]>([
      ['takes the block it mined itself for no news', false, []],
      ['logs a block of another miner below the one it mined itself', true, [['block']]],
    ])('in a run no event started: %s', async (_case, foreign, found) => {
      pay(1);
      const { generateblock } = node.handlers;
      // The payment stays queued, so the next run knows it.
      node.handlers.generateblock = () => null;
      await run();
      node.handlers.generateblock = (params) => {
        if (foreign) {
          node.mineTxids([]);
        }
        return generateblock(params);
      };
      await run();
      expect(stored()).toEqual(['ok', foreign ? 102 : 101, null]);
      payments = [];
      await run();
      expect(defects()).toEqual(found);
    });

    it('keeps a payment queued when the node names no block for it, and tries again soon', async () => {
      pay(1);
      node.handlers.generateblock = () => null;
      await run();
      expect(payments).toHaveLength(1);
      expect(log.entries.map((entry) => [entry.message, entry.fields.reason])).toEqual([
        ['waystone payment stays queued', 'the node answered generateblock with a malformed result'],
      ]);
      expect(stored()).toEqual(['ok', 100, null]);
      await pollUntil(() => trigger.mock.calls.length === 2);
    });

    it('tries a payment again soon that an error answer left queued', async () => {
      pay(1);
      node.failBlock(101, new MockRpcError('Block not available', -1));
      await run();
      expect(log.messages('warn')).toEqual(['waystone payment stays queued']);
      await pollUntil(() => trigger.mock.calls.length === 2);
    });

    it('logs a payment whose notification was lost while the watch announces the block it is mined in', async () => {
      const announced = jest.spyOn(wake, 'block');
      const watch = new WaystoneBlockWatch(client, (tip) => (tip ? wake.block(tip.hash) : wake.wake()), log);
      watch.start();
      try {
        await pollUntil(() => announced.mock.calls.length === 1);
        store(1);
        const { generateblock } = node.handlers;
        // The answer to the job comes only after the watch has announced the block.
        node.handlers.generateblock = async (params) => {
          const answer = generateblock(params);
          await pollUntil(() => announced.mock.calls.length === 2);
          return answer;
        };
        await run();
        expect(announced.mock.calls).toEqual([[node.blockHash(100)], [node.blockHash(101)]]);
        expect(defects()).toEqual([['payment']]);
        payments = [];
        await run();
        expect(defects()).toHaveLength(1);
      } finally {
        await watch.stop();
      }
    });

    it('names every queued payment, also those beyond its batch', async () => {
      for (let n = 1; n <= WAYSTONE_BATCH + 1; n++) {
        pay(n);
      }
      await run();
      payments = payments.slice(WAYSTONE_BATCH);
      await run();
      expect(defects()).toEqual([]);
    });
  });

  it.each(['shared', 'isolated'])(
    'a stop ends a run of the %s mode in its open call, and never takes the node for lost',
    async (mode) => {
      const stopping = new AbortController();
      const stoppable = new WaystoneNodeClient(
        nodePort,
        '/c',
        undefined,
        async () => MOCK_COOKIE,
        undefined,
        undefined,
        stopping.signal,
      );
      const submit = new WaystoneSubmitClient(await queue.listen(), '/t', undefined, async () => MOCK_TOKEN);
      const job =
        mode === 'shared'
          ? waystoneSharedJob(db, stoppable, submit, log, Date.now, null, false, {}, wake)
          : waystoneJob(waystoneTransactions(db), stoppable, log, wake);
      scripts = [SCRIPT];
      node.handlers.scantxoutset = () => new Promise(() => undefined);
      const running = job.run();
      await pollUntil(() => node.methods().includes('scantxoutset'));
      wake.stop();
      stopping.abort();
      await running;
      expect(calls.some((call) => call.params.includes('unavailable'))).toBe(false);
      expect(log.messages()).toEqual(['waystone run ended by the stop of the service']);
      expect(trigger).not.toHaveBeenCalled();
    },
  );
});
