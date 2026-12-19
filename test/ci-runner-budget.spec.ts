// The job-level count of the default CI budget (docs/ci-runner-budget.md) against the recorded events of
// test/ci-runner-budget.fixtures.ts, and the rules of the count: the boundary, missing and partial data, duplicates,
// unassigned and skipped jobs, retries and manual runs, pending runs as `blocked` (never a pass), the Hub's dispatch
// after Review 1, and that the recorded chains still match the workflows' triggers.
import { readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import {
  BUDGET_SECONDS,
  DEVELOP_229ADA7,
  dispatchBlockers,
  Event,
  HELD_OBSERVED_ESTIMATE_SECONDS,
  Job,
  manualDispatches,
  REVIEWED_HEADS,
  ReviewedHead,
  runnerSeconds,
  SCHEDULED,
  STAGING_7DBBB2E,
  STAGING_ROLLOUT_ONLY_RUNS,
  verdictOf,
  withinBudget,
} from './ci-runner-budget.fixtures';

const ROOT = join(__dirname, '..');
const at = (s: number) => new Date(Date.UTC(2026, 11, 19, 12, 0, 0) + s * 1000).toISOString().replace('.000', '');
const job = (id: number, s: number, extra: Partial<Job> = {}): Job => ({
  id,
  runId: 1,
  name: `job ${id}`,
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
  source: 'api',
  runnerId: 7,
  startedAt: at(0),
  completedAt: at(s),
  ...extra,
});
const event = (jobs: Job[], pendingRuns: number[] = []): Event => ({
  branch: 'develop',
  sha: 'a'.repeat(40),
  what: 'test',
  jobs,
  pendingRuns,
  excludedRuns: [],
});

describe('runner budget of the recorded events', () => {
  it('develop 229ada7: 357 s counted, blocked while the runs of release pull request #229 are held', () => {
    expect(runnerSeconds(DEVELOP_229ADA7.jobs).total).toBe(357);
    expect(verdictOf(DEVELOP_229ADA7)).toEqual({
      verdict: 'blocked',
      total: 357,
      reason: 'runs pending: 50488673323, 50488673350, 50488673336',
    });
    // the observed estimate of the held runs is information only: adding it is no verdict
    expect(HELD_OBSERVED_ESTIMATE_SECONDS).toBe(54);
    expect(verdictOf({ ...DEVELOP_229ADA7, pendingRuns: [] }).verdict).toBe('pass');
  });

  it('staging 7dbbb2e before the rollout: 531 s of direct jobs and 53 s of follow-ups, 584 s, a pass with 16 s left', () => {
    const followUps = [50478425782, 50478425751, 50479484937, 50479790067];
    const direct = STAGING_7DBBB2E.jobs.filter((j) => !followUps.includes(j.runId));
    expect(runnerSeconds(direct).total).toBe(531);
    expect(runnerSeconds(STAGING_7DBBB2E.jobs.filter((j) => followUps.includes(j.runId))).total).toBe(53);
    expect(verdictOf(STAGING_7DBBB2E)).toEqual({ verdict: 'pass', total: 584, reason: '584 s <= 600 s' });
    expect(BUDGET_SECONDS - 584).toBe(16);
    // the 8 s status run of an earlier release update is excluded, not counted
    expect(STAGING_7DBBB2E.excludedRuns.map((r) => r.runId)).toEqual([50479416800]);
    expect(STAGING_7DBBB2E.jobs.some((j) => j.runId === 50479416800)).toBe(false);
    // the light pull_request run of #200 exists only until #219 reaches staging
    const rolledOut = STAGING_7DBBB2E.jobs.filter((j) => !STAGING_ROLLOUT_ONLY_RUNS.includes(j.runId));
    expect(runnerSeconds(rolledOut).total).toBe(365);
  });

  it('counts each scheduled sweep as an event of its own', () => {
    const totals = Object.fromEntries(Object.entries(SCHEDULED).map(([run, jobs]) => [run, runnerSeconds(jobs).total]));
    expect(totals).toEqual({ 'Release pull request status 50450345324': 12, 'release gate 50450063031': 52 });
  });

  it('matches the triggers: the light workflow starts on push and dispatch only, so the rollout-only run is gone', () => {
    const ci = parse(readFileSync(join(ROOT, '.github', 'workflows', 'wallet-api-ci.yml'), 'utf8'));
    expect(Object.keys(ci.on).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(ci.on.push.branches).toEqual(['develop', 'staging', 'main']);
    // the follow-ups counted here are the ones these triggers start
    const gate = parse(readFileSync(join(ROOT, '.github', 'workflows', 'release-gate-main.yml'), 'utf8'));
    expect(gate.on.workflow_run.workflows).toEqual([
      'Wallet API heavy suites',
      'Wallet API CI',
      'Release source branch',
    ]);
    const status = parse(readFileSync(join(ROOT, '.github', 'workflows', 'release-pr-status.yml'), 'utf8'));
    expect(status.on.workflow_run.workflows).toEqual(['Release PR author', 'Release source branch']);
  });
});

describe('rules of the count', () => {
  it('keeps 600 s and breaks at 601 s, comparing before any rounding', () => {
    expect(withinBudget([job(1, 300), job(2, 300)])).toBe(true);
    expect(withinBudget([job(1, 300), job(2, 301)])).toBe(false);
    expect(verdictOf(event([job(1, 300), job(2, 300)])).verdict).toBe('pass');
    expect(verdictOf(event([job(1, 300), job(2, 301)])).verdict).toBe('fail');
    // parallel jobs add up: two jobs over the same 301 s spend 602 runner-seconds
    expect(runnerSeconds([job(1, 301), job(2, 301)]).total).toBe(602);
  });

  it('is blocked, never a pass, on pending runs or missing and partial data', () => {
    expect(verdictOf(event([job(1, 100)], [42])).verdict).toBe('blocked');
    // pending runs cannot lower the total: an overrun of the counted jobs already fails
    expect(verdictOf(event([job(1, 601)], [42])).verdict).toBe('fail');
    expect(verdictOf(event([job(1, 10, { status: 'in_progress', completedAt: null })])).verdict).toBe('blocked');
    expect(() => runnerSeconds([job(1, 10, { status: 'queued', runnerId: null })])).toThrow('partial');
    expect(() => runnerSeconds([job(1, 10, { completedAt: null })])).toThrow('no measured runner time');
    expect(() => runnerSeconds([job(1, 10, { startedAt: null })])).toThrow('no measured runner time');
    expect(() => runnerSeconds([job(1, 0, { source: 'usage', usageSeconds: 1.5 })])).toThrow('no measured');
    expect(() => runnerSeconds([job(1, 0, { source: 'usage', usageSeconds: null })])).toThrow('no measured');
    expect(() => runnerSeconds([job(1, 0, { source: 'usage', usageSeconds: undefined })])).toThrow('no measured');
    expect(verdictOf(event([job(1, 100)]), ['#9: no light run']).verdict).toBe('blocked');
  });

  it('counts a job ID once, also when two pages or two runs list it', () => {
    expect(runnerSeconds([job(1, 100), job(1, 100), job(2, 50)]).total).toBe(150);
  });

  it('counts failures and cancelled work, and nothing for skipped or unassigned jobs', () => {
    expect(runnerSeconds([job(1, 40, { conclusion: 'failure' }), job(2, 30, { conclusion: 'cancelled' })]).total).toBe(
      70,
    );
    expect(runnerSeconds([job(1, 40, { conclusion: 'skipped', runnerId: null })]).total).toBe(0);
    expect(runnerSeconds([job(1, 40, { conclusion: 'cancelled', runnerId: null })]).total).toBe(0);
    expect(runnerSeconds([job(1, 40, { runnerId: 0 })]).total).toBe(0);
    expect(runnerSeconds([job(1, 0, { source: 'usage', usageSeconds: null, conclusion: 'skipped' })]).total).toBe(0);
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
    expect(dispatchBlockers([head([])])).toEqual([
      '#9 aaaaaaaa: no light run since its Review 1 of 2026-12-19T12:00:00Z',
    ]);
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
    const doc = readFileSync(join(ROOT, 'docs', 'ci-runner-budget.md'), 'utf8');
    for (const text of ['50487987992', '50478128552', '357', '584', 'blocked', 'observed estimate']) {
      expect({ text, found: doc.includes(text) }).toEqual({ text, found: true });
    }
    expect(readFileSync(join(ROOT, 'CONTRIBUTING.md'), 'utf8')).toContain('docs/ci-runner-budget.md');
  });
});
