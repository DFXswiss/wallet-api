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

// The concurrency of the deploy and serialized control workflows as it is today, per scope (`workflow` or a job id):
// never cancelled (cancel-in-progress false). A string is the exact group, `contains` a part of a longer expression.
type GroupPin = string | { contains: string };
export const NON_CANCELLING: Record<string, Record<string, GroupPin>> = {
  'wallet-api-dev.yml': { promote: 'wallet-api-image-beta' },
  'wallet-api-stg.yml': { promote: 'wallet-api-image-stg' },
  'wallet-api-prd.yml': { promote: 'wallet-api-image-latest' },
  // the template group of DFXswiss/agent, pinned in full by test/workflow-runners.spec.ts
  'a38-guard.yml': { workflow: { contains: "format('a38-pr-guard-pr-{0}-{1}', github.repository" } },
  'release-pr-status.yml': { workflow: 'release-pr-status' },
  'auto-release-pr.yaml': { workflow: 'auto-release-pr' },
};

export const MANUAL_TRIGGERS = ['workflow_dispatch', 'workflow_call'];
// The only triggers of a light workflow, and the branches its push may name.
export const LIGHT_TRIGGERS = ['pull_request', 'push', 'workflow_dispatch', 'workflow_call'];
export const LONG_LIVED_BRANCHES = ['develop', 'staging', 'main'];
export const PR_TRIGGERS = ['pull_request', 'pull_request_target'];
// The pull_request types of a light workflow. No ready_for_review, by the shared CI start rule of the five repositories:
// leaving draft starts no CI, and a draft gets its light checks from the label `ci`. Where a guard sets Ready with an App
// token, a run started by that event would make it return Triage or fork pull requests to draft without end; the guard
// of this repository uses GITHUB_TOKEN, whose Ready starts no workflow run.
export const PR_TYPES = ['opened', 'synchronize', 'reopened', 'labeled'];
// The gate of every job of a light pull request workflow. A `labeled` event re-runs the light checks of a pull request
// that is not a draft or carries `ci` and never skips them there: GitHub's required checks read only the newest check
// suite of a workflow, and a skipped job reports success, so a skipped newer run would hide a red one. A skipped run
// arises only on a draft without `ci`; a draft marked Ready by hand keeps it as its newest light run until `ci` or a
// push starts a real one, and it is not merged before (CONTRIBUTING.md, "CI start rule").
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

// A Docker action or a container image as a step (`uses: docker://postgres:16`).
const DOCKER_ACTION = /^docker(?:\/|:\/\/)/;
const DOCKER_RUN = /\bdocker(?:-compose|\s+(?:build|buildx|compose|run))\b/;
// A Docker build or a container run, also in a deploy job that only retags images.
const DOCKER_BUILD = /\bdocker(?:-compose|\s+(?:build|compose|run)|\s+buildx\s+(?:build|bake))\b/;
const DOCKER_BUILD_ACTION = /^docker(?:\/(?:build-push-action|bake-action)@|:\/\/)/;
// A browser or a started service.
const SERVICE_RUN =
  /\bplaywright\s+(?:install|test)\b|\bpuppeteer\b|\bcypress\b|\bsystemctl\s+start\b|\bservice\s+\S+\s+start\b|\bpg_ctl\b/;
const SERVICE_ACTION = /^(?:browser-actions\/|cypress-io\/)/;
// The heavy suites: their npm scripts and their jest configurations, however jest is called.
const HEAVY_COMMAND =
  /\bnpm\s+run\s+(?:check:architecture|test:sync|test:spark|regtest:(?:up|down))\b|\bjest\b[^\n]*?(?:-c|--config)(?:\s+|=)\S*jest\.(?:architecture|sync|spark|regtest)\.config/;
const WORKFLOW_START =
  /\bgh\s+workflow\s+run\b|\bgh\s+run\s+rerun\b|\/actions\/workflows\/[^\s"']*\/dispatches\b|\bgh\s+api\b[^\n]*\/actions\/runs\/[^\s"']*\/rerun/;
const HEAVY_WORKFLOW_USE = /wallet-api-heavy\.ya?ml/;
// The tools of a build or a test, which a control job never calls.
const BUILD_TOOL = /(?:^|[\s;&|(`])(?:npm|npx|node|yarn|pnpm|make|docker)(?=\s|$)/m;
const BUILD_ACTION = /^(?:actions\/setup-node|docker\/|docker:\/\/)/;
// Docker in deploy jobs: build-and-push builds and pushes the image; promote only retags it (`docker buildx
// imagetools`) and builds nothing.
export const DOCKER_JOBS: Record<string, Record<string, 'build' | 'retag'>> = {
  'wallet-api-dev.yml': { 'build-and-push': 'build', promote: 'retag' },
  'wallet-api-stg.yml': { 'build-and-push': 'build', promote: 'retag' },
  'wallet-api-prd.yml': { 'build-and-push': 'build', promote: 'retag' },
};
export const REF_GROUP = '${{ github.workflow }}-${{ github.ref }}';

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
        for (const type of PR_TYPES) {
          if (!types.map(String).includes(type)) problems.push(`c) ${name} lacks the type ${type}`);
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
    // one group per pull request or ref, never per commit, event or run: such a group cancels nothing
    const expected = prTriggered ? PR_GROUP : REF_GROUP;
    if (group !== expected) problems.push(`d) concurrency group is not exactly ${expected}`);
  }

  // h) rule 4 for every job that starts automatically: no service, container or heavy suite, no start of another
  // workflow, and Docker only in the deploy jobs (build-and-push builds, promote only retags).
  if (automatic.length > 0) {
    for (const [id, job] of jobs) {
      const light = (LIGHT[file] ?? []).includes(id);
      if (!light && job.services !== undefined) problems.push(`h) job ${id} has services`);
      if (!light && job.container !== undefined) problems.push(`h) job ${id} has a container`);
      if (HEAVY_WORKFLOW_USE.test(String(job.uses ?? ''))) problems.push(`h) job ${id} calls the heavy workflow`);
      const docker = DOCKER_JOBS[file]?.[id];
      const steps = Array.isArray(job.steps) ? (job.steps as Mapping[]) : [];
      for (const step of steps) {
        const run = String(step.run ?? '');
        const uses = String(step.uses ?? '');
        if (HEAVY_COMMAND.test(run)) problems.push(`h) job ${id} runs a heavy suite`);
        if (WORKFLOW_START.test(run) || HEAVY_WORKFLOW_USE.test(uses)) problems.push(`h) job ${id} starts a workflow`);
        if (SERVICE_RUN.test(run) || SERVICE_ACTION.test(uses))
          problems.push(`h) job ${id} starts a browser or service`);
        // Docker of a light job is rule b); build-and-push may build, promote may only retag.
        if (light || docker === 'build') continue;
        const dockerStep = DOCKER_ACTION.test(uses) || DOCKER_RUN.test(run);
        const dockerBuild = DOCKER_BUILD_ACTION.test(uses) || DOCKER_BUILD.test(run);
        const retagOnly = docker === 'retag';
        const forbiddenDocker = (retagOnly && dockerBuild) || (!retagOnly && dockerStep);
        if (forbiddenDocker) problems.push(`h) job ${id} builds or runs Docker`);
      }
    }
  }

  // i) a control job does control work only: no build or test tool.
  for (const [id, job] of jobs) {
    if (!(CONTROL[file] ?? []).includes(id)) continue;
    const steps = Array.isArray(job.steps) ? (job.steps as Mapping[]) : [];
    for (const step of steps) {
      const tool = BUILD_TOOL.exec(String(step.run ?? ''));
      if (tool) problems.push(`i) control job ${id} runs ${tool[0].trim().replace(/^[;&|(`]/, '')}`);
      if (BUILD_ACTION.test(String(step.uses ?? ''))) problems.push(`i) control job ${id} uses ${String(step.uses)}`);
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

  // f) a light workflow starts only on pull_request (gated), push to listed long-lived branches, or by hand;
  // pull_request_target exists only in a control workflow.
  if (file in LIGHT) {
    for (const name of names) {
      if (!LIGHT_TRIGGERS.includes(name)) problems.push(`f) light workflow starts on ${name}`);
    }
    if (!names.includes('workflow_dispatch')) problems.push('f) light workflow lacks workflow_dispatch');
    if (!names.includes('push')) problems.push('f) light workflow lacks push to the long-lived branches');
    if (names.includes('push')) {
      const push = triggers.push;
      const branches = isMapping(push) ? push.branches : undefined;
      const listed = Array.isArray(branches) ? branches.map(String) : [];
      if (listed.length === 0) {
        problems.push(`f) push lists no branches; list ${LONG_LIVED_BRANCHES.join(', ')}`);
      } else {
        // exactly the long-lived branches: a missing one would leave its pushes (and the release pull requests whose
        // head it is) without light checks
        for (const branch of listed) {
          if (!LONG_LIVED_BRANCHES.includes(branch)) problems.push(`f) push names the branch ${branch}`);
        }
        for (const branch of LONG_LIVED_BRANCHES) {
          if (!listed.includes(branch)) problems.push(`f) push lacks the branch ${branch}`);
        }
      }
      for (const key of isMapping(push) ? Object.keys(push) : []) {
        if (key !== 'branches') problems.push(`f) push has the filter ${key}`);
      }
    }
  } else if (names.includes('pull_request_target') && !control) {
    problems.push('f) pull_request_target outside the control workflows');
  }

  // g) deploy and serialized control workflows keep today's non-cancelling concurrency.
  const pins = NON_CANCELLING[file];
  if (pins) {
    const scopes: [string, unknown][] = [['workflow', workflow.concurrency]];
    for (const [id, job] of jobs) scopes.push([id, job.concurrency]);
    for (const [scope, concurrency] of scopes) {
      const pin = pins[scope];
      if (concurrency === undefined) {
        if (pin !== undefined) problems.push(`g) ${scope} lost its concurrency`);
        continue;
      }
      if (pin === undefined) {
        problems.push(`g) ${scope} has a concurrency it does not have today`);
        continue;
      }
      const group = isMapping(concurrency) ? String(concurrency.group ?? '') : String(concurrency);
      const matches = typeof pin === 'string' ? group === pin : group.includes(pin.contains);
      if (!matches) problems.push(`g) ${scope} concurrency group changed`);
      if (!isMapping(concurrency) || concurrency['cancel-in-progress'] !== false) {
        problems.push(`g) ${scope} concurrency lacks cancel-in-progress: false`);
      }
    }
  }

  return problems;
}

const lightWorkflow = (): Mapping => ({
  on: {
    pull_request: { types: [...PR_TYPES] },
    push: { branches: [...LONG_LIVED_BRANCHES] },
    workflow_dispatch: null,
  },
  concurrency: { group: PR_GROUP, 'cancel-in-progress': true },
  jobs: { lint: { if: GATE, 'runs-on': 'ubuntu-latest', steps: [{ run: 'npm run lint' }] } },
});

describe('CI start rule', () => {
  it('knows every workflow', () => {
    const known = [...Object.keys(LIGHT), ...Object.keys(CONTROL), ...Object.keys(DEPLOY), 'wallet-api-heavy.yml'];
    expect(workflowFiles()).toEqual([...known].sort());
  });

  it('pins the concurrency of every deploy and serialized control workflow', () => {
    expect(Object.keys(NON_CANCELLING).sort()).toEqual([...Object.keys(DEPLOY), ...SERIALIZED_CONTROL].sort());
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
      `d) concurrency group is not exactly ${PR_GROUP}`,
    ]);
    // a control signal or a push-only workflow needs the exact group as well
    const signal = {
      on: { pull_request: { types: ['opened'] } },
      concurrency: { group: `${PR_GROUP}-\${{ github.run_id }}`, 'cancel-in-progress': true },
      jobs: { event: { 'runs-on': 'ubuntu-latest', steps: [{ run: 'echo signal' }] } },
    };
    expect(startRuleProblems('a38-pr-event.yml', signal)).toEqual([`d) concurrency group is not exactly ${PR_GROUP}`]);
    const perCommit = {
      on: { push: { branches: ['main'] } },
      concurrency: { group: `${REF_GROUP}-\${{ github.sha }}`, 'cancel-in-progress': true },
      jobs: { ensure: { 'runs-on': 'ubuntu-latest', steps: [] } },
    };
    expect(startRuleProblems('ensure-branches.yml', perCommit)).toEqual([
      `d) concurrency group is not exactly ${REF_GROUP}`,
    ]);
    const perLabel = lightWorkflow();
    (perLabel.concurrency as Mapping).group =
      `${PR_GROUP}\${{ github.event.action == 'labeled' && format('-label-{0}', github.run_id) || '' }}`;
    expect(startRuleProblems('wallet-api-ci.yml', perLabel)).toEqual([
      `d) concurrency group is not exactly ${PR_GROUP}`,
    ]);
    const none = lightWorkflow();
    delete none.concurrency;
    expect(startRuleProblems('wallet-api-ci.yml', none)).toHaveLength(2);
    // a control workflow on push needs it as well, unless it is serialized by design
    const ensure = { on: { push: { branches: ['main'] } }, jobs: { ensure: {} } };
    expect(startRuleProblems('ensure-branches.yml', ensure)).toHaveLength(2);
    expect(
      startRuleProblems('auto-release-pr.yaml', {
        on: { push: null },
        concurrency: { group: 'auto-release-pr', 'cancel-in-progress': false },
        jobs: { 'create-release-pr': {} },
      }),
    ).toEqual([]);
  });

  it('c) refuses pull_request types that lack labeled or add ready_for_review', () => {
    const noLabel = lightWorkflow();
    (triggersOf(noLabel).pull_request as Mapping).types = PR_TYPES.filter((type) => type !== 'labeled');
    expect(startRuleProblems('wallet-api-ci.yml', noLabel)).toEqual(['c) pull_request lacks the type labeled']);
    const ready = lightWorkflow();
    (triggersOf(ready).pull_request as Mapping).types = [...PR_TYPES, 'ready_for_review'];
    expect(startRuleProblems('wallet-api-ci.yml', ready)).toEqual([
      'c) pull_request type ready_for_review is not allowed',
    ]);
  });

  it('f) refuses triggers of a light workflow beyond pull_request, push to long-lived branches and dispatch', () => {
    const comment = lightWorkflow();
    (comment.on as Mapping).issue_comment = { types: ['created'] };
    expect(startRuleProblems('wallet-api-ci.yml', comment)).toEqual(['f) light workflow starts on issue_comment']);
    const anyBranch = lightWorkflow();
    (anyBranch.on as Mapping).push = null;
    expect(startRuleProblems('wallet-api-ci.yml', anyBranch)).toEqual([
      'f) push lists no branches; list develop, staging, main',
    ]);
    const feature = lightWorkflow();
    (feature.on as Mapping).push = { branches: ['develop', 'staging', 'main', 'feature/*'], tags: ['v*'] };
    expect(startRuleProblems('wallet-api-ci.yml', feature)).toEqual([
      'f) push names the branch feature/*',
      'f) push has the filter tags',
    ]);
    for (const only of ['main', 'develop']) {
      const one = lightWorkflow();
      (one.on as Mapping).push = { branches: [only] };
      expect(startRuleProblems('wallet-api-ci.yml', one)).toEqual(
        LONG_LIVED_BRANCHES.filter((branch) => branch !== only).map((branch) => `f) push lacks the branch ${branch}`),
      );
    }
    const target = lightWorkflow();
    const on = target.on as Mapping;
    on.pull_request_target = on.pull_request;
    delete on.pull_request;
    expect(startRuleProblems('wallet-api-ci.yml', target)).toContain('f) light workflow starts on pull_request_target');
    expect(startRuleProblems('other.yml', { on: { pull_request_target: { types: PR_TYPES } }, jobs: {} })).toContain(
      'f) pull_request_target outside the control workflows',
    );
  });

  it('f) requires workflow_dispatch and push in a light workflow', () => {
    const noDispatch = lightWorkflow();
    delete (noDispatch.on as Mapping).workflow_dispatch;
    expect(startRuleProblems('wallet-api-ci.yml', noDispatch)).toEqual(['f) light workflow lacks workflow_dispatch']);
    const noPush = lightWorkflow();
    delete (noPush.on as Mapping).push;
    expect(startRuleProblems('wallet-api-ci.yml', noPush)).toEqual([
      'f) light workflow lacks push to the long-lived branches',
    ]);
  });

  it('h) refuses heavy work in any job that starts automatically', () => {
    const signal = readWorkflow('a38-pr-event.yml');
    const event = (signal.jobs as Record<string, Mapping>).event;
    event.services = { postgres: { image: 'postgres:16' } };
    event.container = 'node:24';
    event.steps = [{ run: 'npm ci && npm run test:sync' }];
    expect(startRuleProblems('a38-pr-event.yml', signal)).toEqual([
      'h) job event has services',
      'h) job event has a container',
      'h) job event runs a heavy suite',
      'i) control job event runs npm',
    ]);
    const source = readWorkflow('release-source-branch.yml');
    (source.jobs as Record<string, Mapping>).signal.steps = [
      { run: 'gh workflow run wallet-api-heavy.yml --ref "$GITHUB_HEAD_REF"' },
      { run: 'gh api -X POST repos/o/r/actions/workflows/wallet-api-heavy.yml/dispatches -f ref=develop' },
      { run: 'gh run rerun 1' },
      { uses: './.github/workflows/wallet-api-heavy.yml' },
    ];
    expect(startRuleProblems('release-source-branch.yml', source)).toEqual(
      Array(4).fill('h) job signal starts a workflow'),
    );
    const deploy = readWorkflow('wallet-api-dev.yml');
    const jobs = deploy.jobs as Record<string, Mapping>;
    jobs['build-and-push'].services = { postgres: { image: 'postgres:16' } };
    (jobs.promote.steps as Mapping[]).push({ run: 'docker build -t x .' }, { uses: 'docker/build-push-action@0' });
    expect(startRuleProblems('wallet-api-dev.yml', deploy)).toEqual([
      'h) job build-and-push has services',
      'h) job promote builds or runs Docker',
      'h) job promote builds or runs Docker',
    ]);
    const light = lightWorkflow();
    (light.jobs as Record<string, Mapping>).lint.steps = [{ run: 'npm test && npm run test:spark' }];
    expect(startRuleProblems('wallet-api-ci.yml', light)).toEqual(['h) job lint runs a heavy suite']);
    const called = {
      on: { push: { branches: ['main'] } },
      jobs: { ensure: { uses: './.github/workflows/wallet-api-heavy.yml' } },
    };
    expect(startRuleProblems('ensure-branches.yml', called)).toContain('h) job ensure calls the heavy workflow');
  });

  it('b) and h) refuse container images, browsers, services and heavy jest configurations in a light job', () => {
    const image = lightWorkflow();
    (image.jobs as Record<string, Mapping>).lint.steps = [{ uses: 'docker://postgres:16' }];
    expect(startRuleProblems('wallet-api-ci.yml', image)).toEqual(['b) light job lint builds or runs Docker']);
    const started = [
      'sudo systemctl start postgresql',
      'sudo service postgresql start',
      'pg_ctl -D /tmp/db start',
      'npx playwright install --with-deps',
      'npx playwright test',
      'node scripts/puppeteer-check.js',
      'npx cypress run',
    ];
    for (const run of started) {
      const workflow = lightWorkflow();
      (workflow.jobs as Record<string, Mapping>).lint.steps = [{ run }];
      expect({ run, problems: startRuleProblems('wallet-api-ci.yml', workflow) }).toEqual({
        run,
        problems: ['h) job lint starts a browser or service'],
      });
    }
    for (const uses of ['browser-actions/setup-chrome@v1', 'cypress-io/github-action@v6']) {
      const workflow = lightWorkflow();
      (workflow.jobs as Record<string, Mapping>).lint.steps = [{ uses }];
      expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual(['h) job lint starts a browser or service']);
    }
    const heavyJest = [
      'npx jest --config jest.sync.config.js',
      'npx jest -c jest.spark.config.js --runInBand',
      'npx jest --config=jest.architecture.config.js',
      'node node_modules/.bin/jest -c ./jest.regtest.config.js',
      'npm run test:sync:regtest',
      'npm run regtest:up',
      'npm run regtest:down',
    ];
    for (const run of heavyJest) {
      const workflow = lightWorkflow();
      (workflow.jobs as Record<string, Mapping>).lint.steps = [{ run }];
      expect({ run, problems: startRuleProblems('wallet-api-ci.yml', workflow) }).toEqual({
        run,
        problems: ['h) job lint runs a heavy suite'],
      });
    }
    // the light configuration of npm test stays allowed
    const light = lightWorkflow();
    (light.jobs as Record<string, Mapping>).lint.steps = [{ run: 'npx jest --config jest.config.js' }];
    expect(startRuleProblems('wallet-api-ci.yml', light)).toEqual([]);
  });

  it('i) refuses build and test tools in a control job', () => {
    for (const run of ['npm ci && npm test', 'node script.js', 'yarn build', 'pnpm i', 'make test', 'npx jest']) {
      const signal = readWorkflow('a38-pr-event.yml');
      (signal.jobs as Record<string, Mapping>).event.steps = [{ run: `echo x\n${run}` }];
      expect(startRuleProblems('a38-pr-event.yml', signal)).toEqual([`i) control job event runs ${run.split(' ')[0]}`]);
    }
    const setup = readWorkflow('auto-release-pr.yaml');
    (setup.jobs as Record<string, Mapping>)['create-release-pr'].steps = [{ uses: 'actions/setup-node@0' }];
    expect(startRuleProblems('auto-release-pr.yaml', setup)).toEqual([
      'i) control job create-release-pr uses actions/setup-node@0',
    ]);
  });

  it('g) refuses a deploy or serialized control workflow that cancels or changes its group', () => {
    const deploy = readWorkflow('wallet-api-prd.yml');
    const promote = (deploy.jobs as Record<string, Mapping>).promote;
    promote.concurrency = { group: 'wallet-api-image-latest', 'cancel-in-progress': true };
    expect(startRuleProblems('wallet-api-prd.yml', deploy)).toEqual([
      'g) promote concurrency lacks cancel-in-progress: false',
    ]);
    const status = readWorkflow('release-pr-status.yml');
    status.concurrency = { group: 'release-pr-status-${{ github.ref }}', 'cancel-in-progress': true };
    expect(startRuleProblems('release-pr-status.yml', status)).toEqual([
      'g) workflow concurrency group changed',
      'g) workflow concurrency lacks cancel-in-progress: false',
    ]);
    const build = readWorkflow('wallet-api-dev.yml');
    (build.jobs as Record<string, Mapping>)['build-and-push'].concurrency = { group: 'x', 'cancel-in-progress': true };
    delete (build.jobs as Record<string, Mapping>).promote.concurrency;
    expect(startRuleProblems('wallet-api-dev.yml', build)).toEqual([
      'g) build-and-push has a concurrency it does not have today',
      'g) promote lost its concurrency',
    ]);
  });

  it('e) refuses schedule and workflow_run outside the control workflows and labels other than ci', () => {
    const scheduled = lightWorkflow();
    (scheduled.on as Mapping).schedule = [{ cron: '0 * * * *' }];
    (scheduled.on as Mapping).workflow_run = { workflows: ['Wallet API CI'] };
    expect(startRuleProblems('wallet-api-ci.yml', scheduled)).toEqual([
      'e) schedule outside the control workflows',
      'e) workflow_run outside the control workflows',
      'f) light workflow starts on schedule',
      'f) light workflow starts on workflow_run',
    ]);
    const full = lightWorkflow();
    (full.jobs as Record<string, Mapping>).lint.steps = [
      { if: "contains(github.event.pull_request.labels.*.name, 'ci:full')", run: 'npm run lint -- --max-warnings 0' },
    ];
    expect(startRuleProblems('wallet-api-ci.yml', full)).toEqual([
      'e) job lint reacts to the label ci:full; only ci exists',
    ]);
    expect(labelNames("github.event.label.name == 'CI' || 'e2e' == github.event.label.name")).toEqual(['CI', 'e2e']);
  });
});
