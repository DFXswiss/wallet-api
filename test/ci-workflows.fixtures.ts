// The CI workflow table (docs/ci-workflows.md) against the workflow files (.github/workflows/*.yml and *.yaml).
//
// The shape of the table and its limits are defined in the A38 method (docs/a38.md of DFXswiss/agent). The file is one
// table and, below it, one line with the workflows that start nothing by themselves. The table names the workflow (a
// short name linked to its YAML), then has one column for a pull request into develop and one for each branch. A cell is
// - the mean time of a run there from its start to its end, waiting for a runner included, such as `3.9 min`;
// - the same in round brackets for the jobs that carry out a deployment (DEPLOY_JOBS): `(1.8 min)`. A workflow with both
//   shows both, `0.4 min (6.0 min)`. A time in brackets counts neither for a limit nor for the total;
// - `not measured` where a run starts by itself and no time of it is recorded, `(not measured)` for a deployment;
// - `–` where nothing runs by itself.
// The release pull request into staging or main is in the column of that branch, and schedule, issue_comment and
// workflow_run, which GitHub takes from the default branch's file only, are in the column develop. The last row, `Total`,
// is the sum of the times of a column without those in brackets, with `≥` while one of them is not measured.
//
// WORKFLOWS holds what starts every file by itself on a branch, as labels joined by ` + ` in the order of LABELS, or `—`:
// - `push`: a push to that branch;
// - `PR`: a pull request into that branch (the target branch); `release PR`: only the release pull request into it
//   (develop -> staging, staging -> main, opened by github-actions[bot]), as its job conditions require;
// - `PR after Review 1`: a pull request into develop once the Review 1 record of its head exists (the Hub of
//   agent.dfx.swiss dispatches wallet-api-ci.yml with the inputs pr and head by itself, so it counts as automatic);
// - `schedule`, `comment`, `CI run`: schedule, issue_comment and workflow_run.
// Job conditions decide: expectedLabels() evaluates the `if` of every job with the expression reader of
// test/workflow-ci-rule.fixtures.ts for a push to the branch, an ordinary and a release pull request into it, a
// schedule, sample comments and sample workflow completions; a trigger whose every job is skipped gives no label.
// A workflow that starts only by hand (workflow_dispatch), one disabled on GitHub (DISABLED) and a canceller (every job
// skipped on every trigger) start nothing by themselves.
// WORKFLOWS also holds the digest of the full triggers and job conditions; the recorded times are in READINGS.
// checkTable() fails when
// - a workflow file is named nowhere or twice, a link names no workflow file, or a row without a link is no
//   GitHub-managed workflow of DYNAMIC (a one-to-one match); also a file without a WORKFLOWS entry and an entry
//   without a file; also a workflow cell with any text beside its link (only `[Name](link)`);
// - a workflow that starts nothing by itself has a row, or one that starts by itself is in the line below the table;
// - a cell differs from the recorded time of a file of its row, or from the dash where nothing starts by itself;
// - the last row is not the total of each column;
// - a time is recorded where nothing runs by itself, in brackets for a workflow without a deployment job, or with more
//   than one decimal;
// - the digest of a file's `on` and the `if` of each of its jobs (digestOf) differs from WORKFLOWS: any change of an
//   event, activity type, branch, path, cron, input or job condition fails until its starts are reviewed and its digest
//   updated;
// - WORKFLOWS contradicts the YAML (checkEntry);
// - anything but the table and that line is in the file, or the table is not one unbroken Markdown table.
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

// The columns of the table, and the jobs that carry out a deployment: the build and publication of an image that is
// deployed, and the tag that rolls it out. The other jobs of such a workflow are checks.
export const COLUMNS = ['PR', 'develop', 'staging', 'main'] as const;
export type Column = (typeof COLUMNS)[number];
export const DEPLOY_JOBS: Record<string, readonly string[]> = {
  'breez-lnurl-image.yml': ['build', 'publish'],
  'wallet-api-dev.yml': ['build-and-push', 'promote'],
  'wallet-api-stg.yml': ['build-and-push', 'promote'],
  'wallet-api-prd.yml': ['build-and-push', 'promote'],
};

// The recorded times: the mean in minutes of the recent successful runs from their start to their end, `runs` how many
// (null: not recorded), read from the list of runs on GitHub on 2027-01-02. `checks` is the time of the jobs that carry
// out no deployment, `deployment` that of the others. A column where the file runs and that is missing here is not
// measured.
export interface Reading {
  checks?: number;
  deployment?: number;
  runs: number | null;
}
export type Readings = Record<string, Partial<Record<Column, Reading>>>;
export const READINGS: Readings = {
  'wallet-api-ci.yml': { PR: { checks: 3.9, runs: 120 }, develop: { checks: 3.7, runs: 22 } },
  'wallet-api-dev.yml': { develop: { deployment: 1.8, runs: null } },
};

// The limits of the A38 method in minutes: one run, and the total of a column.
export const MAX_RUN = 3;
export const MAX_TOTAL = 10;

// No start in WORKFLOWS, and no run in a cell of the table.
export const NONE = '—';
export const DASH = '–';
export const NOT_MEASURED = 'not measured';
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
  'auto-release-pr.yaml': { ...cells(NONE, 'push', 'push'), digest: '1752b9f8c6e0f52b' },
  'breez-lnurl-image.yml': { ...cells(NONE, NONE, 'push'), digest: '289779ec51497375' },
  'cancel-light-wallet-api-ci.yml': { ...OFF, digest: '752eae41d2d750b1' },
  'ensure-branches.yml': { ...cells('push', NONE, NONE), digest: '3373b42b2170f75e' },
  'release-gate-main.yml': { ...cells('release PR', NONE, NONE), digest: 'dd7c0427c607a0ad' },
  'release-pr-author.yml': { ...RELEASE, digest: '5fed27fcc1c7527a' },
  'release-pr-status.yml': { ...cells(NONE, NONE, 'schedule + CI run'), digest: '3c244bfc714b8b48' },
  'release-source-branch.yml': { ...RELEASE, digest: 'bcdd0c53563fc784' },
  // No release PR label: a release pull request takes the push run of its head commit (default CI budget).
  'wallet-api-ci.yml': { ...cells('push', 'push', 'push + PR after Review 1'), digest: 'a2bf0ce9dcbfc3d1' },
  'wallet-api-dev.yml': { ...cells(NONE, NONE, 'push'), digest: '4938d21d3f35bde5' },
  'wallet-api-prd.yml': { ...cells('push', NONE, NONE), digest: 'be428219addebee5' },
  'wallet-api-stg.yml': { ...cells(NONE, 'push', NONE), digest: 'f829d7b9bb94f0f8' },
};

export const HEADER = ['Workflow', ...COLUMNS];
export const TOTAL = 'Total';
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

/** Whether a workflow starts by itself in a column, by its branch cells of WORKFLOWS. */
export function startsIn(entry: Cells, column: Column): boolean {
  if (column === 'staging' || column === 'main') return entry[column] !== NONE;
  const pr = ['PR', 'PR after Review 1'];
  return (parseCell(entry.develop).labels ?? []).some((label) => pr.includes(label) === (column === 'PR'));
}

/** Which jobs a workflow has: some that carry out a deployment, some that do not. */
export interface Parts {
  deploys: boolean;
  checks: boolean;
}
export function partsOf(file: string, files: Record<string, Doc>, deployJobs = DEPLOY_JOBS): Parts {
  const jobs = Object.keys(files[file]?.jobs ?? {});
  const deploying = jobs.filter((job) => (deployJobs[file] ?? []).includes(job));
  return { deploys: deploying.length > 0, checks: deploying.length === 0 || deploying.length < jobs.length };
}

/** The cell of a workflow where it starts by itself. */
export function timeCell(reading: Reading | undefined, { deploys, checks }: Parts): string {
  const shown = (minutes?: number) => (minutes === undefined ? NOT_MEASURED : `${minutes.toFixed(1)} min`);
  return [checks ? shown(reading?.checks) : '', deploys ? `(${shown(reading?.deployment)})` : '']
    .filter(Boolean)
    .join(' ');
}

/** The measured time of a column without the deployments in minutes; null when no cell counts. */
export function totalOf(column: Column, readings: Readings): number | null {
  const counted = Object.values(readings).flatMap((byColumn) => byColumn[column]?.checks ?? []);
  return counted.length === 0 ? null : counted.reduce((sum, minutes) => sum + Math.round(minutes * 10), 0) / 10;
}

/** The cell of a total: `hasGap` when one of the cells that count is not measured. */
export function totalCell(total: number | null, hasGap: boolean): string {
  if (total === null) return hasGap ? NOT_MEASURED : DASH;
  return `${hasGap ? '≥ ' : ''}${total.toFixed(1)} min`;
}

/** What is over a limit of the A38 method: every run and every total, by file and column. */
export function overLimits(readings: Readings = READINGS): string[] {
  const over: string[] = [];
  for (const column of COLUMNS) {
    for (const [file, byColumn] of Object.entries(readings)) {
      const checks = byColumn[column]?.checks ?? 0;
      if (checks > MAX_RUN) over.push(`${file} ${column}: ${checks.toFixed(1)} min, at most ${MAX_RUN}`);
    }
    const total = totalOf(column, readings) ?? 0;
    if (total > MAX_TOTAL) over.push(`${TOTAL} ${column}: ${total.toFixed(1)} min, at most ${MAX_TOTAL}`);
  }
  return over;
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

/** The rows of the table and the files the line below it names; the file holds nothing else. */
export function parseTable(md: string): {
  rows: { line: number; cells: string[] }[];
  idle: string[];
  errors: string[];
} {
  const errors: string[] = [];
  const rows: { line: number; cells: string[] }[] = [];
  const idle: string[] = [];
  const last = md.trimEnd().split('\n').length - 1;
  let header: string[] | null = null;
  let previous = -1;
  let separated = false;
  md.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    if (i === last && rows.length > 0 && IDLE_LINE.test(line)) {
      idle.push(...[...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
      return;
    }
    if (!line.startsWith('|')) {
      errors.push(`line ${i + 1}: the file holds only the table and the line of what starts nothing: ${line}`);
      return;
    }
    const parts = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => c.trim());
    // GitHub renders one table only from a header, a separator of as many cells right below it, and unbroken rows.
    if (header && i !== previous + 1) errors.push(`line ${i + 1}: a gap splits the table`);
    const first = header !== null && !separated;
    previous = i;
    if (!header) {
      header = parts;
      return;
    }
    const separator = parts.every((c) => /^:?-+:?$/.test(c));
    if (first) {
      separated = true;
      if (!separator || parts.length !== HEADER.length) {
        errors.push(`line ${i + 1}: a separator of ${HEADER.length} cells must follow the header`);
      }
      if (separator) return;
    }
    rows.push({ line: i + 1, cells: parts });
  });
  if (!header || (header as string[]).join('|') !== HEADER.join('|')) {
    errors.push(`the table header must be: ${HEADER.join(' | ')}`);
  }
  return { rows, idle, errors };
}

// The line below the table, and a workflow cell: one link whose name is words, and nothing beside it.
const IDLE_LINE = /^Starts nothing by itself: `[^`\s]+`(?:, `[^`\s]+`)*\.$/;
const LINK = /^\[[A-Za-z0-9]+(?: [A-Za-z0-9]+)*\]\(([^)\s]+)\)$/;

/** The file a workflow cell links, or the GitHub-managed workflow it names. */
function fileOf(cell: string, dynamic: Record<string, DynamicEntry>): { file?: string; error?: string } {
  if (!cell.includes('](')) {
    const file = Object.keys(dynamic).find((f) => dynamic[f].name === cell);
    return file ? { file } : { error: `"${cell}" links no workflow file and is no GitHub-managed workflow` };
  }
  const link = LINK.exec(cell)?.[1];
  if (!link) return { error: `"${cell}" must be only [name](link)` };
  if (!/^\.\.\/\.github\/workflows\/[^/]+\.ya?ml$/.test(link)) {
    return { error: `link ${link} is not ../.github/workflows/<file>.yml or .yaml` };
  }
  return { file: link.slice('../.github/workflows/'.length) };
}

export interface CheckOptions {
  readings?: Readings;
  deployJobs?: Record<string, readonly string[]>;
  dynamic?: Record<string, DynamicEntry>;
  workflows?: Record<string, WorkflowEntry>;
  disabled?: ReadonlySet<string>;
}

/** files: { '<file name>': <parsed YAML> } of every *.yml and *.yaml under .github/workflows. */
export function checkTable(md: string, files: Record<string, Doc>, opts: CheckOptions = {}): string[] {
  const readings = opts.readings ?? READINGS;
  const deployJobs = opts.deployJobs ?? DEPLOY_JOBS;
  const dynamic = opts.dynamic ?? DYNAMIC;
  const workflows = opts.workflows ?? WORKFLOWS;
  const disabled = opts.disabled ?? DISABLED;
  const { rows, idle, errors } = parseTable(md);
  const entryOf = (file: string): Cells | undefined => dynamic[file] ?? workflows[file];
  const starts = (file: string) => COLUMNS.some((column) => startsIn(entryOf(file) ?? OFF, column));
  const known = [...Object.keys(files), ...Object.keys(dynamic)];
  const seen = new Set<string>();
  const last = rows[rows.length - 1];
  if (last?.cells[0] !== TOTAL) errors.push(`the last row must be ${TOTAL}`);
  for (const { line, cells: row } of rows) {
    const at = `line ${line}`;
    if (row.length !== HEADER.length) {
      errors.push(`${at}: ${row.length} cells, expected ${HEADER.length}`);
      continue;
    }
    const [wfCell, ...rest] = row;
    if (line === last.line && wfCell === TOTAL) {
      COLUMNS.forEach((column, i) => {
        const counted = known.filter(
          (file) => startsIn(entryOf(file) ?? OFF, column) && partsOf(file, files, deployJobs).checks,
        );
        const hasGap = counted.some((file) => readings[file]?.[column]?.checks === undefined);
        const want = totalCell(totalOf(column, readings), hasGap);
        if (rest[i] !== want) errors.push(`${at}: ${TOTAL} of ${column} must be: ${want}`);
      });
      continue;
    }
    const { file, error } = fileOf(wfCell, dynamic);
    if (error || !file) {
      errors.push(`${at}: ${error}`);
      continue;
    }
    if (seen.has(file)) {
      errors.push(`${at}: ${file} is named twice`);
      continue;
    }
    seen.add(file);
    if (!known.includes(file)) {
      errors.push(`${at}: ${file} is no file under .github/workflows`);
      continue;
    }
    const entry = entryOf(file);
    if (!entry) {
      errors.push(`${at}: WORKFLOWS has no entry for ${file}`);
      continue;
    }
    if (!starts(file)) errors.push(`${at}: ${file} starts nothing by itself and belongs to the line below the table`);
    COLUMNS.forEach((column, i) => {
      const parts = partsOf(file, files, deployJobs);
      const want = startsIn(entry, column) ? timeCell(readings[file]?.[column], parts) : DASH;
      if (rest[i] !== want) errors.push(`${at}: ${column} of ${file} must be: ${want}`);
    });
  }
  for (const file of idle) {
    if (seen.has(file)) errors.push(`${file} is named twice`);
    seen.add(file);
    if (!known.includes(file)) errors.push(`${file} is no file under .github/workflows`);
    else if (!entryOf(file)) errors.push(`WORKFLOWS has no entry for ${file}`);
    else if (starts(file)) errors.push(`${file} starts by itself and needs a row`);
  }
  for (const file of known) if (!seen.has(file)) errors.push(`nothing names ${file}`);
  for (const [file, doc] of Object.entries(files)) {
    if (workflows[file]) errors.push(...checkEntry(file, doc, workflows[file], disabled));
  }
  for (const file of Object.keys(workflows)) if (!(file in files)) errors.push(`WORKFLOWS entry ${file} has no file`);
  for (const file of disabled) if (!(file in files)) errors.push(`DISABLED entry ${file} has no file`);
  for (const [file, jobs] of Object.entries(deployJobs)) {
    const missing = jobs.filter((job) => !(job in (files[file]?.jobs ?? {})));
    if (missing.length > 0) errors.push(`DEPLOY_JOBS of ${file}: no job ${missing.join(', ')}`);
  }
  for (const [file, byColumn] of Object.entries(readings)) {
    const entry = entryOf(file);
    if (!entry) {
      errors.push(`a time of ${file}, which is no workflow`);
      continue;
    }
    for (const column of COLUMNS) {
      const reading = byColumn[column];
      if (!reading) continue;
      if (!startsIn(entry, column)) errors.push(`a time of ${file} in ${column}, where nothing runs by itself`);
      errors.push(...checkReading(`${file} ${column}`, reading, partsOf(file, files, deployJobs)));
    }
  }
  return errors;
}

/**
 * A reading names the time of its checks exactly when it has some. That of its deployment it names only when it has
 * deployment jobs, and always when it has no other: the runs of a workflow with both may end before the deployment,
 * which then is not measured. A time has at most one decimal, so the cell and the total count the same number.
 */
function checkReading(at: string, reading: Reading, { deploys, checks }: Parts): string[] {
  const errors: string[] = [];
  const { deployment, runs } = reading;
  if (deployment !== undefined && !deploys) errors.push(`${at}: brackets without a deployment job`);
  if (deployment === undefined && !checks) errors.push(`${at}: the time of its deployment is missing`);
  if (checks && reading.checks === undefined) errors.push(`${at}: the time of its checks is missing`);
  if (!checks && reading.checks !== undefined) errors.push(`${at}: every job carries out the deployment`);
  for (const minutes of [reading.checks, deployment]) {
    if (minutes === undefined) continue;
    if (!(minutes > 0 && Number.isFinite(minutes))) errors.push(`${at}: invalid time ${minutes}`);
    else if (Number(minutes.toFixed(1)) !== minutes) errors.push(`${at}: ${minutes} has more than one decimal`);
  }
  if (runs !== null && !(Number.isSafeInteger(runs) && runs > 0)) errors.push(`${at}: invalid number of runs ${runs}`);
  return errors;
}
