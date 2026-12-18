// The CI workflow table (docs/ci-workflows.md) against the workflow files (.github/workflows/*.yml and *.yaml).
//
// The file is one table and nothing else, of five columns: the workflow (a short name linked to its YAML; one row may
// link several files that share the other cells, as the cancellers do), what starts it automatically for each of the
// branches main, staging and develop, and its mean active runtime. A branch cell names only automatic starts that run
// a job, as labels joined by ` + ` in the order of LABELS, or is `—`:
// - `push`: a push to that branch;
// - `PR`: a pull request into that branch (the target branch); `release PR`: only the release pull request into it
//   (develop -> staging, staging -> main, opened by github-actions[bot]), as its job conditions require;
// - `PR after Review 1`: a pull request into develop once its Review 1 comment exists (the gate ci-after-review-1.yml
//   starts on the comment and dispatches wallet-api-ci.yml by itself, so both count as automatic);
// - `schedule`, `comment`, `CI run`: schedule, issue_comment and workflow_run, which GitHub takes from the default
//   branch's file only, so they belong to the develop cell.
// Job conditions decide: expectedLabels() evaluates the `if` of every job with the expression reader of
// test/workflow-ci-rule.fixtures.ts for a push to the branch, an ordinary and a release pull request into it, a
// schedule, sample comments and sample workflow completions; a trigger whose every job is skipped gives no label.
// Every cell of a workflow that starts only by hand (workflow_dispatch), of a workflow disabled on GitHub (DISABLED)
// and of a canceller (every job skipped on every trigger) is `—`; a canceller's runtime is `—` as well.
// WORKFLOWS holds the canonical cells of every file and the digest of its full triggers and job conditions; the samples
// are in MEASUREMENTS. checkTable() fails when
// - a workflow file is linked by no row or by two, a link names no workflow file, or a row without a link is no
//   GitHub-managed workflow of DYNAMIC (a one-to-one match); also a file without a WORKFLOWS entry and an entry
//   without a file; also a workflow cell with any text beside its link (only `[Name](link)`, or the combined row
//   `Cancel: [a](link), [b](link)`, the group word from GROUPS);
// - a branch cell differs from the canonical cell of a file of its row (a swapped or missing branch included);
// - the digest of a file's `on` and the `if` of each of its jobs (digestOf) differs from WORKFLOWS: any change of an
//   event, activity type, branch, path, cron, input or job condition fails until its cells are reviewed and its digest
//   updated;
// - the canonical cells contradict the YAML (checkEntry);
// - the runtime cell is not `—` for a canceller, or not the mm:ss of the mean of the file's samples in MEASUREMENTS
//   (rounded to the nearest second, half up; `—` for an entry without a sample), or a file has no MEASUREMENTS entry;
// - anything but the table is in the file.
//
// The live settings below are no part of the repository and were read from the GitHub REST API on 2026-12-17:
// GET /repos/DFXswiss/wallet-api (default_branch develop) and GET /repos/DFXswiss/wallet-api/actions/workflows (every
// workflow with a file is active, so DISABLED is empty; there is no GitHub-managed dynamic workflow, so DYNAMIC is
// empty). The registration .github/workflows/full-stack-e2e.yml has no file and no run that counts and is not listed.
import { createHash } from 'crypto';
import {
  commentContext,
  evaluate,
  pullRequestContext,
  pushContext,
  reviewOneBody,
  scheduleContext,
  workflowRunContext,
} from './workflow-ci-rule.fixtures';

export const DEFAULT_BRANCH = 'develop';
export const BRANCHES = ['main', 'staging', 'develop'] as const;
export type Branch = (typeof BRANCHES)[number];
export const DISABLED: ReadonlySet<string> = new Set<string>();

// Measurements: samples of [run id, event, active seconds]. Method: GitHub REST API, cutoff 2026-12-17T22:14:17Z.
// Per workflow GET /repos/DFXswiss/wallet-api/actions/workflows/<file>/runs?status=success&per_page=100&created=
// 2026-11-18..<cutoff>; of these only first attempts (run_attempt 1, re-runs excluded), the most recent up to 20 whose
// successful jobs have a positive active time. Per run GET /actions/runs/<id>/jobs?per_page=100; the active time of a
// run is the length of the union of the start-to-end intervals of its successful jobs, so queue time and gaps between
// jobs are not counted and parallel jobs are not counted twice. Cancelled and failed runs and runs whose jobs were all
// skipped (no runner time) do not count. The mean is the arithmetic mean of the samples; the sample size is the length
// of each list. An empty list: no run counted (the cancellers, whose only job is always skipped).
// Reproduce: repeat the queries with the same filters and cutoff; later runs change the sample, so a new measurement
// replaces a whole list here and the table cell together. Limits: few samples for workflows that run rarely (n below
// 20), runner speed varies, and a run's work depends on its change, so the mean is no limit and no estimate of one run.
export type Sample = readonly [runId: number, event: string, seconds: number];
export const MEASUREMENTS: Record<string, readonly Sample[]> = {
  'a38-guard.yml': [
    [50168815657, 'issue_comment', 62],
    [50166186435, 'issue_comment', 38],
    [50164791571, 'issue_comment', 28],
    [50159087782, 'issue_comment', 55],
    [50151328755, 'schedule', 176],
    [50109018243, 'issue_comment', 59],
    [50096119507, 'schedule', 142],
    [50025755741, 'issue_comment', 52],
    [50024109576, 'schedule', 115],
    [50010193747, 'issue_comment', 54],
    [49995764356, 'issue_comment', 48],
    [49985656391, 'issue_comment', 44],
    [49977759639, 'issue_comment', 38],
    [49970962629, 'issue_comment', 48],
    [49962524296, 'schedule', 101],
    [49953973518, 'issue_comment', 50],
    [49941971268, 'issue_comment', 31],
    [49922773799, 'schedule', 102],
    [49891483895, 'issue_comment', 31],
    [49881548467, 'issue_comment', 35],
  ],
  'a38-pr-event.yml': [
    [49772241078, 'pull_request', 2],
    [49772186883, 'pull_request', 3],
    [49687735076, 'pull_request', 3],
    [49665212975, 'pull_request', 4],
    [49662570844, 'pull_request', 4],
    [49662513394, 'pull_request', 2],
    [49661584073, 'pull_request', 5],
    [49628382442, 'pull_request', 4],
    [49628044767, 'pull_request', 5],
    [49560656253, 'pull_request', 3],
    [49560353270, 'pull_request', 3],
    [49550816741, 'pull_request', 2],
    [49541065264, 'pull_request', 4],
    [49539667679, 'pull_request', 3],
    [49537853735, 'pull_request', 4],
    [49537341790, 'pull_request', 3],
    [49532883103, 'pull_request', 5],
    [49526946524, 'pull_request', 4],
    [49523420225, 'pull_request', 3],
    [49523142502, 'pull_request', 3],
  ],
  'auto-release-pr.yaml': [
    [50166417684, 'push', 15],
    [49772230249, 'push', 17],
    [49687724912, 'push', 8],
    [49665203146, 'push', 12],
    [49663359517, 'push', 14],
    [49662557568, 'push', 10],
    [49661570158, 'push', 10],
    [49650885141, 'push', 20],
    [49628457564, 'push', 9],
    [49628027255, 'push', 8],
    [49618754460, 'push', 8],
    [49586957486, 'push', 19],
    [49560584286, 'push', 17],
    [49560121930, 'push', 10],
    [49557877986, 'push', 17],
    [49541046411, 'push', 10],
    [49539979242, 'push', 17],
    [49539658526, 'push', 7],
    [49537843628, 'push', 8],
    [49537327631, 'push', 7],
  ],
  'cancel-heavy-wallet-api-heavy.yml': [],
  'cancel-light-wallet-api-ci.yml': [],
  'ci-after-review-1.yml': [
    [50168815515, 'issue_comment', 7],
    [50164791534, 'issue_comment', 7],
    [50159087776, 'issue_comment', 7],
    [50109018163, 'issue_comment', 7],
    [50025755640, 'issue_comment', 6],
    [50010193718, 'issue_comment', 6],
    [49995764303, 'issue_comment', 7],
    [49985656385, 'issue_comment', 8],
    [49977759636, 'issue_comment', 7],
    [49970962690, 'issue_comment', 6],
    [49953973533, 'issue_comment', 8],
    [49941971243, 'issue_comment', 8],
    [49891483734, 'issue_comment', 5],
    [49881548496, 'issue_comment', 7],
    [49827566386, 'issue_comment', 8],
    [49682852780, 'issue_comment', 11],
    [49677093996, 'issue_comment', 5],
    [49663536075, 'issue_comment', 6],
    [49659739259, 'issue_comment', 9],
    [49654005173, 'issue_comment', 6],
  ],
  'ensure-branches.yml': [
    [49560706434, 'push', 4],
    [49456133733, 'push', 6],
    [49326125378, 'push', 3],
    [49313029309, 'push', 4],
    [48528852083, 'push', 4],
    [48309132916, 'push', 6],
  ],
  'release-gate-main.yml': [
    [50154120831, 'schedule', 27],
    [50103288409, 'schedule', 19],
    [50028086353, 'schedule', 13],
    [49965431369, 'schedule', 13],
    [49926517769, 'schedule', 17],
    [49838969433, 'schedule', 17],
    [49772994182, 'workflow_run', 15],
    [49772769606, 'workflow_run', 12],
    [49772276420, 'workflow_run', 15],
    [49722570377, 'schedule', 19],
    [49663472780, 'workflow_run', 14],
    [49663118204, 'workflow_run', 10],
    [49663068882, 'workflow_run', 16],
    [49662693699, 'workflow_run', 17],
    [49629033546, 'workflow_run', 17],
    [49566852414, 'workflow_run', 6],
    [49561438976, 'workflow_run', 5],
    [49560776620, 'workflow_run', 7],
    [49560731887, 'workflow_run', 4],
    [49560666608, 'workflow_run', 7],
  ],
  'release-pr-author.yml': [
    [49772240886, 'pull_request', 3],
    [49772186996, 'pull_request', 5],
    [49687735173, 'pull_request', 3],
    [49665213062, 'pull_request', 3],
    [49662570373, 'pull_request', 2],
    [49662513787, 'pull_request', 2],
    [49661584074, 'pull_request', 3],
    [49628382319, 'pull_request', 3],
    [49628044589, 'pull_request', 4],
    [49560655955, 'pull_request', 4],
    [49560352970, 'pull_request', 5],
    [49550816812, 'pull_request', 4],
    [49541065141, 'pull_request', 4],
    [49539989081, 'pull_request', 3],
    [49539667695, 'pull_request', 4],
    [49537852779, 'pull_request', 3],
    [49537341545, 'pull_request', 4],
    [49532883180, 'pull_request', 4],
    [49526946460, 'pull_request', 3],
    [49523420251, 'pull_request', 3],
  ],
  'release-pr-status.yml': [
    [50161319606, 'schedule', 10],
    [50114041933, 'schedule', 10],
    [50047072212, 'schedule', 8],
    [49985547225, 'schedule', 9],
    [49938123363, 'schedule', 11],
    [49868966784, 'schedule', 15],
    [49772361319, 'workflow_run', 10],
    [49772302031, 'workflow_run', 22],
    [49772223714, 'workflow_run', 8],
    [49772216091, 'workflow_run', 16],
    [49744193850, 'schedule', 9],
    [49687761760, 'workflow_run', 14],
    [49665758629, 'workflow_run', 14],
    [49665486580, 'workflow_run', 11],
    [49665300784, 'workflow_run', 12],
    [49662693673, 'workflow_run', 8],
    [49662633249, 'workflow_run', 12],
    [49662537727, 'workflow_run', 9],
    [49662535795, 'workflow_run', 9],
    [49661663727, 'workflow_run', 10],
  ],
  'release-source-branch.yml': [
    [49772240463, 'pull_request', 2],
    [49772186935, 'pull_request', 2],
    [49687735145, 'pull_request', 5],
    [49665212974, 'pull_request', 3],
    [49662570458, 'pull_request', 2],
    [49662513395, 'pull_request', 3],
    [49661584199, 'pull_request', 5],
    [49628382368, 'pull_request', 4],
    [49628044894, 'pull_request', 3],
    [49618768607, 'pull_request', 3],
    [49560655838, 'pull_request', 3],
    [49560602342, 'pull_request', 3],
    [49560352980, 'pull_request', 2],
    [49550816998, 'pull_request', 2],
    [49541065254, 'pull_request', 4],
    [49539989570, 'pull_request', 2],
    [49537852823, 'pull_request', 2],
    [49537341542, 'pull_request', 2],
    [49532883372, 'pull_request', 3],
    [49526946463, 'pull_request', 2],
  ],
  'wallet-api-ci.yml': [
    [50168841016, 'workflow_dispatch', 161],
    [50166417749, 'push', 159],
    [50164829220, 'workflow_dispatch', 199],
    [50159113161, 'workflow_dispatch', 180],
    [50109138665, 'workflow_dispatch', 233],
    [50025774252, 'workflow_dispatch', 206],
    [50010211856, 'workflow_dispatch', 206],
    [49995783074, 'workflow_dispatch', 143],
    [49985687929, 'workflow_dispatch', 169],
    [49977778174, 'workflow_dispatch', 166],
    [49970979231, 'workflow_dispatch', 147],
    [49953992546, 'workflow_dispatch', 166],
    [49941994182, 'workflow_dispatch', 176],
    [49891507325, 'workflow_dispatch', 203],
    [49827597154, 'workflow_dispatch', 178],
    [49772240521, 'pull_request', 223],
    [49772230161, 'push', 169],
    [49687735066, 'pull_request', 134],
    [49687724916, 'push', 156],
    [49665212908, 'pull_request', 216],
  ],
  'wallet-api-dev.yml': [
    [50166418025, 'push', 158],
    [49687724922, 'push', 59],
    [49665203157, 'push', 68],
    [49663359607, 'push', 64],
    [49661570277, 'push', 74],
    [49650884991, 'push', 66],
    [49628027400, 'push', 55],
    [49618754776, 'push', 63],
    [49586957172, 'push', 84],
    [49560122013, 'push', 82],
    [49557878136, 'push', 59],
    [49541046421, 'push', 55],
    [49539979266, 'push', 66],
    [49539658252, 'push', 76],
    [49532874920, 'push', 61],
    [49526934739, 'push', 55],
    [49523408760, 'push', 63],
    [49523317970, 'push', 70],
    [49523231177, 'push', 60],
    [49523060350, 'push', 84],
  ],
  'wallet-api-heavy.yml': [
    [49662605819, 'workflow_dispatch', 250],
    [49460460147, 'workflow_dispatch', 238],
    [49404137498, 'workflow_dispatch', 246],
    [48987309456, 'workflow_dispatch', 297],
    [48938951751, 'workflow_dispatch', 245],
    [48896288727, 'workflow_dispatch', 203],
  ],
  'wallet-api-prd.yml': [
    [49560706461, 'push', 44],
    [49456133738, 'push', 37],
    [49326125298, 'push', 44],
    [49313029342, 'push', 35],
  ],
  'wallet-api-stg.yml': [
    [49772230239, 'push', 149],
    [49662557534, 'push', 38],
    [49628457533, 'push', 35],
    [49560583920, 'push', 39],
    [49550863810, 'push', 36],
    [49456039550, 'push', 30],
    [49341809829, 'push', 36],
    [49325240238, 'push', 33],
    [49312486875, 'push', 33],
    [48526649185, 'push', 34],
  ],
};

export const NONE = '—';
export type Cells = Record<Branch, string>;
export type WorkflowEntry = Cells & { digest: string };
export type DynamicEntry = Cells & { name: string };
const cells = (main: string, staging: string, develop: string): Cells => ({ main, staging, develop });
const OFF = cells(NONE, NONE, NONE);
const RELEASE = cells('release PR', 'release PR', NONE);

// GitHub-managed workflows without a file that run today: the workflow cell and the branch cells of their row. None.
export const DYNAMIC: Record<string, DynamicEntry> = {};

// The canonical branch cells and the digest (digestOf) of every workflow file.
export const WORKFLOWS: Record<string, WorkflowEntry> = {
  'a38-guard.yml': { ...cells(NONE, NONE, 'schedule + comment + CI run'), digest: 'bbcb9ceda88ab336' },
  'a38-pr-event.yml': { ...RELEASE, digest: 'a767fce42457f2b6' },
  'auto-release-pr.yaml': { ...cells(NONE, 'push', 'push'), digest: '1752b9f8c6e0f52b' },
  'cancel-heavy-wallet-api-heavy.yml': { ...OFF, digest: 'ce59d08f786724d5' },
  'cancel-light-wallet-api-ci.yml': { ...OFF, digest: '752eae41d2d750b1' },
  'ci-after-review-1.yml': { ...cells(NONE, NONE, 'PR after Review 1'), digest: 'fdf22b084fa77a84' },
  'ensure-branches.yml': { ...cells('push', NONE, NONE), digest: '3373b42b2170f75e' },
  'release-gate-main.yml': { ...cells('release PR', NONE, 'schedule + comment + CI run'), digest: '3c327c67c9a3f0c8' },
  'release-pr-author.yml': { ...RELEASE, digest: '5fed27fcc1c7527a' },
  'release-pr-status.yml': { ...cells(NONE, NONE, 'schedule + CI run'), digest: '56d48012433c58d5' },
  'release-source-branch.yml': { ...RELEASE, digest: 'bcdd0c53563fc784' },
  // No release PR label: a release pull request takes the push run of its head commit (default CI budget).
  'wallet-api-ci.yml': { ...cells('push', 'push', 'push + PR after Review 1'), digest: 'b3bd3ee30e65c854' },
  'wallet-api-dev.yml': { ...cells(NONE, NONE, 'push'), digest: '4938d21d3f35bde5' },
  'wallet-api-heavy.yml': { ...OFF, digest: 'e5731cf138b6db96' },
  'wallet-api-prd.yml': { ...cells('push', NONE, NONE), digest: 'be428219addebee5' },
  'wallet-api-stg.yml': { ...cells(NONE, 'push', NONE), digest: 'f829d7b9bb94f0f8' },
};

export const HEADER = ['Workflow', ...BRANCHES, 'Ø mm:ss'];
export const LABELS = ['push', 'PR', 'release PR', 'PR after Review 1', 'schedule', 'comment', 'CI run'];

// The head branch of the release pull request into a branch (none into develop).
const RELEASE_HEAD: Partial<Record<Branch, string>> = { staging: 'develop', main: 'staging' };

// Sample comments and workflow completions on the default branch: any of them that runs a job is an automatic start.
const COMMENTS = [
  { body: 'Looks good.', association: 'COLLABORATOR' },
  { body: reviewOneBody('a'.repeat(40)), association: 'COLLABORATOR' },
  { body: '<!-- A38-REVIEW:v1 -->', userType: 'Bot', login: 'dfx-agent[bot]', association: 'NONE' },
  { body: '<!-- A38-RELEASE-RECORD:v1 {} -->', association: 'MEMBER' },
];
const COMPLETIONS = [
  { event: 'workflow_dispatch', conclusion: 'success' },
  { event: 'pull_request', conclusion: 'success', branch: 'develop' },
  { event: 'pull_request', conclusion: 'success', branch: 'staging' },
  { event: 'push', conclusion: 'success', branch: 'staging' },
  { event: 'push', conclusion: 'failure', branch: 'staging' },
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Doc = { on?: any; jobs?: Record<string, { if?: unknown; [key: string]: unknown }>; [key: string]: unknown };

export function formatMean(seconds: number): string {
  const s = Math.round(seconds);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function meanOf(samples: readonly Sample[]): number | null {
  if (samples.length === 0) return null;
  return samples.reduce((sum, [, , seconds]) => sum + seconds, 0) / samples.length;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value ?? null;
}

/** SHA-256 (first 16 hex digits) of the canonical JSON of `on` and the `if` of every job (null without one). */
export function digestOf(doc: Doc): string {
  const ifs = Object.fromEntries(Object.entries(doc.jobs ?? {}).map(([id, j]) => [id, j.if ?? null]));
  const text = JSON.stringify(canonical({ on: doc.on, ifs }));
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function eventsOf(on: unknown): Record<string, unknown> {
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [e, null]));
  return (on as Record<string, unknown>) ?? {};
}

/** Every job is skipped on every trigger (`if: false`): no runner time. */
export function isCanceller(doc: Doc): boolean {
  const jobs = Object.values(doc.jobs ?? {});
  return jobs.length > 0 && jobs.every((j) => j.if === false || String(j.if).trim() === 'false');
}

export function isManualOnly(doc: Doc): boolean {
  const events = Object.keys(eventsOf(doc.on));
  return events.length > 0 && events.every((e) => e === 'workflow_dispatch');
}

function globMatches(pattern: string, branch: string): boolean {
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`).test(branch);
}

/**
 * Whether the branch filter of a push or pull_request trigger matches a branch, as GitHub reads it: the patterns of
 * `branches` in order, a later `!pattern` excluding what an earlier one included; `branches-ignore` excludes; a push
 * filter that names only `tags` or `tags-ignore` starts no run for a branch.
 */
export function matches(cfg: unknown, branch: string): boolean {
  const filter = (cfg ?? {}) as Record<string, string[] | undefined>;
  if (filter.branches) {
    let matched = false;
    for (const pattern of filter.branches) {
      if (pattern.startsWith('!')) {
        if (globMatches(pattern.slice(1), branch)) matched = false;
      } else if (globMatches(pattern, branch)) matched = true;
    }
    return matched;
  }
  if (filter['branches-ignore']) return !filter['branches-ignore'].some((p) => globMatches(p, branch));
  return !(filter.tags || filter['tags-ignore']);
}

/** Whether at least one job runs for the event: a job without `if`, or one whose `if` is true. */
function anyJobRuns(doc: Doc, context: Record<string, unknown>): boolean {
  return Object.values(doc.jobs ?? {}).some((j) => j.if === undefined || j.if === null || !!evaluate(j.if, context));
}

/**
 * The labels the YAML gives a branch cell, by the rules at the top of this file: none for a workflow that starts only
 * by hand, is disabled on GitHub or only skips.
 */
export function expectedLabels(file: string, doc: Doc, branch: Branch, disabled = DISABLED): string[] {
  const on = eventsOf(doc.on);
  const labels = new Set<string>();
  if (isManualOnly(doc) || disabled.has(file) || isCanceller(doc)) return [];
  if ('push' in on && matches(on.push, branch) && anyJobRuns(doc, pushContext(branch))) labels.add('push');
  if ('pull_request' in on && matches(on.pull_request, branch)) {
    const ordinary = pullRequestContext({ head: 'feature', base: branch, author: 'someone', draft: false });
    const head = RELEASE_HEAD[branch];
    if (anyJobRuns(doc, ordinary)) labels.add('PR');
    else if (head && anyJobRuns(doc, pullRequestContext({ head, base: branch }))) labels.add('release PR');
  }
  if (branch === DEFAULT_BRANCH) {
    const ifs = Object.values(doc.jobs ?? {})
      .map((j) => String(j.if))
      .join('\n');
    const dispatch = on.workflow_dispatch as { inputs?: Record<string, unknown> } | null | undefined;
    const gate = ifs.includes('First review with ') || 'head' in (dispatch?.inputs ?? {});
    if (gate) labels.add('PR after Review 1');
    if ('schedule' in on && anyJobRuns(doc, scheduleContext())) labels.add('schedule');
    if ('issue_comment' in on && !gate && COMMENTS.some((c) => anyJobRuns(doc, commentContext(c)))) {
      labels.add('comment');
    }
    if ('workflow_run' in on && COMPLETIONS.some((r) => anyJobRuns(doc, workflowRunContext(r)))) labels.add('CI run');
  }
  return LABELS.filter((l) => labels.has(l));
}

export function parseCell(cell: string): { labels?: string[]; error?: string } {
  if (cell === NONE) return { labels: [] };
  const parts = cell.split(' + ');
  const bad = parts.find((p) => !LABELS.includes(p));
  if (bad !== undefined) return { error: `unknown label "${bad}" (allowed: ${LABELS.join(', ')}, ${NONE})` };
  if (new Set(parts).size !== parts.length) return { error: `a label repeats in "${cell}"` };
  const ordered = LABELS.filter((l) => parts.includes(l));
  if (ordered.join(' + ') !== cell) return { error: `labels out of order in "${cell}" (order: ${LABELS.join(', ')})` };
  return { labels: parts };
}

/** The errors of a WORKFLOWS entry against its YAML. */
export function checkEntry(file: string, doc: Doc, entry: WorkflowEntry, disabled: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  const actual = digestOf(doc);
  if (entry.digest !== actual) {
    errors.push(`${file}: triggers or job conditions changed (digest ${actual}); review its cells and digest`);
  }
  for (const branch of BRANCHES) {
    const cell = parseCell(entry[branch]);
    if (cell.error) {
      errors.push(`${file} ${branch}: ${cell.error}`);
      continue;
    }
    const want = expectedLabels(file, doc, branch, disabled).join(' + ') || NONE;
    if (want !== entry[branch]) errors.push(`${file} ${branch}: the YAML gives "${want}", the cell "${entry[branch]}"`);
  }
  return errors;
}

/** The rows of the table; the file holds nothing else. */
export function parseTable(md: string): { rows: { line: number; cells: string[] }[]; errors: string[] } {
  const errors: string[] = [];
  const rows: { line: number; cells: string[] }[] = [];
  let header: string[] | null = null;
  md.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    if (!line.startsWith('|')) {
      errors.push(`line ${i + 1}: the file holds only the table: ${line}`);
      return;
    }
    const parts = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => c.trim());
    if (!header) header = parts;
    else if (parts.every((c) => /^:?-+:?$/.test(c))) return;
    else rows.push({ line: i + 1, cells: parts });
  });
  if (!header || (header as string[]).join('|') !== HEADER.join('|')) {
    errors.push(`the table header must be: ${HEADER.join(' | ')}`);
  }
  return { rows, errors };
}

// A workflow cell: one link whose name is words, or a group word of GROUPS and a colon before two or more such links.
// Each group word names what every file of its row must be; the only group today is the cancellers' row. A new group
// word is added here with its test.
export const GROUPS: Record<string, { what: string; holds: (doc: Doc) => boolean }> = {
  Cancel: { what: 'canceller (every job skipped)', holds: isCanceller },
};
const LINK = String.raw`\[[A-Za-z0-9]+(?: [A-Za-z0-9]+)*\]\([^)\s]+\)`;
const SINGLE_LINK = new RegExp(`^${LINK}$`);
const COMBINED_LINKS = new RegExp(`^(${Object.keys(GROUPS).join('|')}): ${LINK}(?:, ${LINK})+$`);

/** The files a workflow cell links (with the group word of a combined row), or the GitHub-managed workflow it names. */
function filesOf(
  cell: string,
  dynamic: Record<string, DynamicEntry>,
): { files?: string[]; group?: string; error?: string } {
  const links = [...cell.matchAll(/\[[^\]]+\]\(([^)]*)\)/g)].map((m) => m[1]);
  if (links.length === 0) {
    const file = Object.keys(dynamic).find((f) => dynamic[f].name === cell);
    return file ? { files: [file] } : { error: `"${cell}" links no workflow file and is no GitHub-managed workflow` };
  }
  // Nothing but the link: `[Name](path)`, or the combined row `Group: [a](path), [b](path)`; no text beside a link.
  const combined = COMBINED_LINKS.exec(cell);
  if (!(SINGLE_LINK.test(cell) || combined)) {
    const groups = Object.keys(GROUPS).join('|');
    return { error: `"${cell}" must be only [name](link) or ${groups}: [a](link), [b](link)` };
  }
  const bad = links.find((l) => !/^\.\.\/\.github\/workflows\/[^/]+\.ya?ml$/.test(l));
  if (bad) return { error: `link ${bad} is not ../.github/workflows/<file>.yml or .yaml` };
  return { files: links.map((l) => l.slice('../.github/workflows/'.length)), group: combined?.[1] };
}

export interface CheckOptions {
  measurements?: Record<string, readonly Sample[]>;
  dynamic?: Record<string, DynamicEntry>;
  workflows?: Record<string, WorkflowEntry>;
  disabled?: ReadonlySet<string>;
}

/** files: { '<file name>': <parsed YAML> } of every *.yml and *.yaml under .github/workflows. */
export function checkTable(md: string, files: Record<string, Doc>, opts: CheckOptions = {}): string[] {
  const measurements = opts.measurements ?? MEASUREMENTS;
  const dynamic = opts.dynamic ?? DYNAMIC;
  const workflows = opts.workflows ?? WORKFLOWS;
  const disabled = opts.disabled ?? DISABLED;
  const { rows, errors } = parseTable(md);
  const seen = new Set<string>();
  for (const { line, cells: row } of rows) {
    const at = `line ${line}`;
    if (row.length !== HEADER.length) {
      errors.push(`${at}: ${row.length} cells, expected ${HEADER.length}`);
      continue;
    }
    const [wfCell, ...rest] = row;
    const meanCell = rest[BRANCHES.length];
    const linked = filesOf(wfCell, dynamic);
    if (linked.error || !linked.files) {
      errors.push(`${at}: ${linked.error}`);
      continue;
    }
    for (const file of linked.files) {
      if (seen.has(file)) {
        errors.push(`${at}: ${file} is in two rows`);
        continue;
      }
      seen.add(file);
      const isDynamic = file in dynamic;
      if (!isDynamic && !files[file]) {
        errors.push(`${at}: ${file} is no file under .github/workflows`);
        continue;
      }
      if (linked.group && !(files[file] && GROUPS[linked.group].holds(files[file]))) {
        errors.push(`${at}: ${file} is in the ${linked.group} row but is no ${GROUPS[linked.group].what}`);
      }
      const entry = isDynamic ? dynamic[file] : workflows[file];
      if (!entry) errors.push(`${at}: WORKFLOWS has no entry for ${file}`);
      else {
        BRANCHES.forEach((branch, i) => {
          if (rest[i] !== entry[branch]) errors.push(`${at}: ${branch} of ${file} must be: ${entry[branch]}`);
        });
      }
      if (!isDynamic && isCanceller(files[file])) {
        if (meanCell !== NONE) errors.push(`${at}: ${file} has only skipped jobs: ${NONE}`);
        continue;
      }
      const samples = measurements[file];
      if (!samples) {
        errors.push(`${at}: no measurement for ${file}`);
        continue;
      }
      const mean = meanOf(samples);
      const want = mean === null ? NONE : formatMean(mean);
      if (meanCell !== want) errors.push(`${at}: ${file} must show ${want} as measured, not ${meanCell}`);
    }
  }
  for (const file of Object.keys(files)) {
    if (!seen.has(file)) errors.push(`missing row for ${file}`);
    if (workflows[file]) errors.push(...checkEntry(file, files[file], workflows[file], disabled));
  }
  for (const file of Object.keys(dynamic)) if (!seen.has(file)) errors.push(`missing row for ${file}`);
  for (const file of Object.keys(workflows)) if (!(file in files)) errors.push(`WORKFLOWS entry ${file} has no file`);
  for (const file of disabled) if (!(file in files)) errors.push(`DISABLED entry ${file} has no file`);
  for (const [file, samples] of Object.entries(measurements)) {
    if (!(file in files) && !(file in dynamic)) errors.push(`measurement for ${file}, which is no workflow`);
    else if (file in files && isCanceller(files[file]) && samples.length > 0) {
      errors.push(`measurement for ${file}, whose jobs only skip`);
    }
    errors.push(...checkSamples(file, samples));
  }
  return errors;
}

/** Up to 20 samples, each a unique positive run id, an event name and a positive whole number of seconds. */
export function checkSamples(file: string, samples: readonly Sample[]): string[] {
  const errors: string[] = [];
  if (samples.length > 20) errors.push(`${file}: ${samples.length} samples, at most 20`);
  const ids = new Set<number>();
  for (const [id, event, seconds] of samples) {
    if (!Number.isSafeInteger(id) || id <= 0) errors.push(`${file}: invalid run id ${id}`);
    if (ids.has(id)) errors.push(`${file}: run ${id} counted twice`);
    ids.add(id);
    if (typeof event !== 'string' || !/^[a-z_]+$/.test(event)) errors.push(`${file}: invalid event of run ${id}`);
    if (!Number.isInteger(seconds) || seconds <= 0) errors.push(`${file}: invalid active seconds of run ${id}`);
  }
  return errors;
}
