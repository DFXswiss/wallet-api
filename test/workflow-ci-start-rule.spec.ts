import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';

// The CI start rule of CONTRIBUTING.md (owner decision of 2026-12-10):
// 1. a draft pull request without the label `ci` starts no CI job;
// 2. the label `ci` starts only the light checks, no label starts a heavy suite;
// 3. a pull request that is not a draft starts only the light checks;
// 4. heavy suites never start automatically, only by hand (workflow_dispatch);
// 5. a newer commit cancels the CI run of the older one (concurrency per pull request or pushed ref).
// This test reads every workflow and fails when one breaks the rule. It is part of `npm test`, so the light check
// "Test" enforces it on every pull request.

type Mapping = Record<string, unknown>;

// Light jobs: no service, database, browser or Docker build; they may start on push and pull_request.
export const LIGHT: Record<string, string[]> = {
  'wallet-api-ci.yml': ['format', 'lint', 'build', 'test'],
};
// Control jobs: they build and test nothing (event signals, the A38 guard, release statuses, housekeeping).
export const CONTROL: Record<string, string[]> = {
  'a38-pr-event.yml': ['event'],
  'release-source-branch.yml': ['signal'],
  'release-pr-author.yml': ['signal'],
  'release-pr-status.yml': ['status'],
  'a38-guard.yml': ['guard'],
  'ensure-branches.yml': ['ensure'],
  'auto-release-pr.yaml': ['create-release-pr'],
};
// Deploy workflows: they keep their non-cancelling serialization.
export const DEPLOY: Record<string, string[]> = {
  'wallet-api-dev.yml': ['build-and-push', 'promote'],
  'wallet-api-stg.yml': ['build-and-push', 'promote'],
  'wallet-api-prd.yml': ['build-and-push', 'promote'],
};
// Control workflows serialized by design: one run at a time, never cancelled (cancel-in-progress false).
export const SERIALIZED_CONTROL = ['a38-guard.yml', 'release-pr-status.yml', 'auto-release-pr.yaml'];

export const MANUAL_TRIGGERS = ['workflow_dispatch', 'workflow_call'];
export const PR_TRIGGERS = ['pull_request', 'pull_request_target'];
export const PR_TYPES = ['opened', 'synchronize', 'reopened', 'ready_for_review', 'labeled'];
// The gate of every job of a light pull request workflow. A `labeled` event re-runs the light checks of a pull request
// that is not a draft or carries `ci` and never skips them there: GitHub's required checks read only the newest check
// suite of a workflow, and a skipped job reports success, so a skipped newer run would hide a red one. A skipped run
// arises only on a draft without `ci`, which cannot be merged; ready_for_review starts a new real run.
export const GATE =
  "github.event_name != 'pull_request' || !github.event.pull_request.draft || " +
  "contains(github.event.pull_request.labels.*.name, 'ci')";
// The concurrency group of a light pull request workflow: one per pull request or pushed ref, never per run.
export const PR_GROUP = '${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}';

const workflowDir = join(__dirname, '..', '.github', 'workflows');

function workflowFiles(): string[] {
  return readdirSync(workflowDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
}

function readWorkflow(name: string): Mapping {
  return parse(readFileSync(join(workflowDir, name), 'utf8')) as Mapping;
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The triggers of a workflow, whatever form `on` has. */
export function triggersOf(workflow: Mapping): Mapping {
  const on = workflow.on;
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((name) => [String(name), null]));
  return isMapping(on) ? on : {};
}

function jobsOf(workflow: Mapping): [string, Mapping][] {
  return isMapping(workflow.jobs) ? (Object.entries(workflow.jobs) as [string, Mapping][]) : [];
}

/** An expression without its `${{ }}` wrapper and with every run of whitespace made one space. */
export function normalize(expression: unknown): string {
  let text = String(expression ?? '').trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  if (wrapped) text = wrapped[1];
  return text.replace(/\s+/g, ' ').trim();
}

/** Every label name a condition compares with. */
export function labelNames(condition: string): string[] {
  const names: string[] = [];
  const patterns = [
    /label\.name\s*(?:==|!=)\s*'([^']*)'/g,
    /'([^']*)'\s*(?:==|!=)\s*github\.event\.label\.name/g,
    /labels\.\*\.name\s*,\s*'([^']*)'/g,
  ];
  for (const pattern of patterns) for (const match of condition.matchAll(pattern)) names.push(match[1]);
  return names;
}

const DOCKER_ACTION = /^docker\//;
const DOCKER_RUN = /\bdocker(?:-compose|\s+(?:build|buildx|compose|run))\b/;

/** The reasons why a workflow breaks the CI start rule; empty when it keeps it. */
export function startRuleProblems(file: string, workflow: Mapping): string[] {
  const problems: string[] = [];
  const triggers = triggersOf(workflow);
  const names = Object.keys(triggers);
  const automatic = names.filter((name) => !MANUAL_TRIGGERS.includes(name));
  const prTriggered = names.some((name) => PR_TRIGGERS.includes(name));
  const control = file in CONTROL;
  const allowed = [...(LIGHT[file] ?? []), ...(CONTROL[file] ?? []), ...(DEPLOY[file] ?? [])];
  const jobs = jobsOf(workflow);

  // a) only allowlisted jobs start automatically; every other workflow is dispatch or call only.
  if (automatic.length > 0) {
    for (const [id] of jobs) {
      if (!allowed.includes(id)) {
        problems.push(`a) job ${id} starts on ${automatic.join(', ')}; a heavy job starts only on workflow_dispatch`);
      }
    }
  }

  // b) a light job has no service, container or Docker build.
  for (const [id, job] of jobs) {
    if (!(LIGHT[file] ?? []).includes(id)) continue;
    if (job.services !== undefined) problems.push(`b) light job ${id} has services`);
    if (job.container !== undefined) problems.push(`b) light job ${id} has a container`);
    const steps = Array.isArray(job.steps) ? (job.steps as Mapping[]) : [];
    for (const step of steps) {
      if (DOCKER_ACTION.test(String(step.uses ?? '')) || DOCKER_RUN.test(String(step.run ?? ''))) {
        problems.push(`b) light job ${id} builds or runs Docker`);
      }
    }
  }

  // c) the draft/label gate on every job, and only the allowed pull_request types, listed explicitly.
  if (prTriggered && !control) {
    for (const name of names.filter((trigger) => PR_TRIGGERS.includes(trigger))) {
      const config = triggers[name];
      const types = isMapping(config) ? config.types : undefined;
      if (!Array.isArray(types)) {
        problems.push(`c) ${name} lists no types; list ${PR_TYPES.join(', ')}`);
      } else {
        for (const type of types) {
          if (!PR_TYPES.includes(String(type))) problems.push(`c) ${name} type ${String(type)} is not allowed`);
        }
      }
    }
    for (const [id, job] of jobs) {
      if (normalize(job.if) !== normalize(GATE)) problems.push(`c) job ${id} lacks the draft/label gate`);
    }
  }

  // d) a newer commit cancels the run of the older one.
  const pushOrPr = prTriggered || names.includes('push');
  if (pushOrPr && !(file in DEPLOY) && !SERIALIZED_CONTROL.includes(file)) {
    const concurrency = workflow.concurrency;
    const group = isMapping(concurrency) ? String(concurrency.group ?? '') : '';
    if (!isMapping(concurrency) || concurrency['cancel-in-progress'] !== true) {
      problems.push('d) concurrency lacks cancel-in-progress: true');
    }
    if (!group.includes('github.ref')) problems.push('d) concurrency group is not keyed by github.ref');
    if (prTriggered && !group.includes('github.event.pull_request.number')) {
      problems.push('d) concurrency group is not keyed by github.event.pull_request.number');
    } else if (prTriggered && !control && group.includes('github.ref') && group !== PR_GROUP) {
      // a group of its own per event or run (such as a -label-<run_id> suffix) cancels nothing
      problems.push(`d) concurrency group is not exactly ${PR_GROUP}`);
    }
  }

  // e) schedule and workflow_run only for control workflows; no label but `ci` in a condition.
  for (const name of ['schedule', 'workflow_run']) {
    if (names.includes(name) && !control) problems.push(`e) ${name} outside the control workflows`);
  }
  for (const [id, job] of jobs) {
    const steps = Array.isArray(job.steps) ? (job.steps as Mapping[]) : [];
    const conditions = [job.if, ...steps.map((step) => step.if)].filter((c) => c !== undefined).map(String);
    for (const label of conditions.flatMap(labelNames)) {
      if (label.toLowerCase() !== 'ci') problems.push(`e) job ${id} reacts to the label ${label}; only ci exists`);
    }
  }

  return problems;
}

const lightWorkflow = (): Mapping => ({
  on: { pull_request: { types: [...PR_TYPES] }, push: { branches: ['develop'] }, workflow_dispatch: null },
  concurrency: { group: PR_GROUP, 'cancel-in-progress': true },
  jobs: { lint: { if: GATE, 'runs-on': 'ubuntu-latest', steps: [{ run: 'npm run lint' }] } },
});

describe('CI start rule', () => {
  it('knows every workflow', () => {
    const known = [...Object.keys(LIGHT), ...Object.keys(CONTROL), ...Object.keys(DEPLOY), 'wallet-api-heavy.yml'];
    expect(workflowFiles()).toEqual([...known].sort());
  });

  it('names only jobs that exist', () => {
    for (const list of [LIGHT, CONTROL, DEPLOY]) {
      for (const [file, ids] of Object.entries(list)) {
        expect({ file, ids: jobsOf(readWorkflow(file)).map(([id]) => id) }).toEqual({ file, ids });
      }
    }
  });

  it.each(workflowFiles())('%s keeps the CI start rule', (file) => {
    expect(startRuleProblems(file, readWorkflow(file))).toEqual([]);
  });

  it('starts the heavy suites only by hand', () => {
    const heavy = readWorkflow('wallet-api-heavy.yml');
    expect(Object.keys(triggersOf(heavy))).toEqual(['workflow_dispatch']);
    expect(jobsOf(heavy).map(([id]) => id)).toEqual(['architecture', 'sync', 'spark']);
    expect(heavy.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.ref }}',
      'cancel-in-progress': true,
    });
  });

  it('requires only light checks', () => {
    const root = join(__dirname, '..');
    const ci = readWorkflow('wallet-api-ci.yml');
    const lightNames = jobsOf(ci).map(([, job]) => String(job.name));
    const guard = JSON.parse(readFileSync(join(root, '.github', 'pr-guard.json'), 'utf8'));
    const required = guard.lifecycle.required_checks as Record<string, string[]>;
    expect(Object.keys(required)).toEqual(['.github/workflows/wallet-api-ci.yml']);
    expect(guard.lifecycle.required_workflows).toEqual(['.github/workflows/wallet-api-ci.yml']);
    for (const name of required['.github/workflows/wallet-api-ci.yml']) expect(lightNames).toContain(name);
    const a38 = JSON.parse(readFileSync(join(root, '.github', 'a38.json'), 'utf8'));
    for (const job of a38.jobs as Mapping[]) {
      expect({ workflow: job.workflow, light: LIGHT['wallet-api-ci.yml'].includes(String(job.job)) }).toEqual({
        workflow: '.github/workflows/wallet-api-ci.yml',
        light: true,
      });
    }
  });

  it('accepts a light workflow with the gate and the concurrency', () => {
    expect(startRuleProblems('wallet-api-ci.yml', lightWorkflow())).toEqual([]);
    const wrapped = lightWorkflow();
    (wrapped.jobs as Record<string, Mapping>).lint.if = `\${{\n  ${GATE.replace(/ \|\| /g, '\n  || ')} }}`;
    expect(startRuleProblems('wallet-api-ci.yml', wrapped)).toEqual([]);
  });

  it('a) refuses an automatic trigger of a job outside the allowlists', () => {
    const workflow = lightWorkflow();
    (workflow.jobs as Record<string, Mapping>).e2e = { if: GATE, 'runs-on': 'ubuntu-latest', steps: [] };
    expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual([
      'a) job e2e starts on pull_request, push; a heavy job starts only on workflow_dispatch',
    ]);
    expect(startRuleProblems('heavy.yml', { on: 'push', jobs: { suite: {} } })[0]).toMatch(/^a\) job suite/);
    expect(startRuleProblems('heavy.yml', { on: ['workflow_dispatch'], jobs: { suite: {} } })).toEqual([]);
  });

  it('b) refuses services, containers and Docker in a light job', () => {
    const workflow = lightWorkflow();
    const lint = (workflow.jobs as Record<string, Mapping>).lint;
    lint.services = { postgres: { image: 'postgres:16' } };
    lint.container = 'node:24';
    lint.steps = [{ uses: 'docker/build-push-action@0' }, { run: 'docker compose up -d' }];
    expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual([
      'b) light job lint has services',
      'b) light job lint has a container',
      'b) light job lint builds or runs Docker',
      'b) light job lint builds or runs Docker',
    ]);
  });

  it('c) refuses a job without the gate and pull_request types beyond the allowed ones', () => {
    const workflow = lightWorkflow();
    (workflow.jobs as Record<string, Mapping>).lint.if =
      "github.event_name != 'pull_request' || !github.event.pull_request.draft";
    (triggersOf(workflow).pull_request as Mapping).types = [...PR_TYPES, 'unlabeled'];
    expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual([
      'c) pull_request type unlabeled is not allowed',
      'c) job lint lacks the draft/label gate',
    ]);
    // the earlier gate skipped every job on a `labeled` event for another label; that skipped, newer run hid a red one
    const skipsOnLabel = lightWorkflow();
    (skipsOnLabel.jobs as Record<string, Mapping>).lint.if =
      "github.event_name != 'pull_request' || ((!github.event.pull_request.draft || " +
      "contains(github.event.pull_request.labels.*.name, 'ci')) && (github.event.action != 'labeled' || " +
      "github.event.label.name == 'ci'))";
    expect(startRuleProblems('wallet-api-ci.yml', skipsOnLabel)).toEqual(['c) job lint lacks the draft/label gate']);
    const implicit = lightWorkflow();
    (implicit.on as Mapping).pull_request = null;
    expect(startRuleProblems('wallet-api-ci.yml', implicit)).toEqual([
      `c) pull_request lists no types; list ${PR_TYPES.join(', ')}`,
    ]);
  });

  it('d) refuses a workflow whose newer commit does not cancel the older run', () => {
    const perSha = lightWorkflow();
    perSha.concurrency = {
      group: 'ci-${{ github.sha }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    };
    expect(startRuleProblems('wallet-api-ci.yml', perSha)).toEqual([
      'd) concurrency lacks cancel-in-progress: true',
      'd) concurrency group is not keyed by github.ref',
      'd) concurrency group is not keyed by github.event.pull_request.number',
    ]);
    const perLabel = lightWorkflow();
    (perLabel.concurrency as Mapping).group =
      `${PR_GROUP}\${{ github.event.action == 'labeled' && format('-label-{0}', github.run_id) || '' }}`;
    expect(startRuleProblems('wallet-api-ci.yml', perLabel)).toEqual([
      `d) concurrency group is not exactly ${PR_GROUP}`,
    ]);
    const none = lightWorkflow();
    delete none.concurrency;
    expect(startRuleProblems('wallet-api-ci.yml', none)).toHaveLength(3);
    // a control workflow on push needs it as well, unless it is serialized by design
    const ensure = { on: { push: { branches: ['main'] } }, jobs: { ensure: {} } };
    expect(startRuleProblems('ensure-branches.yml', ensure)).toHaveLength(2);
    expect(
      startRuleProblems('auto-release-pr.yaml', { on: { push: null }, jobs: { 'create-release-pr': {} } }),
    ).toEqual([]);
  });

  it('e) refuses schedule and workflow_run outside the control workflows and labels other than ci', () => {
    const scheduled = lightWorkflow();
    (scheduled.on as Mapping).schedule = [{ cron: '0 * * * *' }];
    (scheduled.on as Mapping).workflow_run = { workflows: ['Wallet API CI'] };
    expect(startRuleProblems('wallet-api-ci.yml', scheduled)).toEqual([
      'e) schedule outside the control workflows',
      'e) workflow_run outside the control workflows',
    ]);
    const full = lightWorkflow();
    (full.jobs as Record<string, Mapping>).lint.steps = [
      { if: "contains(github.event.pull_request.labels.*.name, 'ci:full')", run: 'npm run test:sync' },
    ];
    expect(startRuleProblems('wallet-api-ci.yml', full)).toEqual([
      'e) job lint reacts to the label ci:full; only ci exists',
    ]);
    expect(labelNames("github.event.label.name == 'CI' || 'e2e' == github.event.label.name")).toEqual(['CI', 'e2e']);
  });
});
