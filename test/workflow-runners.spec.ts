import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import { GUARD_IDLE, GUARD_JOB_IF, GUARD_TEMPLATE_IDLE } from './workflow-ci-rule.fixtures';

// The workflows run on GitHub-hosted runners only (CONTRIBUTING.md). A label no runner serves leaves the job queued
// without an error, as `runs-on: [self-hosted, dfxci-bot]` did for the guard on `main` from 2026-11-18 on. So every
// `runs-on` must be one of these labels, written as a plain string.
export const GITHUB_HOSTED_LABELS = [
  'ubuntu-latest',
  'ubuntu-24.04',
  'ubuntu-22.04',
  'ubuntu-24.04-arm',
  'ubuntu-22.04-arm',
] as const;

// The parts of the A38 guard that must stay those of the template in DFXswiss/agent (examples/a38-guard.yml and that
// repository's own .github/workflows/a38-guard.yml, both at 861a62dd04984c5c73af543dca1bf14d5f20a585). Each repository
// keeps a copy of the template; this pin makes a copy that drifts from it fail here instead of in production.
// The one deviation is the CI start rule "No CI before Review 1" (CONTRIBUTING.md): the idle runs of the template
// (GUARD_TEMPLATE_IDLE, unchanged) are followed by the runs the rule sets aside (test/workflow-ci-rule.fixtures.ts), in
// the concurrency group and in the job condition alike.
const IDLE_RUN = GUARD_IDLE;
const SWEEP_RUN = "github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.all_open)";
export const TEMPLATE_CONCURRENCY_GROUP =
  `\${{ (${IDLE_RUN}) && format('a38-pr-guard-idle-{0}', github.run_id) || (${SWEEP_RUN}) && ` +
  "format('a38-pr-guard-sweep-{0}', github.repository) || format('a38-pr-guard-pr-{0}-{1}', github.repository, " +
  'github.event.issue.number || github.event.workflow_run.pull_requests[0].number || github.event.inputs.pr || ' +
  "(github.event.workflow_run.head_repository.full_name && format('{0}:{1}', " +
  'github.event.workflow_run.head_repository.full_name, github.event.workflow_run.head_branch)) || github.run_id) }}';
export const TEMPLATE_JOB_IF = GUARD_JOB_IF;
export const TEMPLATE_TIMEOUT = `\${{ (${SWEEP_RUN}) && 45 || 4 }}`;
const TEMPLATE_WITH = {
  token: '${{ secrets.GITHUB_TOKEN }}',
  repository: '${{ github.repository }}',
  pr: "${{ github.event_name == 'workflow_dispatch' && github.event.inputs.pr || '' }}",
  all_open: `\${{ ${SWEEP_RUN} }}`,
  // Required from guard revision 4893350b5f6317a3f04a7a2607b44e03187acc10 on (examples/a38-guard.yml there): without
  // it every assessed pull request fails.
  attribution_patterns: '${{ vars.A38_ATTRIBUTION_PATTERNS }}',
};
const GUARD_ACTION = /^DFXswiss\/agent\/\.github\/actions\/a38-guard@([0-9a-f]{40})$/;

type Workflow = { name?: string; on?: Record<string, unknown>; concurrency?: Record<string, unknown>; jobs?: unknown };
type Job = Record<string, unknown>;

const root = join(__dirname, '..');
const workflowDir = join(root, '.github', 'workflows');

function workflowFiles(): string[] {
  return readdirSync(workflowDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
}

function readWorkflow(name: string): Workflow {
  return parse(readFileSync(join(workflowDir, name), 'utf8')) as Workflow;
}

function jobsOf(workflow: Workflow): [string, Job][] {
  const jobs = workflow.jobs;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return [];
  return Object.entries(jobs as Record<string, Job>);
}

/** The reasons why a job's runs-on is not a GitHub-hosted label; empty when it is. */
export function runnerProblems(job: Job): string[] {
  // A job that calls a reusable workflow has no runs-on of its own.
  if (job['runs-on'] === undefined) return typeof job.uses === 'string' ? [] : ['runs-on is missing'];
  const runsOn = job['runs-on'];
  const labels = Array.isArray(runsOn) ? runsOn : [runsOn];
  if (labels.length !== 1) return [`runs-on names ${labels.length} labels; use one GitHub-hosted label`];
  const label = labels[0];
  if (typeof label !== 'string') return ['runs-on is not a plain label'];
  if (!(GITHUB_HOSTED_LABELS as readonly string[]).includes(label)) {
    return [`runs-on "${label}" is no GitHub-hosted label of ${GITHUB_HOSTED_LABELS.join(', ')}`];
  }
  return [];
}

describe('workflow runners', () => {
  it('finds the workflows and their jobs', () => {
    const jobs = workflowFiles().flatMap((name) => jobsOf(readWorkflow(name)));
    expect(workflowFiles().length).toBeGreaterThan(5);
    expect(jobs.length).toBeGreaterThan(5);
  });

  it.each(workflowFiles())('%s runs every job on a GitHub-hosted runner', (name) => {
    const problems = jobsOf(readWorkflow(name)).flatMap(([id, job]) => runnerProblems(job).map((p) => `${id}: ${p}`));
    expect(problems).toEqual([]);
  });

  it('refuses labels that no GitHub-hosted runner serves', () => {
    expect(runnerProblems({ 'runs-on': ['self-hosted', 'dfxci-bot'] })).toHaveLength(1);
    expect(runnerProblems({ 'runs-on': ['self-hosted'] })[0]).toContain('no GitHub-hosted label');
    expect(runnerProblems({ 'runs-on': 'dfxci-bot' })[0]).toContain('no GitHub-hosted label');
    expect(runnerProblems({ 'runs-on': '${{ matrix.os }}' })[0]).toContain('no GitHub-hosted label');
    expect(runnerProblems({ 'runs-on': { group: 'ci' } })).toEqual(['runs-on is not a plain label']);
    expect(runnerProblems({ steps: [] })).toEqual(['runs-on is missing']);
  });

  it('accepts GitHub-hosted labels and reusable workflow calls', () => {
    expect(runnerProblems({ 'runs-on': 'ubuntu-latest' })).toEqual([]);
    expect(runnerProblems({ 'runs-on': ['ubuntu-24.04-arm'] })).toEqual([]);
    expect(runnerProblems({ uses: './.github/workflows/other.yml' })).toEqual([]);
  });
});

describe('A38 guard follows the agent template', () => {
  const guard = readWorkflow('a38-guard.yml');
  const jobs = jobsOf(guard);
  const job = jobs[0]?.[1] ?? {};
  const steps = (job.steps ?? []) as Record<string, unknown>[];

  it('has the triggers of the template', () => {
    expect(Object.keys(guard.on ?? {}).sort()).toEqual([
      'issue_comment',
      'schedule',
      'workflow_dispatch',
      'workflow_run',
    ]);
    const dispatch = guard.on?.workflow_dispatch as { inputs: Record<string, unknown> };
    expect(Object.keys(dispatch.inputs).sort()).toEqual(['all_open', 'pr']);
  });

  it('follows the release pull request signal and the light checks, never itself', () => {
    const listed = (guard.on?.workflow_run as { workflows: string[] }).workflows;
    const names = workflowFiles().map((name) => readWorkflow(name).name);
    // CI start rule (CONTRIBUTING.md): the light checks of an ordinary pull request run only after Review 1, so their
    // completion may start the guard; the job condition sets every other completion aside
    expect(listed).toEqual(['a38 pr event', 'Wallet API CI']);
    expect(listed).not.toContain(guard.name);
    for (const name of listed) expect(names).toContain(name);
  });

  it('starts its idle runs with those of the template', () => {
    expect(IDLE_RUN.startsWith(`${GUARD_TEMPLATE_IDLE} || `)).toBe(true);
  });

  it('keeps the concurrency, condition and time limit of the template', () => {
    expect(guard.concurrency).toEqual({ group: TEMPLATE_CONCURRENCY_GROUP, 'cancel-in-progress': false });
    expect(jobs).toHaveLength(1);
    expect(job.if).toBe(TEMPLATE_JOB_IF);
    expect(job['timeout-minutes']).toBe(TEMPLATE_TIMEOUT);
    expect(job['runs-on']).toBe('ubuntu-latest');
  });

  it('runs only the pinned guard action with the inputs of the template', () => {
    expect(steps).toHaveLength(1);
    expect(steps[0].uses).toMatch(GUARD_ACTION);
    expect(steps[0].with).toEqual(TEMPLATE_WITH);
  });

  it('pins the same agent revision as the standard named in CONTRIBUTING.md', () => {
    const pin = GUARD_ACTION.exec(String(steps[0]?.uses))?.[1];
    const contributing = readFileSync(join(root, 'CONTRIBUTING.md'), 'utf8');
    expect(pin).toBeDefined();
    expect(contributing).toContain(`https://github.com/DFXswiss/agent/blob/${pin}/docs/a38.md`);
    expect(contributing).toContain(`https://github.com/DFXswiss/agent/blob/${pin}/docs/a38-guard.md`);
  });
});
