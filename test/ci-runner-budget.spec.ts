// The job-level count of the default CI budget (docs/ci-runner-budget.md) against the recorded jobs of
// test/ci-runner-budget.fixtures.ts, and the rules of the count: the boundary, missing and partial data, duplicates,
// unassigned and skipped jobs, retries and manual runs, and the Hub's dispatch after Review 1.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  BUDGET_SECONDS,
  dispatchBlockers,
  HELD,
  HELD_UPPER_BOUND_SECONDS,
  Job,
  manualDispatches,
  MERGE_229ADA7,
  REVIEWED_HEADS,
  ReviewedHead,
  runnerSeconds,
  SCHEDULED,
  withinBudget,
} from './ci-runner-budget.fixtures';

const at = (s: number) => new Date(Date.UTC(2026, 11, 19, 12, 0, 0) + s * 1000).toISOString().replace('.000', '');
const job = (id: number, s: number, extra: Partial<Job> = {}): Job => ({
  id,
  runId: 1,
  name: `job ${id}`,
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
  runnerId: 7,
  startedAt: at(0),
  completedAt: at(s),
  ...extra,
});

describe('runner budget per assigned job', () => {
  it('measures the push of the merge of #219 into develop at 357 s, 243 s below the budget', () => {
    const { total, counted } = runnerSeconds(MERGE_229ADA7);
    expect(total).toBe(357);
    expect(counted).toHaveLength(7);
    expect(BUDGET_SECONDS - total).toBe(243);
    // the held runs of release pull request #229 add no runner time while held; approved, they stay below the budget
    expect(HELD).toHaveLength(3);
    expect(total + HELD_UPPER_BOUND_SECONDS).toBeLessThanOrEqual(BUDGET_SECONDS);
  });

  it('counts each scheduled sweep as an event of its own', () => {
    const totals = Object.fromEntries(Object.entries(SCHEDULED).map(([run, jobs]) => [run, runnerSeconds(jobs).total]));
    expect(totals).toEqual({ 'Release pull request status 50450345324': 12, 'release gate 50450063031': 52 });
  });

  it('keeps 600 s and breaks at 601 s, comparing before any rounding', () => {
    expect(withinBudget([job(1, 300), job(2, 300)])).toBe(true);
    expect(withinBudget([job(1, 300), job(2, 301)])).toBe(false);
    // parallel jobs add up: two jobs over the same 301 s spend 602 runner-seconds
    expect(runnerSeconds([job(1, 301), job(2, 301)]).total).toBe(602);
  });

  it('fails on missing or partial data instead of counting it as zero', () => {
    expect(() => runnerSeconds([job(1, 10, { status: 'in_progress', completedAt: null })])).toThrow('partial');
    expect(() => runnerSeconds([job(1, 10, { status: 'queued', runnerId: null })])).toThrow('partial');
    expect(() => runnerSeconds([job(1, 10, { completedAt: null })])).toThrow('no measured runner time');
    expect(() => runnerSeconds([job(1, 10, { startedAt: null })])).toThrow('no measured runner time');
  });

  it('counts a job ID once, also when two pages or two runs list it', () => {
    expect(runnerSeconds([job(1, 100), job(1, 100), job(2, 50)]).total).toBe(150);
  });

  it('counts failures and cancelled work, and nothing for skipped or unassigned jobs', () => {
    expect(runnerSeconds([job(1, 40, { conclusion: 'failure' }), job(2, 30, { conclusion: 'cancelled' })]).total).toBe(70);
    expect(runnerSeconds([job(1, 40, { conclusion: 'skipped', runnerId: null })]).total).toBe(0);
    expect(runnerSeconds([job(1, 40, { conclusion: 'cancelled', runnerId: null })]).total).toBe(0);
    expect(runnerSeconds([job(1, 40, { runnerId: 0 })]).total).toBe(0);
  });

  it('sets retries and manual runs aside instead of adding them', () => {
    const result = runnerSeconds([job(1, 100), job(2, 500, { attempt: 2 }), job(3, 500, { manual: true })]);
    expect(result).toEqual({ total: 100, counted: [1], setAside: [2, 3] });
  });
});

describe('Hub dispatch after Review 1', () => {
  const head = (lightRuns: ReviewedHead['lightRuns'], extra: Partial<ReviewedHead> = {}): ReviewedHead => ({
    pr: 9,
    head: 'a'.repeat(40),
    review1At: '2026-12-19T12:00:00Z',
    draft: false,
    ciLabel: false,
    lightRuns,
    ...extra,
  });

  it('reports an eligible head without a light run since its Review 1 as a blocker', () => {
    expect(dispatchBlockers([head([])])).toEqual(['#9 aaaaaaaa: no light run since its Review 1 of 2026-12-19T12:00:00Z']);
    const before = { createdAt: '2026-12-19T11:59:59Z', triggeringActor: 'dfx-agent[bot]', attempt: 1 };
    expect(dispatchBlockers([head([before])])).toHaveLength(1);
    const after = { createdAt: '2026-12-19T12:00:00Z', triggeringActor: 'dfx-agent[bot]', attempt: 1 };
    expect(dispatchBlockers([head([after])])).toEqual([]);
    // a draft without the label ci is not eligible
    expect(dispatchBlockers([head([], { draft: true })])).toEqual([]);
    expect(dispatchBlockers([head([], { draft: true, ciLabel: true })])).toHaveLength(1);
  });

  it('counts a light run a person started as manual, not as the Hub dispatch', () => {
    const person = { createdAt: '2026-12-19T12:05:00Z', triggeringActor: 'TaprootFreak', attempt: 1 };
    expect(manualDispatches([head([person])])).toEqual(['#9 aaaaaaaa: started by TaprootFreak']);
    expect(dispatchBlockers([head([person])])).toEqual([]);
  });

  it('records the current blocker: #222 has no light run since its clean Review 1', () => {
    expect(dispatchBlockers(REVIEWED_HEADS)).toEqual([
      '#222 7e045dc0: no light run since its Review 1 of 2026-12-18T19:39:06Z',
    ]);
  });

  it('is documented in docs/ci-runner-budget.md and linked from CONTRIBUTING.md', () => {
    const root = join(__dirname, '..');
    const doc = readFileSync(join(root, 'docs', 'ci-runner-budget.md'), 'utf8');
    for (const id of ['50487987992', '50487987919', '50487988015', '357', 'blocker']) expect(doc).toContain(id);
    expect(readFileSync(join(root, 'CONTRIBUTING.md'), 'utf8')).toContain('docs/ci-runner-budget.md');
  });
});
