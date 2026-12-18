import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';

// The workflows run on GitHub-hosted runners only (CONTRIBUTING.md). A label no runner serves leaves the job queued
// without an error, as `runs-on: [self-hosted, dfxci-bot]` did for a job on `main` from 2026-11-18 on. So every
// `runs-on` must be one of these labels, written as a plain string.
export const GITHUB_HOSTED_LABELS = [
  'ubuntu-latest',
  'ubuntu-24.04',
  'ubuntu-22.04',
  'ubuntu-24.04-arm',
  'ubuntu-22.04-arm',
] as const;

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

// The A38 guard is retired (ADR-871 of DFXswiss/agent, phase 3): the gate of the Hub of agent.dfx.swiss judges A38
// with the check run agent/approval, and Draft and Ready are the author's (lifecycle.auto_ready false), so no workflow
// here runs the guard action or keeps its file.
const GUARD_ACTION = /DFXswiss\/agent\/\.github\/actions\/a38-guard@/;

describe('A38 guard is retired', () => {
  it('has no guard workflow and no workflow runs the guard action', () => {
    expect(workflowFiles()).not.toContain('a38-guard.yml');
    for (const name of workflowFiles()) {
      const steps = jobsOf(readWorkflow(name)).flatMap(([, job]) => (job.steps ?? []) as Record<string, unknown>[]);
      expect({ name, guard: steps.some((step) => GUARD_ACTION.test(String(step.uses ?? ''))) }).toEqual({
        name,
        guard: false,
      });
    }
  });

  it('still names the pinned A38 standard in CONTRIBUTING.md', () => {
    const contributing = readFileSync(join(root, 'CONTRIBUTING.md'), 'utf8');
    expect(contributing).toMatch(/https:\/\/github\.com\/DFXswiss\/agent\/blob\/[0-9a-f]{40}\/docs\/a38\.md/);
  });
});
