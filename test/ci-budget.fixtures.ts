// The default CI budget is defined in the A38 method:
// https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks
// How this repository counts it: 600 runner-seconds for all automatic CI that one push to a branch or one pull request
// update starts, summed over every job of every workflow it starts, parallel jobs and automatic follow-ups
// (workflow_run) included, queue time excluded.
//
// CHANGES records real changes of each branch with the runner time of every job GitHub ran for them. Method: GitHub
// REST API, read on 2026-12-18. For the pushed commit GET /repos/DFXswiss/wallet-api/actions/runs?head_sha=<sha> (the
// workflow and event of each run) and GET /repos/DFXswiss/wallet-api/commits/<sha>/check-runs (each job's started_at
// and completed_at); the runner time of a job is completed_at - started_at, a skipped job counts 0. A workflow_run
// follow-up runs on the head of the default branch, not on the pushed commit: for a push to staging they were read per
// workflow (GET /actions/workflows/<file>/runs?event=workflow_run&created=<window>, then the jobs of each run), from the
// push until the next unrelated event; a run created before the push is not counted. A heavy suite started by hand
// and the release gate run that follows its completion are no default CI and are not listed.
//
// Each run names its trigger. `dropped` marks the runs the current workflows no longer start: the pull_request run of
// the light workflow on a release pull request (the push run of the same commit replaced it) and the one follow-up
// each that its completion started (a guard run; on staging also a release gate run), attributed by the time the run
// was created after that completion. It also marks the other `workflow_run` starts of the release gate: since
// 2026-12-26 that workflow starts on `pull_request` alone, so only that run of it stays counted. The runs of the workflows that develop retired in favour of the Hub of
// agent.dfx.swiss (ADR-871 of DFXswiss/agent, phase 3: `ci after review 1`, `dfx pr guard`, `a38 pr event`) are not
// started any more either (RETIRED_WORKFLOWS). The runs of `Release pull request status` stay counted, also the one a
// completion of `a38 pr event` started, so the totals after err high. A value is a measurement of one run, never a
// limit: runner speed varies and a run's work depends on its change, so a total below the budget proves no hard
// maximum.
export type Run = {
  runId: number;
  workflow: string;
  event: 'push' | 'pull_request' | 'workflow_run' | 'workflow_dispatch' | 'issue_comment';
  seconds: number | null;
  dropped?: true;
};

/** The workflows develop retired (the Hub starts the light checks and judges A38). */
export const RETIRED_WORKFLOWS = ['ci after review 1', 'dfx pr guard', 'a38 pr event'];
export type Change = { branch: string; sha: string; what: string; runs: Run[] };

export const BUDGET_SECONDS = 600;

export const CHANGES: Change[] = [
  {
    branch: 'develop',
    sha: 'ea495c0104fdb7e2d0e749c1db5f338106fad0a6',
    what: 'push of #213, release pull request #207 updated',
    runs: [
      { runId: 50333677237, workflow: 'Wallet API CI', event: 'push', seconds: 230 },
      { runId: 50333677314, workflow: 'wallet-api DEV', event: 'push', seconds: 71 },
      { runId: 50333677332, workflow: 'Auto Release PR', event: 'push', seconds: 13 },
      { runId: 50333685924, workflow: 'Wallet API CI', event: 'pull_request', seconds: 249, dropped: true },
      { runId: 50333685899, workflow: 'a38 pr event', event: 'pull_request', seconds: 4 },
      { runId: 50333685954, workflow: 'Release PR author', event: 'pull_request', seconds: 2 },
      { runId: 50333685969, workflow: 'Release source branch', event: 'pull_request', seconds: 4 },
      { runId: 50333853439, workflow: 'Release pull request status', event: 'workflow_run', seconds: 16 },
      { runId: 50333904920, workflow: 'Release pull request status', event: 'workflow_run', seconds: 14 },
      { runId: 50334221693, workflow: 'Release pull request status', event: 'workflow_run', seconds: 15 },
      { runId: 50334221702, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 19 },
      { runId: 50334795160, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 12, dropped: true },
    ],
  },
  {
    branch: 'develop',
    sha: 'caceb5b5bc1d5a6bfec50254192acd0b1269207c',
    what: 'push of #211, release pull request #207 updated',
    runs: [
      { runId: 50292060642, workflow: 'Wallet API CI', event: 'push', seconds: 244 },
      { runId: 50292060493, workflow: 'wallet-api DEV', event: 'push', seconds: 64 },
      { runId: 50292060569, workflow: 'Auto Release PR', event: 'push', seconds: 9 },
      { runId: 50292066981, workflow: 'Wallet API CI', event: 'pull_request', seconds: 225, dropped: true },
      { runId: 50292067103, workflow: 'a38 pr event', event: 'pull_request', seconds: 3 },
      { runId: 50292067098, workflow: 'Release PR author', event: 'pull_request', seconds: 4 },
      { runId: 50292067000, workflow: 'Release source branch', event: 'pull_request', seconds: 3 },
      { runId: 50292100228, workflow: 'Release pull request status', event: 'workflow_run', seconds: 14 },
      { runId: 50292145336, workflow: 'Release pull request status', event: 'workflow_run', seconds: 15 },
      { runId: 50292145410, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 12 },
      { runId: 50292520604, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 18, dropped: true },
    ],
  },
  {
    branch: 'develop',
    sha: '914820f66a49b2dce5ac04a7ef76f3fa6f5242d1',
    what: 'push of #183, release pull request updated (slowest light run of the sample)',
    runs: [
      { runId: 49665203145, workflow: 'Wallet API CI', event: 'push', seconds: 296 },
      { runId: 49665203157, workflow: 'wallet-api DEV', event: 'push', seconds: 68 },
      { runId: 49665203146, workflow: 'Auto Release PR', event: 'push', seconds: 12 },
      { runId: 49665212908, workflow: 'Wallet API CI', event: 'pull_request', seconds: 267, dropped: true },
      { runId: 49665212975, workflow: 'a38 pr event', event: 'pull_request', seconds: 4 },
      { runId: 49665213062, workflow: 'Release PR author', event: 'pull_request', seconds: 3 },
      { runId: 49665212974, workflow: 'Release source branch', event: 'pull_request', seconds: 3 },
      { runId: 49665300784, workflow: 'Release pull request status', event: 'workflow_run', seconds: 12 },
      { runId: 49665486580, workflow: 'Release pull request status', event: 'workflow_run', seconds: 11 },
      { runId: 49665758629, workflow: 'Release pull request status', event: 'workflow_run', seconds: 14 },
      { runId: 49665758360, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 14 },
      { runId: 49666686003, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 13, dropped: true },
    ],
  },
  {
    branch: 'staging',
    sha: '428d29820223d19e0a370d42c122d2b2d25ff6e2',
    what: 'merge of release pull request #203, release pull request #200 updated',
    runs: [
      { runId: 49772230161, workflow: 'Wallet API CI', event: 'push', seconds: 256 },
      { runId: 49772230239, workflow: 'wallet-api STG', event: 'push', seconds: 149 },
      { runId: 49772230249, workflow: 'Auto Release PR', event: 'push', seconds: 17 },
      { runId: 49772240521, workflow: 'Wallet API CI', event: 'pull_request', seconds: 295, dropped: true },
      { runId: 49772240749, workflow: 'release gate', event: 'pull_request', seconds: 22 },
      { runId: 49772241078, workflow: 'a38 pr event', event: 'pull_request', seconds: 2 },
      { runId: 49772240886, workflow: 'Release PR author', event: 'pull_request', seconds: 3 },
      { runId: 49772240463, workflow: 'Release source branch', event: 'pull_request', seconds: 2 },
      { runId: 49772276420, workflow: 'release gate', event: 'workflow_run', seconds: 15, dropped: true },
      { runId: 49772769606, workflow: 'release gate', event: 'workflow_run', seconds: 12, dropped: true },
      { runId: 49772994182, workflow: 'release gate', event: 'workflow_run', seconds: 15, dropped: true },
      { runId: 49772302031, workflow: 'Release pull request status', event: 'workflow_run', seconds: 22 },
      { runId: 49772361319, workflow: 'Release pull request status', event: 'workflow_run', seconds: 10 },
      { runId: 49772361150, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 24 },
      { runId: 49772994168, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 13, dropped: true },
    ],
  },
  {
    branch: 'staging',
    sha: 'ed219b60cc9be0accd662427d485c188ef922b55',
    what: 'merge of release pull request #201, release pull request into main updated',
    runs: [
      { runId: 49662557389, workflow: 'Wallet API CI', event: 'push', seconds: 237 },
      { runId: 49662557534, workflow: 'wallet-api STG', event: 'push', seconds: 38 },
      { runId: 49662557568, workflow: 'Auto Release PR', event: 'push', seconds: 10 },
      { runId: 49662570208, workflow: 'Wallet API CI', event: 'pull_request', seconds: 218, dropped: true },
      { runId: 49662570217, workflow: 'release gate', event: 'pull_request', seconds: 20 },
      { runId: 49662570844, workflow: 'a38 pr event', event: 'pull_request', seconds: 4 },
      { runId: 49662570373, workflow: 'Release PR author', event: 'pull_request', seconds: 2 },
      { runId: 49662570458, workflow: 'Release source branch', event: 'pull_request', seconds: 2 },
      { runId: 49662693699, workflow: 'release gate', event: 'workflow_run', seconds: 17, dropped: true },
      { runId: 49663068882, workflow: 'release gate', event: 'workflow_run', seconds: 16, dropped: true },
      { runId: 49663118204, workflow: 'release gate', event: 'workflow_run', seconds: 10, dropped: true },
      { runId: 49662633249, workflow: 'Release pull request status', event: 'workflow_run', seconds: 12 },
      { runId: 49662693673, workflow: 'Release pull request status', event: 'workflow_run', seconds: 8 },
      { runId: 49662633413, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 24 },
      { runId: 49663118184, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 16, dropped: true },
      // in the window but not attributable to this push (a completion elsewhere); counted, so the total errs high
      { runId: 49663191667, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 43 },
    ],
  },
  {
    branch: 'main',
    sha: '4188024d5e3291952f507801220245447417499c',
    what: 'merge of release pull request #192 (the guard and release gate follow-ups of a main push skip their jobs)',
    runs: [
      { runId: 49560706349, workflow: 'Wallet API CI', event: 'push', seconds: 290 },
      { runId: 49560706461, workflow: 'wallet-api PRD', event: 'push', seconds: 44 },
      { runId: 49560706434, workflow: 'Ensure branches', event: 'push', seconds: 4 },
    ],
  },
  {
    branch: 'feature',
    sha: 'e57e78f7c58a8a9f4d1492117c7ed70b75d9bf55',
    what: 'pull request #215 into develop, one reviewed head (pushes before Review 1 start only skipped cancellers)',
    runs: [
      { runId: 50301944339, workflow: 'Wallet API CI', event: 'workflow_dispatch', seconds: 279 },
      // the gate and guard runs of this head were not read (API limit); the largest run of each kind stands in: the
      // gate and the guard on a comment from the samples of test/ci-workflows.fixtures.ts, the guard on a completion
      // from the runs read above
      { runId: 49682852780, workflow: 'ci after review 1', event: 'issue_comment', seconds: 11 },
      { runId: 50168815657, workflow: 'dfx pr guard', event: 'issue_comment', seconds: 62 },
      { runId: 49663191667, workflow: 'dfx pr guard', event: 'workflow_run', seconds: 43 },
    ],
  },
];

/** The runner seconds of a change; `after` leaves out the runs the current workflows no longer start. */
export function totalOf(change: Change, after: boolean): number {
  let total = 0;
  for (const run of change.runs) {
    if (after && (run.dropped || RETIRED_WORKFLOWS.includes(run.workflow))) continue;
    // unknown is never zero
    if (run.seconds === null || !Number.isInteger(run.seconds) || run.seconds < 0) {
      throw new Error(`run ${run.runId} of ${change.sha} has no measured runner time`);
    }
    total += run.seconds;
  }
  return total;
}

/** The budget errors of the recorded changes (empty when every change keeps the budget). */
export function budgetErrors(changes: Change[], after: boolean, budget = BUDGET_SECONDS): string[] {
  return changes
    .map((change) => ({ change, total: totalOf(change, after) }))
    .filter(({ total }) => total > budget)
    .map(({ change, total }) => `${change.branch} ${change.sha.slice(0, 8)}: ${total} s > ${budget} s`);
}
