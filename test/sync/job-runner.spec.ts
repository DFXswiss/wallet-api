import { JobRunner, SyncJob } from '../../src/sync/job-runner';
import { JobStateStore } from '../../src/sync/job-state.store';
import { SyncMetrics } from '../../src/sync/metrics';
import { pollUntil } from '../support/poll';
import { MemoryLogger, RecordingDb } from './support/fakes';
import { ManualTimers, settle } from './support/timers';

function setup(jobs: SyncJob[], options: { failState?: boolean; staleAfterMs?: number } = {}) {
  let now = 1_000_000;
  const db = new RecordingDb(() => {
    if (options.failState) {
      throw new Error('database down');
    }
    return [];
  });
  const metrics = new SyncMetrics();
  const log = new MemoryLogger();
  const timers = new ManualTimers();
  const runner = new JobRunner(
    jobs,
    new JobStateStore(db),
    metrics,
    log,
    options.staleAfterMs ?? 60_000,
    () => now,
    timers,
  );
  return { runner, db, metrics, log, timers, advance: (ms: number) => (now += ms) };
}

describe('JobRunner', () => {
  it('refuses two jobs of the same name', () => {
    const job: SyncJob = { name: 'a', intervalMs: 1, run: async () => undefined };
    expect(() => setup([job, job])).toThrow('duplicate sync job a');
  });

  it('runs every job at once, then after its interval, and records each run', async () => {
    const run = jest.fn(async () => ({ lagSeconds: 2 }));
    const { runner, db, metrics, timers } = setup([{ name: 'tip', intervalMs: 5000, run }]);
    runner.start();
    expect(timers.delays()).toEqual([0]);
    await timers.fire();
    expect(run).toHaveBeenCalledTimes(1);
    expect(timers.delays()).toEqual([5000]);
    expect(db.calls.map((call) => call.params)).toEqual([['tip'], ['tip', 2]]);
    expect(metrics.get('wallet_sync_job_runs_total', { job: 'tip', result: 'ok' })).toBe(1);
    expect(metrics.get('wallet_sync_job_lag_seconds', { job: 'tip' })).toBe(2);
    expect(metrics.get('wallet_sync_job_last_success_timestamp_seconds', { job: 'tip' })).toBe(1000);
    expect(metrics.get('wallet_sync_job_duration_seconds', { job: 'tip' })).toBe(0);
    await timers.fire();
    expect(run).toHaveBeenCalledTimes(2);
    await runner.stop();
    expect(timers.size).toBe(0);
  });

  it('shows how many series a run left out, and that a later one left none', async () => {
    let leftOut = 5;
    const run = async () => ({ leftOut });
    const { runner, metrics, timers } = setup([{ name: 'history', intervalMs: 100, run }]);
    runner.start();
    await timers.fire();
    expect(metrics.get('wallet_sync_job_left_out_series', { job: 'history' })).toBe(5);
    leftOut = 0;
    await timers.fire();
    expect(metrics.get('wallet_sync_job_left_out_series', { job: 'history' })).toBe(0);
    await runner.stop();
  });

  it('records a failure and keeps running', async () => {
    let calls = 0;
    const { runner, db, metrics, log, timers } = setup([
      {
        name: 'fees',
        intervalMs: 100,
        run: async () => {
          calls++;
          if (calls === 1) {
            throw new Error('rpc down');
          }
          if (calls === 2) {
            throw 'plain';
          }
        },
      },
    ]);
    runner.start();
    await timers.fire();
    expect(db.calls[1].params).toEqual(['fees', 'Error: rpc down']);
    expect(runner.health()[0].lastError).toBe('rpc down');
    expect(log.messages('error')).toEqual(['sync job failed']);
    await timers.fire();
    expect(runner.health()[0].lastError).toBe('plain');
    await timers.fire();
    expect(runner.health()[0].lastError).toBeNull();
    expect(db.calls[db.calls.length - 1].params).toEqual(['fees', null]);
    expect(metrics.get('wallet_sync_job_runs_total', { job: 'fees', result: 'error' })).toBe(2);
    await runner.stop();
  });

  it('runs and records a job that is not part of the health like every other', async () => {
    const run = async () => {
      throw new Error('source down');
    };
    const { runner, db, metrics, log, timers, advance } = setup([
      { name: 'main', intervalMs: 100, run: async () => undefined },
      { name: 'beside', intervalMs: 100, inHealth: false, run },
    ]);
    runner.start();
    await timers.fire();
    advance(1000);
    expect(runner.health().map(({ job, healthy }) => [job, healthy])).toEqual([['main', true]]);
    expect(db.calls.map((call) => call.params)).toContainEqual(['beside', 'Error: source down']);
    expect(metrics.get('wallet_sync_job_runs_total', { job: 'beside', result: 'error' })).toBe(1);
    expect(log.messages('error')).toEqual(['sync job failed']);
    await runner.stop();
  });

  it('keeps the last success and the last error of the whole runs over a partial one', async () => {
    const results = [async () => undefined, async () => Promise.reject(new Error('node busy'))];
    const { runner, db, metrics, timers, advance } = setup(
      [{ name: 'parts', intervalMs: 100, run: async () => (results.shift() ?? (async () => ({ partial: true })))() }],
      { staleAfterMs: 10_000 },
    );
    runner.start();
    await timers.fire();
    const lastSuccessAt = new Date(1_000_000).toISOString();
    advance(5_000);
    await timers.fire();
    advance(5_000);
    const before = db.calls.length;
    await timers.fire();
    expect(runner.health()).toEqual([{ job: 'parts', lastSuccessAt, lastError: 'node busy', healthy: true }]);
    advance(1);
    await timers.fire();
    expect(runner.health()).toEqual([{ job: 'parts', lastSuccessAt, lastError: 'node busy', healthy: false }]);
    // Only that they ran is written, no success.
    expect(db.calls.slice(before).map((call) => call.params)).toEqual([['parts'], ['parts']]);
    expect(metrics.get('wallet_sync_job_runs_total', { job: 'parts', result: 'ok' })).toBe(1);
    expect(metrics.get('wallet_sync_job_runs_total', { job: 'parts', result: 'partial' })).toBe(2);
    await runner.stop();
  });

  it('names an independent job as one in its health, also while it fails', async () => {
    const down = async () => {
      throw new Error('node away');
    };
    const { runner, timers, advance } = setup([
      { name: 'apart', intervalMs: 100, run: down, independent: true },
      { name: 'other', intervalMs: 100, run: async () => undefined },
    ]);
    runner.start();
    advance(60_001);
    await timers.fire();
    expect(runner.health()).toMatchObject([
      { job: 'apart', healthy: false, lastError: 'node away', independent: true },
      { job: 'other', healthy: true, lastError: null },
    ]);
    expect(runner.health()[1]).not.toHaveProperty('independent');
    await runner.stop();
  });

  it('logs when sync_job_state cannot be written and still runs the job', async () => {
    const run = jest.fn(async () => {
      if (run.mock.calls.length === 2) {
        throw new Error('job down');
      }
    });
    const { runner, log, timers } = setup([{ name: 'x', intervalMs: 1, run }], { failState: true });
    runner.start();
    await timers.fire();
    await timers.fire();
    expect(run).toHaveBeenCalledTimes(2);
    expect(log.messages('warn')).toEqual(Array(4).fill('job state not recorded'));
    await runner.stop();
  });

  it('runs a triggered job at once, or right after the run in progress', async () => {
    let release: () => void = () => undefined;
    const run = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { runner, timers } = setup([{ name: 'addresses', intervalMs: 10_000, run }]);
    runner.trigger('addresses');
    expect(timers.size).toBe(0);
    runner.start();
    await timers.fire();
    expect(run).toHaveBeenCalledTimes(1);
    runner.trigger('addresses');
    runner.trigger('unknown');
    release();
    await settle();
    expect(timers.delays()).toEqual([0]);
    await timers.fire();
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await settle();
    expect(timers.delays()).toEqual([10_000]);
    runner.trigger('addresses');
    expect(timers.delays()).toEqual([0]);
    const stopped = runner.stop();
    await stopped;
    runner.trigger('addresses');
    expect(timers.size).toBe(0);
  });

  it('tells a job of each trigger with its event, also during a run, and of none while it is stopped', async () => {
    const triggered = jest.fn();
    const { runner, timers } = setup([{ name: 'derived', intervalMs: 100, triggered, run: async () => undefined }]);
    const event = (at: number) => ({ name: 'state', at });
    runner.trigger('derived', event(1));
    runner.start();
    await timers.fire();
    // The start and the interval are no event.
    expect(triggered).not.toHaveBeenCalled();
    runner.trigger('derived', event(2));
    runner.trigger('derived');
    expect(triggered.mock.calls).toEqual([[event(2)], [undefined]]);
    await runner.stop();
    runner.trigger('derived', event(3));
    expect(triggered).toHaveBeenCalledTimes(2);
  });

  it('waits for a running job when stopping and schedules nothing after', async () => {
    let release: () => void = () => undefined;
    const { runner, timers } = setup([
      {
        name: 'slow',
        intervalMs: 1,
        run: () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      },
    ]);
    runner.start();
    await timers.fire();
    let stopped = false;
    const stopping = runner.stop().then(() => (stopped = true));
    await settle();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(timers.size).toBe(0);
  });

  it('reports a job unhealthy after max(staleAfterMs, 3 intervals) without success', async () => {
    const { runner, timers, advance } = setup(
      [
        { name: 'fast', intervalMs: 1000, run: async () => undefined },
        { name: 'slow', intervalMs: 60_000, run: async () => undefined },
      ],
      { staleAfterMs: 10_000 },
    );
    expect(runner.health().map((job) => job.healthy)).toEqual([true, true]);
    advance(11_000);
    expect(runner.health().map((job) => job.healthy)).toEqual([false, true]);
    runner.start();
    await timers.fire();
    expect(runner.health()).toEqual([
      { job: 'fast', lastSuccessAt: new Date(1_011_000).toISOString(), lastError: null, healthy: true },
      { job: 'slow', lastSuccessAt: new Date(1_011_000).toISOString(), lastError: null, healthy: true },
    ]);
    advance(181_000);
    expect(runner.health().map((job) => job.healthy)).toEqual([false, false]);
    await runner.stop();
  });

  it('judges a job with open long work by its last advance, not by its last success', async () => {
    let advancedAt: number | null = 1_000_000;
    const { runner, timers, advance } = setup(
      [{ name: 'addresses', intervalMs: 1000, run: async () => undefined, advancedAt: () => advancedAt }],
      { staleAfterMs: 10_000 },
    );
    const healthy = () => runner.health()[0].healthy;
    // No run has ended yet, but the work advances.
    advance(11_000);
    expect(healthy()).toBe(false);
    advancedAt = 1_005_000;
    expect(healthy()).toBe(true);
    // Runs that succeed without an advance do not hide that it stands still.
    advance(5_000);
    runner.start();
    await timers.fire();
    expect(runner.health()[0].lastSuccessAt).toBe(new Date(1_016_000).toISOString());
    expect(healthy()).toBe(false);
    // The work is done: the last success counts again.
    advancedAt = null;
    expect(healthy()).toBe(true);
    await runner.stop();
  });

  it('uses real timers by default', async () => {
    const run = jest.fn(async () => undefined);
    const runner = new JobRunner(
      [{ name: 'real', intervalMs: 60_000, run }],
      new JobStateStore(new RecordingDb()),
      new SyncMetrics(),
      new MemoryLogger(),
      60_000,
    );
    runner.start();
    // Polls until the first run; no deadline of its own, and it ends with the test (test/support/poll.ts). The interval
    // of 60 s leaves no second run.
    await pollUntil(() => run.mock.calls.length > 0);
    expect(run).toHaveBeenCalledTimes(1);
    await runner.stop();
  });
});
