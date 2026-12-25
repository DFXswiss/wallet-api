// The job-level count of the default CI budget (docs/ci-runner-budget.md, the method of DFXswiss/app
// docs/ci-runner-budget.md): per automatic run its first attempt, every page of its jobs, each job ID once; a job counts
// only when a runner was assigned and it was not skipped, with completed_at - started_at in seconds, failures and work up
// to a cancellation included, queue time excluded. A job that is not completed makes the count partial, and a partial
// count is no evidence: runnerSeconds throws. Retries (attempt 2 and later) and runs a person started are set aside,
// never added.
//
// Sources. `api`: GET /actions/runs/<id>/attempts/1/jobs (runner_id, started_at, completed_at). `usage`: the run's
// usage page on github.com (job ID from the run page, the job's run time in whole seconds); a job listed there with a
// run time ran on a runner. The usage source was used where the unauthenticated API quota was spent.
//
// The verdict of an event is `pass`, `fail` or `blocked`, never a pass by default: `fail` when the counted jobs already
// exceed the budget, `blocked` while a run of its chain is pending (held for approval, queued or running) or a light
// run is missing, and `pass` only when every run of the chain is complete and the total keeps the budget. An observed
// estimate of pending work (HELD_OBSERVED_ESTIMATE_SECONDS) is information, never a bound and never a pass.

export type Job = {
  id: number;
  runId: number;
  name: string;
  attempt: number;
  status: 'completed' | 'in_progress' | 'queued' | 'waiting' | 'pending';
  conclusion: string | null;
  source: 'api' | 'usage';
  /** api: the runner the job was assigned to (0 or null: none) */
  runnerId?: number | null;
  startedAt?: string | null;
  completedAt?: string | null;
  /** usage: the run time the usage page shows */
  usageSeconds?: number | null;
  manual?: true;
};

export const BUDGET_SECONDS = 600;

const seconds = (iso: string) => Date.parse(iso) / 1000;

function measured(job: Job): number | null {
  if (job.conclusion === 'skipped') return null;
  if (job.source === 'usage') {
    if (
      job.usageSeconds === undefined ||
      job.usageSeconds === null ||
      !Number.isInteger(job.usageSeconds) ||
      job.usageSeconds < 0
    ) {
      throw new Error(`job ${job.id} has no measured runner time`);
    }
    return job.usageSeconds;
  }
  if (!(job.runnerId && job.runnerId > 0)) return null;
  if (!job.startedAt || !job.completedAt) throw new Error(`job ${job.id} has no measured runner time`);
  const s = seconds(job.completedAt) - seconds(job.startedAt);
  if (!Number.isInteger(s) || s < 0) throw new Error(`job ${job.id} has no measured runner time`);
  return s;
}

/** The counted runner seconds of a change, and what was set aside. Throws for a partial or unmeasured count. */
export function runnerSeconds(jobs: Job[]): { total: number; counted: number[]; setAside: number[] } {
  const seen = new Set<number>();
  const counted: number[] = [];
  const setAside: number[] = [];
  let total = 0;
  for (const job of jobs) {
    if (seen.has(job.id)) continue;
    seen.add(job.id);
    if (job.attempt !== 1 || job.manual) {
      setAside.push(job.id);
      continue;
    }
    if (job.status !== 'completed') throw new Error(`job ${job.id} is ${job.status}: the count is partial`);
    const s = measured(job);
    if (s === null) continue;
    total += s;
    counted.push(job.id);
  }
  return { total, counted, setAside };
}

/** Whether completed jobs keep the budget; compares the exact sum with 600, before any rounding. */
export function withinBudget(jobs: Job[], budget = BUDGET_SECONDS): boolean {
  return runnerSeconds(jobs).total <= budget;
}

export type Event = {
  branch: 'develop' | 'staging' | 'main';
  sha: string;
  what: string;
  jobs: Job[];
  /** runs of the chain that have not completed (held for approval, queued, running): no job counted yet */
  pendingRuns: number[];
  /** follow-ups that ran in the window but belong to another event, by verified attribution: not counted */
  excludedRuns: { runId: number; why: string }[];
};

export type Verdict = { verdict: 'pass' | 'fail' | 'blocked'; total: number; reason: string };

export function verdictOf(event: Event, blockers: string[] = [], budget = BUDGET_SECONDS): Verdict {
  let total: number;
  try {
    total = runnerSeconds(event.jobs).total;
  } catch (error) {
    return { verdict: 'blocked', total: NaN, reason: (error as Error).message };
  }
  if (total > budget) return { verdict: 'fail', total, reason: `${total} s > ${budget} s` };
  if (event.pendingRuns.length > 0) {
    return { verdict: 'blocked', total, reason: `runs pending: ${event.pendingRuns.join(', ')}` };
  }
  if (blockers.length > 0) return { verdict: 'blocked', total, reason: blockers.join('; ') };
  return { verdict: 'pass', total, reason: `${total} s <= ${budget} s` };
}

const api = (
  id: number,
  runId: number,
  name: string,
  runnerId: number | null,
  startedAt: string,
  completedAt: string,
  conclusion = 'success',
): Job => ({
  id,
  runId,
  name,
  attempt: 1,
  status: 'completed',
  conclusion,
  source: 'api',
  runnerId,
  startedAt,
  completedAt,
});

const usage = (id: number, runId: number, name: string, usageSeconds: number | null, conclusion = 'success'): Job => ({
  id,
  runId,
  name,
  attempt: 1,
  status: 'completed',
  conclusion,
  source: 'usage',
  usageSeconds,
});

/**
 * Push of the merge of #219 into develop (229ada7, 2026-12-19T12:34:33Z), API source. Auto Release PR opened release
 * pull request #229 (develop -> staging); GitHub holds its three pull_request runs for approval (`action_required`, no
 * job yet), so the event is blocked until they complete. The release gate workflow_run 50488701618 and the two
 * cancellers skipped their jobs.
 */
export const DEVELOP_229ADA7: Event = {
  branch: 'develop',
  sha: '229ada7bca060c9dd5361d7eb0fa10021e6471dc',
  what: 'push of the merge of #219, release pull request #229 opened',
  jobs: [
    api(155784173832, 50487987992, 'Format', 1000202361, '2026-12-19T12:37:53Z', '2026-12-19T12:38:19Z'),
    api(155784174008, 50487987992, 'Lint', 1000202373, '2026-12-19T12:40:18Z', '2026-12-19T12:40:54Z'),
    api(155784174044, 50487987992, 'Test', 1000202366, '2026-12-19T12:38:32Z', '2026-12-19T12:42:04Z'),
    api(155784174062, 50487987992, 'Build', 1000202363, '2026-12-19T12:38:23Z', '2026-12-19T12:38:41Z'),
    api(
      155784173399,
      50487987919,
      'Build and push Docker image (DEV)',
      1000202354,
      '2026-12-19T12:36:12Z',
      '2026-12-19T12:36:52Z',
    ),
    api(
      155784851855,
      50487987919,
      'Promote channel tag (DEV)',
      1000202358,
      '2026-12-19T12:37:18Z',
      '2026-12-19T12:37:32Z',
    ),
    api(155784174003, 50487988015, 'Create Release PR', 1000202376, '2026-12-19T12:41:37Z', '2026-12-19T12:41:48Z'),
  ],
  pendingRuns: [50488673323, 50488673350, 50488673336],
  excludedRuns: [],
};

/**
 * Observed estimate, not an upper bound: what the held runs of #229 took in earlier recorded runs (two signals of at
 * most 5 s each, the release gate's jobs skip for a pull request into staging, and each signal completion may start
 * Release pull request status, at most 22 s recorded). Runner speed varies; it bounds nothing.
 */
export const HELD_OBSERVED_ESTIMATE_SECONDS = 5 + 5 + 22 + 22;

/**
 * Push of the merge of #207 into staging (7dbbb2e, 2026-12-19, before #219 reached staging), usage source. The
 * synchronize of #200 (staging -> main) still ran the light workflow on pull_request, because a pull_request run reads
 * the workflow file of the merge commit and staging did not contain #219 yet. Follow-ups on the default branch by their
 * trigger: three release gate `judge` runs and one Release pull request status run; 50479416800 (8 s) follows an earlier
 * separate release update and is not counted.
 */
export const STAGING_7DBBB2E: Event = {
  branch: 'staging',
  sha: '7dbbb2e20b237fe326a7822404f20af3d9f18539',
  what: 'push of the merge of #207 into staging, release pull request #200 synchronize (before the rollout of #219)',
  jobs: [
    usage(155754052451, 50478128552, 'Format', 30),
    usage(155754052246, 50478128552, 'Lint', 33),
    usage(155754052474, 50478128552, 'Build', 28),
    usage(155754052404, 50478128552, 'Test', 149),
    usage(155754052107, 50478128534, 'Build and push Docker image (STG)', 22),
    usage(155757398487, 50478128534, 'Promote channel tag (STG)', 12),
    usage(155754052084, 50478128549, 'Create Release PR', 10),
    usage(155754065869, 50478132722, 'Format', 30),
    usage(155754065549, 50478132722, 'Lint', 31),
    usage(155754065759, 50478132722, 'Build', 17),
    usage(155754065776, 50478132722, 'Test', 141),
    usage(155754065380, 50478132746, 'Release PR author signal', 3),
    usage(155754065280, 50478132768, 'Release source branch signal', 4),
    usage(155754065909, 50478132791, 'Verdict of the release pull request', 21, 'cancelled'),
    usage(155754067156, 50478132791, 'Judge pull requests into main', null, 'skipped'),
    usage(155754984979, 50478425782, 'Judge pull requests into main', 14),
    usage(155754986590, 50478425782, 'Verdict of the release pull request', null, 'skipped'),
    usage(155754984704, 50478425751, 'Post release pull request statuses', 13),
    usage(155758211191, 50479484937, 'Judge pull requests into main', 15),
    usage(155758213022, 50479484937, 'Verdict of the release pull request', null, 'skipped'),
    usage(155759137865, 50479790067, 'Judge pull requests into main', 11),
    usage(155759139357, 50479790067, 'Verdict of the release pull request', null, 'skipped'),
  ],
  pendingRuns: [],
  excludedRuns: [{ runId: 50479416800, why: 'follows an earlier separate release update' }],
};

/** The runs of STAGING_7DBBB2E that only exist until #219 reaches staging: the light pull_request run of #200. */
export const STAGING_ROLLOUT_ONLY_RUNS = [50478132722];

/** Scheduled sweeps are events of their own, each with its own budget (API source, first attempts). */
export const SCHEDULED: Record<string, Job[]> = {
  'Release pull request status 50450345324': [
    api(
      155666822327,
      50450345324,
      'Post release pull request statuses',
      1000201051,
      '2026-12-19T05:43:15Z',
      '2026-12-19T05:43:27Z',
    ),
  ],
  'release gate 50450063031': [
    api(
      155665938629,
      50450063031,
      'Judge pull requests into main',
      1000201050,
      '2026-12-19T05:40:11Z',
      '2026-12-19T05:41:03Z',
    ),
    api(
      155665939840,
      50450063031,
      'Verdict of the release pull request',
      null,
      '2026-12-19T05:40:05Z',
      '2026-12-19T05:40:04Z',
      'skipped',
    ),
  ],
};

/**
 * The Hub's dispatch of the light checks after Review 1 (CONTRIBUTING.md, "The Hub starts the light checks"): a head of
 * a pull request into develop whose Review 1 record the Hub stored without a merge blocker, and that has no run of
 * wallet-api-ci.yml created at or after that record, is a blocker of its light checks; draft or not, the label ci is
 * no condition. A run a person started counts as manual, not as the Hub's dispatch.
 */
export type ReviewedHead = {
  pr: number;
  head: string;
  /** the time of the head's Review 1 record, stored without a merge blocker */
  review1At: string;
  lightRuns: { createdAt: string; triggeringActor: string; attempt: number }[];
};
export const HUB_APP = 'dfx-agent[bot]';

const since = (h: ReviewedHead) => h.lightRuns.filter((r) => seconds(r.createdAt) >= seconds(h.review1At));

/** The eligible heads without any light run created since their Review 1: blockers, never budget evidence. */
export function dispatchBlockers(heads: ReviewedHead[]): string[] {
  return heads
    .filter((h) => since(h).length === 0)
    .map((h) => `#${h.pr} ${h.head.slice(0, 8)}: no light run since its Review 1 of ${h.review1At}`);
}

/** The light runs since Review 1 whose first attempt a person started: manual, reported apart from the Hub's. */
export function manualDispatches(heads: ReviewedHead[]): string[] {
  return heads.flatMap((h) =>
    since(h)
      .filter((r) => r.attempt === 1 && r.triggeringActor !== HUB_APP)
      .map((r) => `#${h.pr} ${h.head.slice(0, 8)}: started by ${r.triggeringActor}`),
  );
}

/** Read 2026-12-19: the open pull requests into develop with a clean Review 1 of their head (then a comment). */
export const REVIEWED_HEADS: ReviewedHead[] = [
  {
    pr: 222,
    head: '7e045dc013404fb8ae7bf836d3d5dad2c0a76d8c',
    review1At: '2026-12-18T19:39:06Z',
    lightRuns: [],
  },
];
