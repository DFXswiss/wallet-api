// The job-level count of the default CI budget (docs/ci-runner-budget.md, the method of DFXswiss/app
// docs/ci-runner-budget.md): per automatic run its first attempt, every page of its jobs, each job ID once; a job counts
// only when a runner was assigned (runner_id > 0) and it was not skipped, with completed_at - started_at in seconds,
// failures and work up to a cancellation included, queue time excluded. A job that is not completed makes the count
// partial, and a partial count is no evidence: runnerSeconds throws. Retries (attempt 2 and later) and runs a person
// started are reported separately, never added.
//
// MERGE_229ADA7 is the push of the merge of #219 into develop (229ada7, 2026-12-19T12:34:33Z), read through the GitHub
// REST API (GET /actions/runs?created=<window>, GET /actions/runs/<id>/attempts/1/jobs) after every run had completed.
// Its chain: the push runs Wallet API CI, wallet-api DEV and Auto Release PR (the two cancellers skip their only job);
// Auto Release PR opened release pull request #229 (develop -> staging), whose pull_request runs of Release PR author,
// Release source branch and release gate GitHub held for approval (`action_required`, no job, no runner) and whose
// release gate workflow_run follow-up was skipped. HELD names those runs: they add runner time only once a maintainer
// approves them, and HELD_UPPER_BOUND_SECONDS is an estimate of that time from the largest recorded runs, not a
// measurement.

export type Job = {
  id: number;
  runId: number;
  name: string;
  attempt: number;
  status: 'completed' | 'in_progress' | 'queued' | 'waiting' | 'pending';
  conclusion: string | null;
  runnerId: number | null;
  startedAt: string | null;
  completedAt: string | null;
  manual?: true;
};

export const BUDGET_SECONDS = 600;

const seconds = (iso: string) => Date.parse(iso) / 1000;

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
    if (job.conclusion === 'skipped' || !(job.runnerId && job.runnerId > 0)) continue;
    if (!job.startedAt || !job.completedAt) throw new Error(`job ${job.id} has no measured runner time`);
    const s = seconds(job.completedAt) - seconds(job.startedAt);
    if (!Number.isInteger(s) || s < 0) throw new Error(`job ${job.id} has no measured runner time`);
    total += s;
    counted.push(job.id);
  }
  return { total, counted, setAside };
}

/** Whether a change keeps the budget; compares the exact sum with 600, before any rounding. */
export function withinBudget(jobs: Job[], budget = BUDGET_SECONDS): boolean {
  return runnerSeconds(jobs).total <= budget;
}

const job = (
  id: number,
  runId: number,
  name: string,
  runnerId: number | null,
  startedAt: string,
  completedAt: string,
  conclusion = 'success',
): Job => ({ id, runId, name, attempt: 1, status: 'completed', conclusion, runnerId, startedAt, completedAt });

export const MERGE_229ADA7: Job[] = [
  job(155784173832, 50487987992, 'Format', 1000202361, '2026-12-19T12:37:53Z', '2026-12-19T12:38:19Z'),
  job(155784174008, 50487987992, 'Lint', 1000202373, '2026-12-19T12:40:18Z', '2026-12-19T12:40:54Z'),
  job(155784174044, 50487987992, 'Test', 1000202366, '2026-12-19T12:38:32Z', '2026-12-19T12:42:04Z'),
  job(155784174062, 50487987992, 'Build', 1000202363, '2026-12-19T12:38:23Z', '2026-12-19T12:38:41Z'),
  job(155784173399, 50487987919, 'Build and push Docker image (DEV)', 1000202354, '2026-12-19T12:36:12Z', '2026-12-19T12:36:52Z'),
  job(155784851855, 50487987919, 'Promote channel tag (DEV)', 1000202358, '2026-12-19T12:37:18Z', '2026-12-19T12:37:32Z'),
  job(155784174003, 50487988015, 'Create Release PR', 1000202376, '2026-12-19T12:41:37Z', '2026-12-19T12:41:48Z'),
];

/** The held pull_request runs of #229 and the skipped follow-up: no job, no runner while held. */
export const HELD = [50488673323, 50488673350, 50488673336];
export const SKIPPED_FOLLOW_UPS = [50488701618, 50487987993];
/**
 * Estimate, not a measurement: if a maintainer approves the held runs, the two signals took at most 5 s each in the
 * recorded runs, the release gate's jobs skip for a pull request into staging, and each signal completion may start
 * Release pull request status (at most 22 s recorded).
 */
export const HELD_UPPER_BOUND_SECONDS = 5 + 5 + 22 + 22;

/** Scheduled sweeps are events of their own, each with its own budget (first attempts, read 2026-12-19). */
export const SCHEDULED: Record<string, Job[]> = {
  'Release pull request status 50450345324': [
    job(155666822327, 50450345324, 'Post release pull request statuses', 1000201051, '2026-12-19T05:43:15Z', '2026-12-19T05:43:27Z'),
  ],
  'release gate 50450063031': [
    job(155665938629, 50450063031, 'Judge pull requests into main', 1000201050, '2026-12-19T05:40:11Z', '2026-12-19T05:41:03Z'),
    job(155665939840, 50450063031, 'Verdict of the release pull request', null, '2026-12-19T05:40:05Z', '2026-12-19T05:40:04Z', 'skipped'),
  ],
};

/**
 * The Hub's dispatch of the light checks after Review 1 (CONTRIBUTING.md, "The Hub starts the light checks"): a head
 * that meets the gate's conditions and has no run of wallet-api-ci.yml created at or after its clean Review 1 comment
 * is a blocker of its light checks. A run a person started counts as manual, not as the Hub's dispatch.
 */
export type ReviewedHead = {
  pr: number;
  head: string;
  review1At: string;
  draft: boolean;
  ciLabel: boolean;
  lightRuns: { createdAt: string; triggeringActor: string; attempt: number }[];
};
export const HUB_APP = 'dfx-agent[bot]';

const since = (h: ReviewedHead) => h.lightRuns.filter((r) => seconds(r.createdAt) >= seconds(h.review1At));

/** The eligible heads without any light run created since their Review 1: blockers, never budget evidence. */
export function dispatchBlockers(heads: ReviewedHead[]): string[] {
  return heads
    .filter((h) => !h.draft || h.ciLabel)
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

/** Read 2026-12-19 13:00 UTC: the open pull requests into develop with a clean Review 1 comment of their head. */
export const REVIEWED_HEADS: ReviewedHead[] = [
  {
    pr: 222,
    head: '7e045dc013404fb8ae7bf836d3d5dad2c0a76d8c',
    review1At: '2026-12-18T19:39:06Z',
    draft: false,
    ciLabel: false,
    lightRuns: [],
  },
];
