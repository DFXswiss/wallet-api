import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';
import {
  commentContext,
  dispatchContext,
  evaluate,
  GATE_JOB_IF,
  GUARD_JOB_IF,
  HEAVY_CANCEL_GROUP,
  HEAVY_GROUP,
  HEAD_CHECK_STEP,
  interpolate,
  LIGHT_CANCEL_GROUP,
  LIGHT_GROUP,
  LIGHT_JOB_IF,
  LONG_LIVED_BRANCHES,
  pullRequestContext,
  pushContext,
  closedContext,
  PLATFORM_APPS,
  RETIRED_APP_LOGINS,
  BOT_ASSOCIATION_CASES,
  laterStepConditionAllowed,
  LIGHT_ACTIONS,
  RELEASE_CHECK_STEP,
  RELEASE_SIGNAL_JOBS,
  LIGHT_JOB_KEYS,
  LIGHT_JOB_PINS,
  rawConditionAllowed,
  RELEASE_GATE_GROUP,
  RELEASE_GATE_JUDGE_IF,
  RELEASE_GATE_PR_IF,
  RELEASE_PR_IF,
  RELEASE_STATUS_NAMES,
  REPO,
  REQUIRED_CHECK_NAMES,
  reviewOneBody,
  scheduleContext,
  STATUS_GROUP,
  STATUS_JOB_IF,
  workflowRunContext,
} from './workflow-ci-rule.fixtures';

// The CI start rule of CONTRIBUTING.md (owner rule "No CI before Review 1"):
// 1. on a pull request no run that takes a runner starts before a Review 1 comment names its current head; the label
//    `ci` does not lift this, and a new commit voids it until a Review 1 comment names the new head;
// 2. the gate ci-after-review-1.yml then dispatches only the light checks (a draft also needs the label `ci`);
// 3. the only exception are the release pull requests of auto-release-pr.yaml (develop -> staging, staging -> main, head
//    in this repository, opened by github-actions[bot]), which keep their light checks automatically;
// 4. heavy suites never start automatically, only by hand (workflow_dispatch);
// 5. a newer commit cancels the light and heavy runs of the older one at once (cancellers, without a runner); deploy
//    workflows keep their serialization.
// This test reads every workflow and fails when one breaks the rule. It is part of `npm test` (the light check "Test").

type Mapping = Record<string, unknown>;

// Light jobs: no service, database, browser or Docker build.
export const LIGHT: Record<string, string[]> = {
  'wallet-api-ci.yml': ['format', 'lint', 'build', 'test'],
};
// Control jobs: they build and test nothing (event signals, the A38 guard, the gate, release statuses, housekeeping).
export const CONTROL: Record<string, string[]> = {
  'a38-pr-event.yml': ['event'],
  'release-source-branch.yml': ['signal'],
  'release-pr-author.yml': ['signal'],
  'release-pr-status.yml': ['status'],
  'release-gate-main.yml': ['judge', 'verdict'],
  'a38-guard.yml': ['guard'],
  'ensure-branches.yml': ['ensure'],
  'auto-release-pr.yaml': ['create-release-pr'],
  'ci-after-review-1.yml': ['gate'],
};
// Cancellers: one per light or heavy workflow; a push to a branch joins that workflow's group for the branch. The light
// one on every branch but develop, staging and main (their push runs cancel each other in their own group), the heavy
// one on every branch (a heavy run started by hand on a long-lived branch is cancelled by its next commit as well).
export const CANCELLERS: Record<
  string,
  { target: string; job: string; group: string; targetGroup: string; push: Mapping }
> = {
  'cancel-light-wallet-api-ci.yml': {
    target: 'wallet-api-ci.yml',
    job: 'cancel',
    group: LIGHT_CANCEL_GROUP,
    targetGroup: LIGHT_GROUP,
    push: { 'branches-ignore': LONG_LIVED_BRANCHES },
  },
  'cancel-heavy-wallet-api-heavy.yml': {
    target: 'wallet-api-heavy.yml',
    job: 'cancel',
    group: HEAVY_CANCEL_GROUP,
    targetGroup: HEAVY_GROUP,
    push: { branches: ['**'] },
  },
};
// Deploy workflows: they keep their non-cancelling serialization.
export const DEPLOY: Record<string, string[]> = {
  'wallet-api-dev.yml': ['build-and-push', 'promote'],
  'wallet-api-stg.yml': ['build-and-push', 'promote'],
  'wallet-api-prd.yml': ['build-and-push', 'promote'],
};
export const HEAVY_FILE = 'wallet-api-heavy.yml';
export const GATE_FILE = 'ci-after-review-1.yml';
// Control workflows serialized by design: one run at a time (cancel-in-progress false), so a run in progress is never
// cancelled; a newer run replaces a waiting one of the same group.
export const SERIALIZED_CONTROL = [
  'a38-guard.yml',
  'release-pr-status.yml',
  'release-gate-main.yml',
  'auto-release-pr.yaml',
];

// The concurrency of the deploy and serialized control workflows, per scope (`workflow` or a job id): a run in progress
// is never cancelled (cancel-in-progress false), and a newer run replaces a waiting one of the same group. A string is
// the exact group, `contains` a part of a longer expression.
type GroupPin = string | { contains: string };
export const NON_CANCELLING: Record<string, Record<string, GroupPin>> = {
  'wallet-api-dev.yml': { promote: 'wallet-api-image-beta' },
  'wallet-api-stg.yml': { promote: 'wallet-api-image-stg' },
  'wallet-api-prd.yml': { promote: 'wallet-api-image-latest' },
  // the template group of DFXswiss/agent, pinned in full by test/workflow-runners.spec.ts
  'a38-guard.yml': { workflow: { contains: "format('a38-pr-guard-pr-{0}-{1}', github.repository" } },
  // one sweep group; a signal completion that did not run its job gets a group of its own
  'release-pr-status.yml': { workflow: STATUS_GROUP },
  // one judgement group; a start with nothing to do gets a group of its own
  'release-gate-main.yml': { workflow: RELEASE_GATE_GROUP },
  'auto-release-pr.yaml': { workflow: 'auto-release-pr' },
};

export const MANUAL_TRIGGERS = ['workflow_dispatch', 'workflow_call'];
// The only triggers of a light workflow, and the branches its push names.
export const LIGHT_TRIGGERS = ['pull_request', 'push', 'workflow_dispatch', 'workflow_call'];
// The pull_request types of a light workflow, for the release pull requests only. No `labeled`: the label `ci` starts
// nothing; no ready_for_review: leaving draft starts nothing.
export const LIGHT_PR_TYPES = ['opened', 'synchronize', 'reopened'];
// The base branches of every pull_request trigger: the release pull requests' bases.
export const RELEASE_BASES = ['staging', 'main'];
export const LIGHT_GROUPS: Record<string, string> = { 'wallet-api-ci.yml': LIGHT_GROUP };

// The events of a pull request: a job started by one of them may take a runner before Review 1.
export const PR_EVENTS = [
  'pull_request',
  'pull_request_target',
  'pull_request_review',
  'pull_request_review_comment',
  'issue_comment',
  'workflow_run',
];
// The pull request events each workflow may use; every other workflow uses none.
export const PR_EVENT_TRIGGERS: Record<string, string[]> = {
  'wallet-api-ci.yml': ['pull_request'],
  'a38-pr-event.yml': ['pull_request'],
  'release-source-branch.yml': ['pull_request'],
  'release-pr-author.yml': ['pull_request'],
  'ci-after-review-1.yml': ['issue_comment'],
  'a38-guard.yml': ['issue_comment', 'workflow_run'],
  'release-pr-status.yml': ['workflow_run'],
  // the verdict run on the release pull request into main (its job condition), record comments and completions
  'release-gate-main.yml': ['pull_request', 'issue_comment', 'workflow_run'],
  // a closed pull request, for the runner-free cancellers (their only job is skipped)
  'cancel-light-wallet-api-ci.yml': ['pull_request'],
  'cancel-heavy-wallet-api-heavy.yml': ['pull_request'],
};
// The exact condition of every job of a workflow with a pull request event: the gate, the guard's marker condition,
// release pull requests only, or the light job condition. A job may instead be skipped (`if: false`).
export const PR_JOB_IF: Record<string, Record<string, string>> = {
  'wallet-api-ci.yml': { format: LIGHT_JOB_IF, lint: LIGHT_JOB_IF, build: LIGHT_JOB_IF, test: LIGHT_JOB_IF },
  'a38-pr-event.yml': { event: RELEASE_PR_IF },
  'release-source-branch.yml': { signal: RELEASE_PR_IF },
  'release-pr-author.yml': { signal: RELEASE_PR_IF },
  'ci-after-review-1.yml': { gate: GATE_JOB_IF },
  'a38-guard.yml': { guard: GUARD_JOB_IF },
  'release-pr-status.yml': { status: STATUS_JOB_IF },
  'release-gate-main.yml': { judge: RELEASE_GATE_JUDGE_IF, verdict: RELEASE_GATE_PR_IF },
};
// The one line of the gate that starts a workflow, and the workflows it may start: the light ones only, always with the
// inputs pr and head (a light workflow at the head that declares no such inputs is skipped, never dispatched).
export const GATE_DISPATCH =
  'gh workflow run "${workflow}" --repo "${REPO}" --ref "${head_ref}" -f pr="${PR}" -f head="${head_sha}"';
export const GATE_DISPATCH_LINES = [GATE_DISPATCH];
// The remedy the gate names for a branch whose light workflow at the head declares no inputs pr and head.
export const GATE_REMEDY = 'Take develop into the branch once, then post Review 1 for the new head.';
// How the gate reads the light workflow at the head: raw, as data.
export const GATE_READ =
  'if ! definition=$(gh api -H "Accept: application/vnd.github.raw" ' +
  '"repos/${REPO}/contents/.github/workflows/${workflow}?ref=${head_sha}" 2>&1); then';
// The light workflow as develop had it before the CI start rule (12566e466b7936a630c5c6cbc6c74bd44be92ce3): its
// triggers and the condition of each of its jobs.
export const OLD_LIGHT_WORKFLOW = [
  'name: Wallet API CI',
  'on:',
  '  pull_request:',
  '    types: [opened, synchronize, reopened, labeled]',
  '  push:',
  '    branches:',
  '      - develop',
  '      - staging',
  '      - main',
  '  workflow_dispatch:',
  'jobs:',
  ...['format', 'lint', 'build', 'test'].flatMap((id) => [
    `  ${id}:`,
    "    if: github.event_name != 'pull_request' || !github.event.pull_request.draft || " +
      "contains(github.event.pull_request.labels.*.name, 'ci')",
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: npm ci',
  ]),
  '',
].join('\n');
// The rule of CONTRIBUTING.md for a draft (decision D1 of the five repositories), pinned word for word.
export const DRAFT_ORDER_RULE =
  'On a draft, set the label `ci` first and then post the Review 1 comment. In the reverse order nothing starts: a ' +
  'person then starts the gate by hand (`gh workflow run ci-after-review-1.yml -f pr=<n>`) or posts the Review 1 ' +
  'comment again.';

// The rule sentences of the items of the CI start rule in CONTRIBUTING.md, word for word (whitespace made one space).
export const CI_RULE_SENTENCES = [
  'On a pull request no run that takes a runner starts before a Review 1 comment for its current head exists',
  'The label `ci` does not lift this, and a new commit voids it until a Review 1 comment names the new head.',
  'Draft or not, once the Review 1 comment for the head exists only the light checks start automatically; a draft ' +
    'also needs the label `ci`.',
  'Heavy suites never start automatically (no push, pull request, comment, label, ready for review, `workflow_run`, ' +
    'schedule, A38 guard or CI controller).',
  "They start only by hand, by a person or on a person's explicit order.",
  'A newer commit cancels everything of the older one at once (light runs and heavy runs of its branch).',
  'This does not hold in the cases that section "Limits of the cancellers" lists: the close of a conflicted pull ' +
    'request, a newer commit that leaves a release pull request conflicted, a skip instruction (the `[skip ci]` ' +
    'markers or the trailer `skip-checks: true`) in a push or in the head commit of a pull request, and a branch ' +
    'created before this rule until `develop` is merged into it once.',
  'The only exception: the release pull requests that `auto-release-pr.yaml` opens (`develop` -> `staging` and ' +
    '`staging` -> `main`, head branch in this repository, opened by `github-actions[bot]`).',
  'so they keep their light checks automatically, draft or not, and the signals of their status (below).',
  'The deploy workflows keep their serialization: a run in progress is never cancelled, and a newer run replaces a ' +
    'waiting one of the same group.',
  'A concurrency group holds one run in progress and at most one waiting run: with `cancel-in-progress: false` a run ' +
    'in progress is never cancelled, and a newer run replaces a waiting one of the same group, which ends cancelled; ' +
    'the newest run decides.',
  // "What runs when"
  'There is no `labeled` and no `ready_for_review` trigger: neither a label nor leaving draft starts CI.',
];

/** The pinned rule sentences that the prose of the CI start rule section no longer holds. */
export function missingRuleSentences(prose: string): string[] {
  return CI_RULE_SENTENCES.filter((sentence) => !prose.includes(sentence));
}

// The concurrency group of a control signal on a pull request, and of a push-only control workflow.
export const PR_GROUP = '${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}';
export const REF_GROUP = '${{ github.workflow }}-${{ github.ref }}';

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

function stepsOf(job: Mapping): Mapping[] {
  return Array.isArray(job.steps) ? (job.steps as Mapping[]) : [];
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

function sameList(actual: unknown, expected: string[]): boolean {
  return (
    Array.isArray(actual) && actual.length === expected.length && actual.every((v, i) => String(v) === expected[i])
  );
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
// Docker in deploy jobs: build-and-push builds and pushes the image; promote only retags it.
export const DOCKER_JOBS: Record<string, Record<string, 'build' | 'retag'>> = {
  'wallet-api-dev.yml': { 'build-and-push': 'build', promote: 'retag' },
  'wallet-api-stg.yml': { 'build-and-push': 'build', promote: 'retag' },
  'wallet-api-prd.yml': { 'build-and-push': 'build', promote: 'retag' },
};

/** Whether a job's run of the gate starts exactly the light workflows, with the pinned dispatch lines only. */
function gateDispatchAllowed(file: string, id: string, job: Mapping): boolean {
  if (file !== GATE_FILE || id !== 'gate') return false;
  const steps = stepsOf(job);
  if (steps.length !== 1) return false;
  const env = isMapping(steps[0].env) ? steps[0].env : {};
  if (String(env.LIGHT_WORKFLOWS ?? '') !== Object.keys(LIGHT).join(' ')) return false;
  const starts = String(steps[0].run ?? '')
    .split('\n')
    .filter((line) => WORKFLOW_START.test(line))
    .map((line) => line.trim());
  return starts.length === GATE_DISPATCH_LINES.length && starts.every((line, i) => line === GATE_DISPATCH_LINES[i]);
}

/** Whether a job is skipped by its condition and so takes no runner. */
function skipped(job: Mapping): boolean {
  return normalize(job.if) === 'false';
}

/** The reasons why a workflow breaks the CI start rule; empty when it keeps it. */
export function startRuleProblems(file: string, workflow: Mapping): string[] {
  const problems: string[] = [];
  const triggers = triggersOf(workflow);
  const names = Object.keys(triggers);
  const automatic = names.filter((name) => !MANUAL_TRIGGERS.includes(name));
  const prTriggered = names.includes('pull_request') || names.includes('pull_request_target');
  const control = file in CONTROL;
  const canceller = CANCELLERS[file];
  const allowed = [
    ...(LIGHT[file] ?? []),
    ...(CONTROL[file] ?? []),
    ...(DEPLOY[file] ?? []),
    ...(canceller ? [canceller.job] : []),
  ];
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
    for (const step of stepsOf(job)) {
      if (DOCKER_ACTION.test(String(step.uses ?? '')) || DOCKER_RUN.test(String(step.run ?? ''))) {
        problems.push(`b) light job ${id} builds or runs Docker`);
      }
    }
  }

  // c) a light workflow: pull_request only with the release types, workflow_dispatch with the inputs pr and head.
  if (file in LIGHT) {
    if (names.includes('pull_request')) {
      const config = triggers.pull_request;
      const types = isMapping(config) ? config.types : undefined;
      if (!Array.isArray(types)) {
        problems.push(`c) pull_request lists no types; list ${LIGHT_PR_TYPES.join(', ')}`);
      } else {
        for (const type of types) {
          if (!LIGHT_PR_TYPES.includes(String(type)))
            problems.push(`c) pull_request type ${String(type)} is not allowed`);
        }
        for (const type of LIGHT_PR_TYPES) {
          if (!types.map(String).includes(type)) problems.push(`c) pull_request lacks the type ${type}`);
        }
      }
    }
    const dispatch = triggers.workflow_dispatch;
    const inputs = isMapping(dispatch) && isMapping(dispatch.inputs) ? dispatch.inputs : {};
    if (!sameList(Object.keys(inputs), ['pr', 'head']))
      problems.push('c) workflow_dispatch lacks exactly the inputs pr, head');
    for (const [key, input] of Object.entries(inputs)) {
      if (!isMapping(input) || input.required !== true || input.type !== 'string') {
        problems.push(`c) input ${key} is not a required string`);
      }
    }
  }

  // d) a newer commit cancels the run of the older one.
  if (file in LIGHT || file === HEAVY_FILE) {
    const concurrency = workflow.concurrency;
    const group = isMapping(concurrency) ? String(concurrency.group ?? '') : '';
    if (!isMapping(concurrency) || concurrency['cancel-in-progress'] !== true) {
      problems.push('d) concurrency lacks cancel-in-progress: true');
    }
    const expected = file === HEAVY_FILE ? HEAVY_GROUP : LIGHT_GROUPS[file];
    if (group !== expected) problems.push(`d) concurrency group is not exactly ${expected}`);
  } else if (
    (prTriggered || names.includes('push')) &&
    !(file in DEPLOY) &&
    !SERIALIZED_CONTROL.includes(file) &&
    !canceller
  ) {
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
  // workflow (but the gate's dispatch of the light workflows), and Docker only in the deploy jobs.
  if (automatic.length > 0) {
    for (const [id, job] of jobs) {
      const light = (LIGHT[file] ?? []).includes(id);
      if (!light && job.services !== undefined) problems.push(`h) job ${id} has services`);
      if (!light && job.container !== undefined) problems.push(`h) job ${id} has a container`);
      if (HEAVY_WORKFLOW_USE.test(String(job.uses ?? ''))) problems.push(`h) job ${id} calls the heavy workflow`);
      const docker = DOCKER_JOBS[file]?.[id];
      const dispatchAllowed = gateDispatchAllowed(file, id, job);
      for (const step of stepsOf(job)) {
        const run = String(step.run ?? '');
        const uses = String(step.uses ?? '');
        if (HEAVY_COMMAND.test(run)) problems.push(`h) job ${id} runs a heavy suite`);
        if ((WORKFLOW_START.test(run) && !dispatchAllowed) || HEAVY_WORKFLOW_USE.test(uses)) {
          problems.push(`h) job ${id} starts a workflow`);
        }
        if (SERVICE_RUN.test(run) || SERVICE_ACTION.test(uses))
          problems.push(`h) job ${id} starts a browser or service`);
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
    for (const step of stepsOf(job)) {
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
    const conditions = [job.if, ...stepsOf(job).map((step) => step.if)].filter((c) => c !== undefined).map(String);
    for (const label of conditions.flatMap(labelNames)) {
      if (label.toLowerCase() !== 'ci') problems.push(`e) job ${id} reacts to the label ${label}; only ci exists`);
    }
  }

  // f) a light workflow starts only on pull_request (release pull requests), push to the long-lived branches, or by hand.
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
  }

  // g) deploy and serialized control workflows keep their non-cancelling concurrency.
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

  // j) no CI before Review 1: a workflow with a pull request event uses only the events allowed for it, its
  // pull_request names only the release bases, and every job carries the exact condition pinned for it (the gate, the
  // guard's marker condition, release pull requests only, the light job condition) or is skipped.
  const prEvents = names.filter((name) => PR_EVENTS.includes(name));
  for (const name of prEvents) {
    if (!(PR_EVENT_TRIGGERS[file] ?? []).includes(name)) {
      problems.push(`j) ${name} is no allowed trigger here; it would start a run before Review 1`);
    }
  }
  if (names.includes('pull_request') && CANCELLERS[file]) {
    // a canceller follows the close of every pull request, nothing else
    const config = triggers.pull_request;
    if (!isMapping(config) || !sameList(Object.keys(config), ['types']) || !sameList(config.types, ['closed'])) {
      problems.push('j) a canceller follows pull_request only with the type closed');
    }
  } else if (names.includes('pull_request')) {
    const config = triggers.pull_request;
    if (!isMapping(config) || !sameList(config.branches, RELEASE_BASES)) {
      problems.push(`j) pull_request does not name exactly the branches ${RELEASE_BASES.join(', ')}`);
    }
    for (const key of isMapping(config) ? Object.keys(config) : []) {
      if (!['branches', 'types'].includes(key)) problems.push(`j) pull_request has the filter ${key}`);
    }
  }
  if (names.includes('issue_comment')) {
    const config = triggers.issue_comment;
    const types = isMapping(config) ? config.types : undefined;
    const expected = file === GATE_FILE ? ['created'] : ['created', 'edited', 'deleted'];
    if (!sameList(types, expected)) problems.push(`j) issue_comment types are not exactly ${expected.join(', ')}`);
  }
  if (prEvents.length > 0) {
    for (const [id, job] of jobs) {
      if (skipped(job)) continue;
      const pinned = PR_JOB_IF[file]?.[id];
      if (pinned === undefined || normalize(job.if) !== normalize(pinned)) {
        problems.push(`j) job ${id} can take a runner on ${prEvents.join(', ')} before Review 1`);
      } else if (!rawConditionAllowed(job.if)) {
        // the normalised text matches, but GitHub would read the raw value as a format(...) string, always true
        problems.push(`j) job ${id} condition is no single expression`);
      }
    }
  }
  // the raw value of every pinned job condition, also of a workflow without a pull request event (the light workflow
  // on push and dispatch)
  for (const [id, job] of jobs) {
    if (prEvents.length === 0 && PR_JOB_IF[file]?.[id] !== undefined && !rawConditionAllowed(job.if)) {
      problems.push(`j) job ${id} condition is no single expression`);
    }
  }

  // k) a canceller: only push to the branches other than the long-lived ones, the exact group of its target workflow
  // with cancel-in-progress, no permission, and only skipped jobs.
  if (canceller) {
    if (!sameList([...names].sort(), ['pull_request', 'push'])) {
      problems.push('k) canceller starts on something else than push and a closed pull request');
    }
    if (JSON.stringify(canonical(triggers.push)) !== JSON.stringify(canonical(canceller.push))) {
      problems.push(`k) canceller push is not exactly ${JSON.stringify(canceller.push)}`);
    }
    const concurrency = workflow.concurrency;
    if (
      !isMapping(concurrency) ||
      concurrency.group !== canceller.group ||
      concurrency['cancel-in-progress'] !== true
    ) {
      problems.push(`k) canceller concurrency is not exactly ${canceller.group} with cancel-in-progress: true`);
    }
    if (!isMapping(workflow.permissions) || Object.keys(workflow.permissions).length > 0) {
      problems.push('k) canceller has permissions');
    }
    if (
      !sameList(
        jobs.map(([id]) => id),
        [canceller.job],
      )
    )
      problems.push(`k) canceller has jobs other than ${canceller.job}`);
    for (const [id, job] of jobs) if (!skipped(job)) problems.push(`k) canceller job ${id} is not skipped`);
  }

  // l) no job outside the light workflows carries a required check name: skipped, it would count as a passed check.
  if (!(file in LIGHT)) {
    const required = REQUIRED_CHECK_NAMES.map((name) => name.toLowerCase());
    for (const [id, job] of jobs) {
      const name = String(job.name ?? id);
      if (required.includes(name.toLowerCase())) problems.push(`l) job ${id} carries the required check name ${name}`);
    }
  }
  // no job of any workflow carries the name of a required release status: a skipped job of that name would stand in for
  // the status that release-pr-status.yml posts (failing) on a pull request into staging or main that is no release
  const statuses = RELEASE_STATUS_NAMES.map((name) => name.toLowerCase());
  for (const [id, job] of jobs) {
    const name = String(job.name ?? id);
    if (statuses.includes(name.toLowerCase())) problems.push(`l) job ${id} carries the required status name ${name}`);
  }

  return problems;
}

/** A trigger configuration with sorted keys and without the `description` of its inputs (text, not behaviour). */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isMapping(value)) return value ?? null;
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => key !== 'description')
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

// The keys of the head check step, exactly: no if, continue-on-error, shell, timeout-minutes or working-directory.
const HEAD_CHECK_KEYS = ['env', 'name', 'run'];
// The cleanup steps of light jobs that may run after a failure, each pinned exactly (name, condition, command). No light
// job has one; a new one is added here on purpose, in the same reviewed change.
const PINNED_CLEANUP_STEPS: Mapping[] = [];

/**
 * n) Fail closed on the race: the first step of every light job is exactly the head check (before any checkout, keys
 * exactly name, env and run, each exactly as pinned); no light job continues on error (in any form, also as an
 * expression), and neither a light job nor the light workflow sets `defaults` (a default shell would replace the check's
 * shell). So a dispatch whose head moved fails instead of ending skipped or passing.
 */
export function headCheckProblems(file: string, workflow: Mapping): string[] {
  if (!(file in LIGHT)) return [];
  const problems: string[] = [];
  if ('defaults' in workflow) problems.push('n) the light workflow sets defaults');
  // a workflow env (BASH_ENV, PATH, ...) would reach the head check as well
  if ('env' in workflow) problems.push('n) the light workflow sets env');
  for (const [id, job] of jobsOf(workflow)) {
    if (!LIGHT[file].includes(id)) continue;
    const [first] = stepsOf(job);
    const same =
      isMapping(first) &&
      sameList(Object.keys(first).sort(), HEAD_CHECK_KEYS) &&
      first.name === HEAD_CHECK_STEP.name &&
      JSON.stringify(first.env) === JSON.stringify(HEAD_CHECK_STEP.env) &&
      first.run === HEAD_CHECK_STEP.run;
    if (!same) problems.push(`n) job ${id} does not start with the head check`);
    if ('continue-on-error' in job) problems.push(`n) job ${id} continues on error`);
    if ('defaults' in job) problems.push(`n) job ${id} sets defaults`);
    // the pinned shape: only the allowed keys (no needs, container, services, strategy, ...), runs-on, env and actions
    for (const key of Object.keys(job)) {
      if (!LIGHT_JOB_KEYS.includes(key) && key !== 'continue-on-error' && key !== 'defaults') {
        problems.push(`n) job ${id} has the key ${key}`);
      }
    }
    const pin = LIGHT_JOB_PINS[id];
    if (pin === undefined || job['runs-on'] !== pin['runs-on']) problems.push(`n) job ${id} runs-on is not pinned`);
    if (pin === undefined || JSON.stringify(job.env) !== JSON.stringify(pin.env)) {
      problems.push(`n) job ${id} env is not exactly as pinned`);
    }
    const uses = stepsOf(job)
      .filter((step) => step.uses !== undefined)
      .map((step) => String(step.uses))
      .sort();
    if (!sameList(uses, [...LIGHT_ACTIONS].sort())) problems.push(`n) job ${id} uses other actions than pinned`);
    // no later step runs after the failed check: no status function that runs a step after a failure or a cancel
    // (no light job has a cleanup step that would need one)
    stepsOf(job)
      .slice(1)
      .forEach((step, index) => {
        // an exact allowlist, independent of the event (test/workflow-ci-rule.fixtures.ts, laterStepConditionAllowed);
        // only an exactly pinned cleanup step is exempt
        const pinned = PINNED_CLEANUP_STEPS.some((cleanup) => JSON.stringify(cleanup) === JSON.stringify(step));
        if (!pinned && !laterStepConditionAllowed(step.if)) {
          problems.push(`n) step ${index + 2} of job ${id} runs after a failure`);
        }
      });
  }
  return problems;
}

/**
 * m) The complete trigger set of every workflow is pinned: trigger names, branches, types, inputs (without their
 * descriptions), schedules and the workflows a workflow_run follows. Any other trigger (status, check_suite, check_run,
 * merge_group, repository_dispatch, pull_request_target, ...), any other branch and any other followed workflow fails.
 */
export function triggerProblems(file: string, workflow: Mapping): string[] {
  const pin = TRIGGER_PINS[file];
  if (pin === undefined) return [`m) ${file} has no pinned trigger set`];
  const triggers = triggersOf(workflow);
  const problems: string[] = [];
  for (const name of Object.keys(triggers)) {
    if (!(name in pin)) problems.push(`m) ${name} is no pinned trigger of ${file}`);
  }
  for (const name of Object.keys(pin)) {
    if (!(name in triggers)) problems.push(`m) ${file} lacks its pinned trigger ${name}`);
    else if (JSON.stringify(canonical(triggers[name])) !== JSON.stringify(canonical(pin[name]))) {
      problems.push(`m) trigger ${name} of ${file} differs from its pin`);
    }
  }
  return problems;
}

const PR_BASES = { branches: ['staging', 'main'] };
const LONG_LIVED = ['develop', 'staging', 'main'];
// The complete trigger set of every workflow of this repository.
export const TRIGGER_PINS: Record<string, Mapping> = {
  // No pull_request (default CI budget): a release pull request takes the push run of its head commit.
  'wallet-api-ci.yml': {
    push: { branches: LONG_LIVED },
    workflow_dispatch: {
      inputs: { pr: { required: true, type: 'string' }, head: { required: true, type: 'string' } },
    },
  },
  'ci-after-review-1.yml': {
    issue_comment: { types: ['created'] },
    workflow_dispatch: { inputs: { pr: { required: true, type: 'string' } } },
  },
  'cancel-light-wallet-api-ci.yml': { push: { 'branches-ignore': LONG_LIVED }, pull_request: { types: ['closed'] } },
  'cancel-heavy-wallet-api-heavy.yml': { push: { branches: ['**'] }, pull_request: { types: ['closed'] } },
  'wallet-api-heavy.yml': { workflow_dispatch: null },
  'a38-pr-event.yml': {
    pull_request: { ...PR_BASES, types: ['opened', 'reopened', 'synchronize', 'edited', 'ready_for_review'] },
  },
  'a38-guard.yml': {
    issue_comment: { types: ['created', 'edited', 'deleted'] },
    schedule: [{ cron: '17,47 * * * *' }],
    workflow_dispatch: {
      inputs: {
        pr: { required: false, type: 'string' },
        all_open: { required: false, type: 'boolean', default: false },
      },
    },
    workflow_run: { workflows: ['a38 pr event', 'Wallet API CI'], types: ['completed'] },
  },
  'release-source-branch.yml': {
    pull_request: {
      ...PR_BASES,
      types: ['opened', 'synchronize', 'reopened', 'ready_for_review', 'edited', 'labeled', 'unlabeled'],
    },
  },
  'release-pr-author.yml': {
    pull_request: { ...PR_BASES, types: ['opened', 'synchronize', 'reopened', 'ready_for_review', 'edited'] },
  },
  'release-pr-status.yml': {
    workflow_run: { workflows: ['Release PR author', 'Release source branch', 'a38 pr event'], types: ['completed'] },
    schedule: [{ cron: '*/10 * * * *' }],
    workflow_dispatch: null,
  },
  'release-gate-main.yml': {
    pull_request: { ...PR_BASES, types: ['opened', 'synchronize', 'reopened'] },
    workflow_run: {
      workflows: ['Wallet API heavy suites', 'Wallet API CI', 'Release source branch'],
      types: ['completed'],
    },
    issue_comment: { types: ['created', 'edited', 'deleted'] },
    schedule: [{ cron: '*/10 * * * *' }],
    workflow_dispatch: null,
  },
  'auto-release-pr.yaml': { push: { branches: ['develop', 'staging'] }, workflow_dispatch: null },
  'ensure-branches.yml': { push: { branches: ['main'] } },
  'wallet-api-dev.yml': { push: { branches: ['develop'] }, workflow_dispatch: null },
  'wallet-api-stg.yml': { push: { branches: ['staging'] }, workflow_dispatch: null },
  'wallet-api-prd.yml': { push: { branches: ['main'] }, workflow_dispatch: null },
};

/** A value with the keys of every mapping sorted, so the hash depends on the content, not on comments or key order. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!isMapping(value)) return value ?? null;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortedKeys(value[key])]),
  );
}

/** The normalised content hash of a workflow: SHA-256 of its parsed content with sorted keys (comments are ignored). */
export function workflowHash(workflow: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(sortedKeys(workflow)))
    .digest('hex');
}

// The stable control workflows, pinned as whole files: any change of their content (a trigger, a permission, a
// condition, a line of a script) fails here and is made on purpose, with a new hash, in the same reviewed change.
export const STABLE_CONTROL_HASHES: Record<string, string> = {
  // the script comment on the base check names the push run of a release pull request (default CI budget)
  'ci-after-review-1.yml': '02596a5a7224f8de0d8d42b537a39c3f52f8d42cf45f9231530f475a05ad4490',
  'cancel-light-wallet-api-ci.yml': 'd7e2f8b92482c1deb6394fa2975e4908313b87c81473eee40d3ac6945c31e515',
  'cancel-heavy-wallet-api-heavy.yml': '1bd9a4c99d0e779e6af4a156c1a4fea2ced20a19d63dd5cdd48bd43a4b51a5f0',
  'a38-guard.yml': '80dd9dd07dc006847f54d3b89a249064e1b129401f942cfa101e45b8d2ce8807',
  'a38-pr-event.yml': 'fbfa30d6f305c1f2eebd51eeea7d255197225dd208e1a27241d3440b44c66937',
  'release-source-branch.yml': '749ea36e675907d88f4f1319656eeb436b4c1464e052dffca0c2780592b3fe8a',
  'release-pr-author.yml': 'bc7fa295979c51e0d1639df634024b7a107989580a0eaddb334efee4cef150b6',
  'release-pr-status.yml': '633bc0a735904f021d7d923fe700d003074d03be7aabb4bef7f22bef925d09ac',
  'release-gate-main.yml': 'd3281e1fb692f2870be726c2906e544b9bb1a3593fde1e8f0c3962a4b6e08f1e',
};
// The gate's script alone, pinned exactly (also covered by the hash of its file).
export const GATE_SCRIPT_SHA256 = '1608f16dd0f0c401124af9bd8f0568fd708ec0540e917cdf5ff1d1767bb3e7ba';

const lightWorkflow = (): Mapping => ({
  on: {
    pull_request: { branches: [...RELEASE_BASES], types: [...LIGHT_PR_TYPES] },
    push: { branches: [...LONG_LIVED_BRANCHES] },
    workflow_dispatch: {
      inputs: { pr: { required: true, type: 'string' }, head: { required: true, type: 'string' } },
    },
  },
  concurrency: { group: LIGHT_GROUP, 'cancel-in-progress': true },
  jobs: { lint: { name: 'Lint', if: LIGHT_JOB_IF, 'runs-on': 'ubuntu-latest', steps: [{ run: 'npm run lint' }] } },
});

const LIGHT_IDS: Record<string, string[]> = { ...LIGHT };

describe('CI start rule', () => {
  it('knows every workflow', () => {
    const known = [
      ...Object.keys(LIGHT),
      ...Object.keys(CONTROL),
      ...Object.keys(DEPLOY),
      ...Object.keys(CANCELLERS),
      HEAVY_FILE,
    ];
    expect(workflowFiles()).toEqual([...known].sort());
  });

  it('pins the concurrency of every deploy and serialized control workflow', () => {
    expect(Object.keys(NON_CANCELLING).sort()).toEqual([...Object.keys(DEPLOY), ...SERIALIZED_CONTROL].sort());
  });

  it('names only jobs that exist', () => {
    for (const list of [LIGHT_IDS, CONTROL, DEPLOY]) {
      for (const [file, ids] of Object.entries(list)) {
        expect({ file, ids: jobsOf(readWorkflow(file)).map(([id]) => id) }).toEqual({ file, ids });
      }
    }
    for (const [file, { job }] of Object.entries(CANCELLERS)) {
      expect({ file, ids: jobsOf(readWorkflow(file)).map(([id]) => id) }).toEqual({ file, ids: [job] });
    }
  });

  it('has a canceller for every light and heavy workflow', () => {
    expect(
      Object.values(CANCELLERS)
        .map(({ target }) => target)
        .sort(),
    ).toEqual([...Object.keys(LIGHT), HEAVY_FILE].sort());
  });

  it.each(workflowFiles())('%s keeps the CI start rule', (file) => {
    expect(startRuleProblems(file, readWorkflow(file))).toEqual([]);
  });

  it.each(workflowFiles())('%s keeps its pinned trigger set', (file) => {
    expect(triggerProblems(file, readWorkflow(file))).toEqual([]);
  });

  it('n) starts every light job with the head check, so a stale dispatch fails instead of ending skipped', () => {
    for (const file of Object.keys(LIGHT)) expect(headCheckProblems(file, readWorkflow(file))).toEqual([]);
    const mutate = (change: (job: Mapping, steps: Mapping[]) => void) => {
      const workflow = readWorkflow('wallet-api-ci.yml');
      const job = (workflow.jobs as Record<string, Mapping>).test;
      change(job, job.steps as Mapping[]);
      return headCheckProblems('wallet-api-ci.yml', workflow);
    };
    const missing = ['n) job test does not start with the head check'];
    expect(mutate((_, steps) => steps.shift())).toEqual(missing);
    expect(mutate((_, steps) => steps.reverse())).toEqual(missing);
    expect(mutate((_, steps) => (steps[0].run = 'echo moved\nexit 0\n'))).toEqual(missing);
    // every key that could let the step pass, also as an expression
    for (const [key, value] of [
      ['continue-on-error', true],
      ['continue-on-error', '${{ true }}'],
      ['continue-on-error', false],
      ['shell', 'true {0}'],
      ['timeout-minutes', 0],
      ['working-directory', '/nonexistent'],
      ['if', 'false'],
    ] as [string, unknown][]) {
      expect({ key, value, problems: mutate((_, steps) => (steps[0][key] = value)) }).toEqual({
        key,
        value,
        problems: missing,
      });
    }
    expect(mutate((_, steps) => (steps[0].uses = 'actions/checkout@v4'))).toEqual([
      ...missing,
      'n) job test uses other actions than pinned',
    ]);
    // the pinned shape of the job: keys, runs-on, env, actions
    const shape: [string, (job: Mapping, steps: Mapping[]) => void, string[]][] = [
      ['needs', (job) => (job.needs = ['lint']), ['n) job test has the key needs']],
      ['container', (job) => (job.container = 'node:24'), ['n) job test has the key container']],
      ['services', (job) => (job.services = { pg: { image: 'postgres:16' } }), ['n) job test has the key services']],
      ['strategy', (job) => (job.strategy = { matrix: { os: ['a'] } }), ['n) job test has the key strategy']],
      ['runs-on', (job) => (job['runs-on'] = 'ubuntu-24.04'), ['n) job test runs-on is not pinned']],
      ['BASH_ENV', (job) => ((job.env as Mapping).BASH_ENV = '/tmp/x'), ['n) job test env is not exactly as pinned']],
      ['env removed', (job) => delete job.env, ['n) job test env is not exactly as pinned']],
      [
        'another checkout',
        (_, steps) => (steps[1].uses = 'actions/checkout@v4'),
        ['n) job test uses other actions than pinned'],
      ],
      [
        'one more action',
        (_, steps) => steps.push({ uses: 'some/action@0000000000000000000000000000000000000000' }),
        ['n) job test uses other actions than pinned'],
      ],
    ];
    for (const [why, change, problems] of shape) {
      expect({ why, problems: mutate(change) }).toEqual({ why, problems });
    }
    const workflowEnv = readWorkflow('wallet-api-ci.yml');
    workflowEnv.env = { BASH_ENV: '/tmp/x' };
    expect(headCheckProblems('wallet-api-ci.yml', workflowEnv)).toEqual(['n) the light workflow sets env']);
    const lintEnv = readWorkflow('wallet-api-ci.yml');
    (lintEnv.jobs as Record<string, Mapping>).lint.env = { PATH: '/tmp' };
    expect(headCheckProblems('wallet-api-ci.yml', lintEnv)).toEqual(['n) job lint env is not exactly as pinned']);
    // an env that makes the comparison always equal or never a dispatch
    expect(mutate((_, steps) => ((steps[0].env as Mapping).DISPATCHED_HEAD = '${{ github.sha }}'))).toEqual(missing);
    expect(mutate((_, steps) => ((steps[0].env as Mapping).EVENT = 'push'))).toEqual(missing);
    expect(mutate((_, steps) => delete (steps[0].env as Mapping).SHA)).toEqual(missing);
    // the job: continue-on-error in any form, defaults (a default shell)
    for (const value of [true, false, '${{ true }}', "${{ github.event_name == 'workflow_dispatch' }}"]) {
      expect({ value, problems: mutate((job) => (job['continue-on-error'] = value)) }).toEqual({
        value,
        problems: ['n) job test continues on error'],
      });
    }
    expect(mutate((job) => (job.defaults = { run: { shell: 'true {0}' } }))).toEqual(['n) job test sets defaults']);
    // with a status function only exactly success(), exactly cancelled() or a top-level `success() && ...`; everything
    // else is refused without evaluating anything, whatever the event
    for (const condition of [
      'always()',
      'Always()',
      'failure()',
      'FAILURE()',
      '!cancelled()',
      '!success()',
      '!Success()',
      'always() == 1',
      "failure() == '1'",
      "always() && github.ref == 'refs/heads/main'",
      "always() && 1 == '1'",
      "always() && format('{{0}}','x') == '{0}'",
      'always() && null == 0',
      "always() && contains(fromJSON('[1]'), '1')",
      'success() || true',
      'success() || failure()',
      "success() || github.event_name == 'push'",
      "success() && github.event_name == 'push' || always()",
      'success() && (a) || b',
      '(success() && true)',
      'success() == true',
      'success()&&',
      'success() && (a',
      'success() && a)',
      '${{ always() }}',
      "${{ success() }} && github.event_name == 'push'",
      // cancelled() runs after the failed check when the run is cancelled
      'cancelled()',
      'Cancelled()',
      '${{ cancelled() }}',
      'cancelled() && true',
      'cancelled() || success()',
      'always() && false',
      "failure() && 'a' == 'b'",
      '!always()',
      "always() && hashFiles('package.json') != ''",
      '!(success())',
      'always() &&',
      // a `${{` or `}}` left after removing one outer wrapper: GitHub splits it into format(...) and runs the step
      "success() && '${{ always() }}'",
      "success() && '${{ success() }}'",
      "success() && github.ref != '${{ always() }}'",
      "success() && 'x${{ failure() }}y'",
      "${{ success() && '${{ always() }}' }}",
      "github.ref == '${{ github.ref }}'",
      "success() && 'a}}b'",
      "success() && contains(github.ref, '${{')",
      // unreadable for the tokenizer (no `${{`): refused when it may hold a status function
      'success() && github.ref == "refs/heads/main"',
      'always() | true',
      'success() && `x`',
    ]) {
      expect({ condition, problems: mutate((_, steps) => (steps[3].if = condition)) }).toEqual({
        condition,
        problems: ['n) step 4 of job test runs after a failure'],
      });
    }
    // allowed: no status function (GitHub prefixes success() &&), exactly success() in any letter case, and a top-level
    // conjunction that starts with success() &&
    for (const condition of [
      "github.event_name == 'push'",
      'true',
      true,
      "'always()'",
      "'cancelled()'",
      'success()',
      'SUCCESS()',
      '${{ success() }}',
      'success ( )',
      "success() && github.event_name == 'push'",
      "success() && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
      "Success() && github.ref == 'refs/heads/main' && always()",
      "${{ success() && contains('a||b', 'b') }}",
    ]) {
      expect({ condition, problems: mutate((_, steps) => (steps[3].if = condition)) }).toEqual({
        condition,
        problems: [],
      });
    }
    for (const [, job] of jobsOf(readWorkflow('wallet-api-ci.yml'))) {
      expect(
        stepsOf(job)
          .slice(1)
          .filter((step) => step.if !== undefined),
      ).toEqual([]);
    }
    const withDefaults = readWorkflow('wallet-api-ci.yml');
    withDefaults.defaults = { run: { shell: 'true {0}' } };
    expect(headCheckProblems('wallet-api-ci.yml', withDefaults)).toEqual(['n) the light workflow sets defaults']);
    // the step never checks out: it is the first step and runs no action
    expect(HEAD_CHECK_STEP).not.toHaveProperty('uses');
    expect(Object.keys(HEAD_CHECK_STEP).sort()).toEqual(HEAD_CHECK_KEYS);
  });

  it('n) the head check fails exactly a dispatch whose head moved (run by bash as on the runner)', () => {
    const sha = 'a'.repeat(40);
    const check = (env: Record<string, string>) =>
      spawnSync('bash', ['-e', '-c', HEAD_CHECK_STEP.run], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', ...env },
      });
    const moved = check({ EVENT: 'workflow_dispatch', DISPATCHED_HEAD: 'b'.repeat(40), SHA: sha });
    expect(moved.status).toBe(1);
    expect(moved.stdout).toContain("::error::The branch moved after the gate's check; post Review 1 for the new head.");
    expect(check({ EVENT: 'workflow_dispatch', DISPATCHED_HEAD: '', SHA: sha }).status).toBe(1);
    expect(check({ EVENT: 'workflow_dispatch', DISPATCHED_HEAD: sha, SHA: sha }).status).toBe(0);
    expect(check({ EVENT: 'push', DISPATCHED_HEAD: '', SHA: sha }).status).toBe(0);
    // a pull_request run: only the release pairs with the head in this repository, by exact names
    const pr = (headRef: string, baseRef: string, headRepo = REPO) =>
      check({ EVENT: 'pull_request', SHA: sha, HEAD_REF: headRef, BASE_REF: baseRef, HEAD_REPO: headRepo, REPO });
    expect(pr('develop', 'staging').status).toBe(0);
    expect(pr('staging', 'main').status).toBe(0);
    for (const [headRef, baseRef, headRepo] of [
      ['Develop', 'staging', REPO],
      ['develop', 'Staging', REPO],
      ['STAGING', 'main', REPO],
      ['staging', 'Main', REPO],
      ['develop', 'main', REPO],
      ['feature', 'staging', REPO],
      ['develop', 'staging', 'someone/wallet-api'],
      ['develop', 'staging', REPO.toLowerCase()],
      ['develop', 'staging', ''],
      ['', '', REPO],
    ]) {
      const result = pr(headRef, baseRef, headRepo);
      expect({ headRef, baseRef, headRepo, status: result.status }).toEqual({ headRef, baseRef, headRepo, status: 1 });
      expect(result.stdout).toContain('::error::Only a release pull request');
    }
  });

  it('n) the tests of the head check catch each weakening of it', () => {
    const sha = 'a'.repeat(40);
    const status = (run: string, env: Record<string, string>) =>
      spawnSync('bash', ['-e', '-c', run], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } }).status;
    const prEnv = (headRef: string, baseRef: string, headRepo = REPO) => ({
      EVENT: 'pull_request',
      SHA: sha,
      HEAD_REF: headRef,
      BASE_REF: baseRef,
      HEAD_REPO: headRepo,
      REPO,
    });
    const mutations: [string, string, string, Record<string, string>][] = [
      ['no repository check', '[ "${HEAD_REPO}" != "${REPO}" ] || ', '', prEnv('develop', 'staging', 'x/y')],
      [
        'no pair check',
        '{ [ "${pair}" != "develop -> staging" ] && [ "${pair}" != "staging -> main" ]; }',
        'false',
        prEnv('feature', 'staging'),
      ],
      [
        'no pull_request branch',
        'if [ "${EVENT}" = "pull_request" ]; then',
        'if false; then',
        prEnv('Develop', 'staging'),
      ],
      [
        'a case-insensitive pair',
        'pair="${HEAD_REF} -> ${BASE_REF}"',
        'pair="$(echo "${HEAD_REF} -> ${BASE_REF}" | tr A-Z a-z)"',
        prEnv('Develop', 'staging'),
      ],
      [
        'no dispatch check',
        '[ "${DISPATCHED_HEAD}" != "${SHA}" ]',
        'false',
        { EVENT: 'workflow_dispatch', DISPATCHED_HEAD: 'b'.repeat(40), SHA: sha },
      ],
    ];
    for (const [why, original, replacement, env] of mutations) {
      expect(HEAD_CHECK_STEP.run).toContain(original);
      const real = status(HEAD_CHECK_STEP.run, env);
      const mutated = status(HEAD_CHECK_STEP.run.replace(original, replacement), env);
      expect({ why, real, mutated }).toEqual({ why, real: 1, mutated: 0 });
    }
  });

  it('starts every release-only signal job with the exact release check, before anything else', () => {
    for (const [file, id] of Object.entries(RELEASE_SIGNAL_JOBS)) {
      const job = (readWorkflow(file).jobs as Record<string, Mapping>)[id];
      const [first] = stepsOf(job);
      expect({ file, first }).toEqual({ file, first: RELEASE_CHECK_STEP });
      // no checkout or other action anywhere in the job, no way around the failed step
      expect({ file, uses: stepsOf(job).filter((step) => step.uses !== undefined) }).toEqual({ file, uses: [] });
      for (const key of ['continue-on-error', 'defaults', 'container', 'services', 'needs']) {
        expect({ file, key, present: key in job }).toEqual({ file, key, present: false });
      }
      expect({ file, ifs: stepsOf(job).filter((step) => step.if !== undefined) }).toEqual({ file, ifs: [] });
      expect({ file, env: 'env' in readWorkflow(file) }).toEqual({ file, env: false });
    }
    // every job that runs only for the release pull requests (RELEASE_PR_IF) and is no light job is listed
    for (const [file, jobs] of Object.entries(PR_JOB_IF)) {
      for (const [id, condition] of Object.entries(jobs)) {
        if (condition !== RELEASE_PR_IF) continue;
        expect({ file, id, listed: RELEASE_SIGNAL_JOBS[file] === id }).toEqual({ file, id, listed: true });
      }
    }
  });

  it('the release check fails a case variant, a fork and every other pair (run by bash), and catches its mutations', () => {
    const status = (run: string, headRef: string, baseRef: string, headRepo = REPO) =>
      spawnSync('bash', ['-e', '-c', run], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HEAD_REF: headRef, BASE_REF: baseRef, HEAD_REPO: headRepo, REPO },
      }).status;
    const run = RELEASE_CHECK_STEP.run;
    expect(status(run, 'develop', 'staging')).toBe(0);
    expect(status(run, 'staging', 'main')).toBe(0);
    for (const [headRef, baseRef, headRepo] of [
      ['Develop', 'staging', REPO],
      ['DEVELOP', 'staging', REPO],
      ['develop', 'Staging', REPO],
      ['Staging', 'main', REPO],
      ['staging', 'MAIN', REPO],
      ['develop', 'main', REPO],
      ['feature', 'staging', REPO],
      ['develop', 'staging', 'someone/wallet-api'],
      ['develop', 'staging', REPO.toUpperCase()],
      ['', '', ''],
    ]) {
      expect({ headRef, baseRef, headRepo, status: status(run, headRef, baseRef, headRepo) }).toEqual({
        headRef,
        baseRef,
        headRepo,
        status: 1,
      });
    }
    const mutations: [string, string, string, [string, string, string?]][] = [
      ['no repository check', '[ "${HEAD_REPO}" != "${REPO}" ] || ', '', ['develop', 'staging', 'x/y']],
      [
        'no pair check',
        '{ [ "${pair}" != "develop -> staging" ] && [ "${pair}" != "staging -> main" ]; }',
        'false',
        ['feature', 'staging'],
      ],
      [
        'a case-insensitive pair',
        'pair="${HEAD_REF} -> ${BASE_REF}"',
        'pair="$(echo "${HEAD_REF} -> ${BASE_REF}" | tr A-Z a-z)"',
        ['Develop', 'staging'],
      ],
      ['no failure', '  exit 1\n', '  exit 0\n', ['Develop', 'staging']],
    ];
    for (const [why, original, replacement, [headRef, baseRef, headRepo]] of mutations) {
      expect(run).toContain(original);
      expect({
        why,
        real: status(run, headRef, baseRef, headRepo),
        mutated: status(run.replace(original, replacement), headRef, baseRef, headRepo),
      }).toEqual({ why, real: 1, mutated: 0 });
    }
    // the job condition alone would run the job for a case variant: this is why the step is needed
    expect(evaluate(RELEASE_PR_IF, pullRequestContext({ head: 'Develop', base: 'staging' }))).toBe(true);
  });

  it('gives the gate no concurrency group', () => {
    // a set-aside comment run (job skipped) in a shared group would replace a waiting real gate run
    const gate = readWorkflow(GATE_FILE);
    expect('concurrency' in gate).toBe(false);
    for (const [, job] of jobsOf(gate)) expect('concurrency' in job).toBe(false);
  });

  it('G) pins every stable control workflow as a whole file by its normalised content hash', () => {
    for (const [file, hash] of Object.entries(STABLE_CONTROL_HASHES)) {
      expect({ file, hash: workflowHash(readWorkflow(file)) }).toEqual({ file, hash });
    }
    const gateScript = String(stepsOf((readWorkflow(GATE_FILE).jobs as Record<string, Mapping>).gate)[0].run);
    expect(createHash('sha256').update(gateScript).digest('hex')).toBe(GATE_SCRIPT_SHA256);
    // comments and key order are no content
    const text = readFileSync(join(workflowDir, GATE_FILE), 'utf8');
    expect(workflowHash(parse(`# a new comment\n${text}`))).toBe(STABLE_CONTROL_HASHES[GATE_FILE]);
    // every change of content is caught: one mutation per pinned file, and for the gate one per kind of change
    const mutations: [string, (workflow: Mapping) => void][] = [
      ['ci-after-review-1.yml', (w) => ((w.permissions as Mapping).contents = 'write')],
      ['ci-after-review-1.yml', (w) => (w.concurrency = { group: 'gate', 'cancel-in-progress': false })],
      [
        'ci-after-review-1.yml',
        (w) => {
          const step = stepsOf((w.jobs as Record<string, Mapping>).gate)[0];
          step.run = String(step.run).replace('"develop"', '"staging"');
        },
      ],
      [
        'ci-after-review-1.yml',
        (w) => {
          const step = stepsOf((w.jobs as Record<string, Mapping>).gate)[0];
          step.run = `${String(step.run)}echo "\${{ github.event.comment.body }}"\n`;
        },
      ],
      ['cancel-light-wallet-api-ci.yml', (w) => ((w.jobs as Record<string, Mapping>).cancel.if = true)],
      ['cancel-heavy-wallet-api-heavy.yml', (w) => (w.permissions = { actions: 'write' })],
      ['a38-guard.yml', (w) => ((w.jobs as Record<string, Mapping>).guard['timeout-minutes'] = 60)],
      ['a38-pr-event.yml', (w) => (w.permissions = { 'pull-requests': 'write' })],
      ['release-source-branch.yml', (w) => ((w.on as Mapping).pull_request_target = null)],
      ['release-pr-author.yml', (w) => (w.name = 'Release PR author 2')],
      ['release-pr-status.yml', (w) => ((w.on as Mapping).schedule = [{ cron: '* * * * *' }])],
      ['release-gate-main.yml', (w) => ((w.permissions as Mapping).actions = 'write')],
    ];
    for (const [file, change] of mutations) {
      const workflow = readWorkflow(file);
      change(workflow);
      expect({ file, changed: workflowHash(workflow) !== STABLE_CONTROL_HASHES[file] }).toEqual({
        file,
        changed: true,
      });
    }
    // every file of the list exists and is a control workflow or a canceller
    for (const file of Object.keys(STABLE_CONTROL_HASHES)) expect(file in CONTROL || file in CANCELLERS).toBe(true);
  });

  it('F) the guard tests catch each weakening of its workflow_run condition', () => {
    const mutations: [string, string, string, Parameters<typeof workflowRunContext>[0]][] = [
      [
        'no head repository check',
        'github.event.workflow_run.head_repository.full_name == github.repository && ',
        '',
        { event: 'pull_request', conclusion: 'success', pr: 5, branch: 'develop', headRepo: 'someone/wallet-api' },
      ],
      [
        'no release head check',
        "(github.event.workflow_run.head_branch == 'develop' || github.event.workflow_run.head_branch == 'staging')",
        'true',
        { event: 'pull_request', conclusion: 'success', pr: 5, branch: 'feature' },
      ],
      [
        'no success requirement for a pull_request run',
        "github.event.workflow_run.conclusion == 'success' && ",
        '',
        { event: 'pull_request', conclusion: 'failure', pr: 5, branch: 'Develop' },
      ],
      [
        'no cancelled check',
        "github.event.workflow_run.conclusion == 'cancelled' || ",
        '',
        { event: 'workflow_dispatch', conclusion: 'cancelled' },
      ],
      [
        'any event',
        "!(github.event.workflow_run.event == 'workflow_dispatch' || ",
        '!(true || ',
        { event: 'push', conclusion: 'success', branch: 'feature' },
      ],
    ];
    for (const [why, original, replacement, run] of mutations) {
      expect(GUARD_JOB_IF).toContain(original);
      const real = Boolean(evaluate(GUARD_JOB_IF, workflowRunContext(run)));
      const mutated = Boolean(evaluate(GUARD_JOB_IF.replace(original, replacement), workflowRunContext(run)));
      expect({ why, changed: real !== mutated }).toEqual({ why, changed: true });
    }
  });

  it('D) refuses a pinned job condition whose raw value GitHub would not read as one expression', () => {
    for (const condition of [
      `\${{ ${LIGHT_JOB_IF} }}`,
      LIGHT_JOB_IF,
      `\${{\n  ${LIGHT_JOB_IF}\n}}`,
      true,
      undefined,
      "github.ref == 'refs/heads/main'",
    ]) {
      expect({ condition, allowed: rawConditionAllowed(condition) }).toEqual({ condition, allowed: true });
    }
    for (const condition of [
      `\${{ ${LIGHT_JOB_IF} }} || \${{ false }}`,
      `\${{ ${LIGHT_JOB_IF} }} `.repeat(2),
      `${LIGHT_JOB_IF} && '\${{ x }}'`,
      `\${{ ${LIGHT_JOB_IF} && '}}' }}`,
      `${LIGHT_JOB_IF} }}`,
      `\${{ ${LIGHT_JOB_IF}`,
    ]) {
      expect({ condition, allowed: rawConditionAllowed(condition) }).toEqual({ condition, allowed: false });
    }
    // in a workflow: a raw value that matches the pin after normalising, but holds a second wrapper, is refused
    const workflow = readWorkflow('wallet-api-ci.yml');
    (workflow.jobs as Record<string, Mapping>).lint.if = `\${{ ${LIGHT_JOB_IF} }}`;
    expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual([]);
    const gate = readWorkflow(GATE_FILE);
    (gate.jobs as Record<string, Mapping>).gate.if = `\${{ ${GATE_JOB_IF} && '}}' == '}}' }}`;
    expect(startRuleProblems(GATE_FILE, gate)).toContain(
      'j) job gate can take a runner on issue_comment before Review 1',
    );
    // the raw check alone, with the normalised comparison satisfied
    const pinned = readWorkflow('a38-guard.yml');
    const guardIf = String((pinned.jobs as Record<string, Mapping>).guard.if);
    expect(rawConditionAllowed(guardIf)).toBe(true);
    expect(rawConditionAllowed(`${guardIf} && \${{ true }}`)).toBe(false);
  });

  it('pins the trigger set of exactly the workflows there are', () => {
    expect(Object.keys(TRIGGER_PINS).sort()).toEqual(workflowFiles());
  });

  it('m) refuses every trigger and branch that is not pinned', () => {
    const add = (file: string, name: string, config: unknown) => {
      const workflow = readWorkflow(file);
      (workflow.on as Mapping)[name] = config;
      return triggerProblems(file, workflow);
    };
    for (const [file, name, config] of [
      ['wallet-api-ci.yml', 'status', null],
      ['a38-guard.yml', 'check_suite', { types: ['completed'] }],
      ['release-pr-status.yml', 'check_run', { types: ['completed'] }],
      ['wallet-api-ci.yml', 'merge_group', null],
      ['ensure-branches.yml', 'repository_dispatch', null],
      ['wallet-api-heavy.yml', 'pull_request_target', null],
    ] as [string, string, unknown][]) {
      expect(add(file, name, config)).toEqual([`m) ${name} is no pinned trigger of ${file}`]);
    }
    const changed: [string, (on: Mapping) => void, string][] = [
      ['auto-release-pr.yaml', (on) => ((on.push as Mapping).branches = ['develop', 'staging', 'feature/*']), 'push'],
      ['ensure-branches.yml', (on) => ((on.push as Mapping).branches = ['main', 'develop']), 'push'],
      ['wallet-api-prd.yml', (on) => ((on.push as Mapping).branches = ['staging']), 'push'],
      [
        'release-pr-status.yml',
        (on) => ((on.workflow_run as Mapping).workflows as string[]).push('Wallet API CI'),
        'workflow_run',
      ],
      [
        'a38-guard.yml',
        (on) => ((on.workflow_run as Mapping).workflows = ['a38 pr event', 'dfx pr guard']),
        'workflow_run',
      ],
      ['a38-guard.yml', (on) => ((on.schedule as Mapping[])[0].cron = '* * * * *'), 'schedule'],
      ['ci-after-review-1.yml', (on) => ((on.issue_comment as Mapping).types = ['created', 'edited']), 'issue_comment'],
      ['a38-pr-event.yml', (on) => delete (on.pull_request as Mapping).branches, 'pull_request'],
    ];
    for (const [file, change, name] of changed) {
      const workflow = readWorkflow(file);
      change(workflow.on as Mapping);
      expect({ file, problems: triggerProblems(file, workflow) }).toEqual({
        file,
        problems: [`m) trigger ${name} of ${file} differs from its pin`],
      });
    }
    const dropped = readWorkflow('wallet-api-ci.yml');
    delete (dropped.on as Mapping).push;
    expect(triggerProblems('wallet-api-ci.yml', dropped)).toEqual([
      'm) wallet-api-ci.yml lacks its pinned trigger push',
    ]);
    expect(triggerProblems('codeql.yml', { on: { push: null } })).toEqual(['m) codeql.yml has no pinned trigger set']);
    // descriptions and key order are text, not behaviour
    const reordered = readWorkflow('wallet-api-ci.yml');
    const inputs = ((reordered.on as Mapping).workflow_dispatch as Mapping).inputs as Mapping;
    ((reordered.on as Mapping).workflow_dispatch as Mapping).inputs = {
      head: inputs.head,
      pr: { ...(inputs.pr as Mapping), description: 'x' },
    };
    expect(triggerProblems('wallet-api-ci.yml', reordered)).toEqual([]);
  });

  it('l) refuses a job named like a required release status in any workflow', () => {
    for (const [file, id] of [
      ['release-source-branch.yml', 'signal'],
      ['release-pr-author.yml', 'signal'],
      ['release-pr-status.yml', 'status'],
      ['release-gate-main.yml', 'judge'],
      ['release-gate-main.yml', 'verdict'],
    ]) {
      for (const name of [
        ...RELEASE_STATUS_NAMES,
        'release source branch',
        'RELEASE GATE',
        'Release Gate / Sync Tests',
      ]) {
        const workflow = readWorkflow(file);
        (workflow.jobs as Record<string, Mapping>)[id].name = name;
        expect(startRuleProblems(file, workflow)).toEqual([`l) job ${id} carries the required status name ${name}`]);
      }
    }
  });

  it('starts the heavy suites only by hand', () => {
    const heavy = readWorkflow(HEAVY_FILE);
    expect(Object.keys(triggersOf(heavy))).toEqual(['workflow_dispatch']);
    expect(jobsOf(heavy).map(([id]) => id)).toEqual(['architecture', 'sync', 'spark']);
    expect(heavy.concurrency).toEqual({ group: HEAVY_GROUP, 'cancel-in-progress': true });
  });

  it('states the order for a draft and the fallback for old branches in CONTRIBUTING.md', () => {
    const contributing = readFileSync(join(__dirname, '..', 'CONTRIBUTING.md'), 'utf8');
    const section = contributing.slice(
      contributing.indexOf('## CI start rule'),
      contributing.indexOf('## Development and release workflow'),
    );
    // prettier wraps the prose: compare with every run of whitespace made one space
    const prose = section.replace(/\s+/g, ' ');
    expect(prose).toContain(DRAFT_ORDER_RULE);
    // fork pull requests: never run a fork's workflows here
    expect(prose).toContain(
      "Never push a fork's head to a branch of this repository and dispatch it: its workflows and scripts would run " +
        "with this repository's token and secrets.",
    );
    expect(prose).not.toMatch(/pushing the reviewed head|fork's branch pushed to this repository/);
    // the comment runs are review-process runs of trusted A38 comments
    expect(prose).toContain('### Runs on comments are part of the review process');
    // a non-release pull request into staging or main has no window to pass on skipped runs
    expect(prose).toContain('There is no window in which such a pull request passes.');
    // old branches: nothing dispatched, the remedy
    expect(prose).toContain('The remedy for every old branch is to merge `develop` into it once');
    expect(prose).toContain(`logs the remedy, "${GATE_REMEDY}"`);
    // point 1 names the review-process exception
    expect(prose).toContain(
      'The one exception are the runs of the review process itself: the gate and the guard run a job for the A38 ' +
        'comments of the listed authors',
    );
    // where the workflows run from, and the release pull request exception
    expect(prose).toContain('### Where the workflows run from');
    expect(prose).toContain('run from the default branch (`develop`)');
    expect(prose).toContain('A dispatched light run runs the light workflow of the ref the dispatch names');
    expect(prose).toContain('The cancellers run from the commit of their event');
    expect(prose).toContain(
      'are the exception of point 5: their light checks are the push run of their head commit, the tip of `develop` or ' +
        '`staging`, draft or not; they have no `pull_request` run of the light workflow',
    );
    expect(prose).not.toContain('their own `pull_request` runs start the light checks');
    // the canceller limits
    expect(prose).toContain('the close of a conflicted pull request cancels nothing');
    expect(prose).toContain(
      'A newer commit that leaves a release pull request conflicted starts no `pull_request` run, so the older run ends ' +
        'by itself within its time limits; its check runs stay on the old head.',
    );
    expect(prose).toContain(
      'Skip instructions must not be used: the markers `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` and ' +
        '`[actions skip]` in a commit message, and the commit trailer `skip-checks: true` or `skip-checks:true`',
    );
    expect(prose).toContain(
      'A skip instruction in a push skips the cancellers of that push, and the run of the older commit goes on. One in ' +
        'the HEAD commit of a pull request also skips its `pull_request` runs, the close canceller included, so closing ' +
        'such a pull request cancels nothing.',
    );
    expect(prose).toContain(
      'A branch created before this rule carries no cancellers and the old group names until `develop` is merged into ' +
        'it once. Until then a newer commit or the close of its pull request cancels no run started by hand on that ' +
        'branch (the gate dispatches nothing for it).',
    );
    expect(prose).toContain('GitHub compares concurrency group names without letter case');
    expect(prose).toContain('no branch may be a case variant of `develop`, `staging` or `main`');
    expect(prose).toContain('keyed by its number, `release-pr:<number>`, with a `:` separator');
    // the gate's base and the head check of a pull_request run
    expect(prose).toContain('that its base is exactly `develop`');
    expect(prose).toContain('that its head branch is none of `develop`, `staging` and `main` in any letter case');
    // the limits for changes to workflow files
    expect(prose).toContain(
      "A pull request's own changes to workflow files take effect before Review 1: a commit that adds or changes a " +
        'workflow with a `push` or `pull_request` trigger can start a runner on its own push, before any review.',
    );
    expect(prose).toContain(
      'The claim that a dispatch whose head moved fails in its first step holds only while the tip of the branch keeps ' +
        "that first step: a dispatch runs the workflow file of the branch's new tip.",
    );
    expect(prose).toContain("Changes to workflow files therefore need a person's review.");
    expect(prose).toContain('in bash and so with letter case');
    // no decision dates in this section
    expect(section).not.toMatch(
      /\b20\d\d-\d\d-\d\d\b|\b\d{1,2} (?:January|February|March|April|May|June|July|August|September|October|November|December) 20\d\d\b/,
    );
    // the race fails closed and its cost, and a CONTRIBUTOR needs write permission
    expect(prose).toContain(
      'The job never ends skipped there, because a skipped required check counts as passed: the race fails closed. It ' +
        'costs a few seconds of a runner and one guard job',
    );
    expect(prose).toContain('an organization member with a private membership shows as `CONTRIBUTOR`');
    expect(prose).toContain('`GET /repos/{repo}/collaborators/{login}/permission`');
    expect(prose).not.toMatch(/every job is skipped|the dispatch skips it/);
    // CONTRIBUTOR comments are never called trusted; the write check is named, decided on `permission`
    expect(contributing).not.toMatch(/\btrusted (?:A38 comments|author|Review)/);
    expect(prose).toContain('The association alone proves no write access');
    expect(prose).toContain('deciding on the `permission` field of the answer');
    // no later step after the failed head check
    expect(prose).toContain(
      'with a status function only exactly `success()` or a top-level conjunction that starts ' +
        'with `success() &&` (also `success() && (...)`) is allowed. Everything else is refused',
    );
    // a cancelled run never starts the guard
    expect(prose).toContain(
      'A cancelled or skipped run never starts the guard: a dispatched light run that a new commit or the close of the ' +
        'pull request cancelled',
    );
    expect(prose).toContain(
      'only dispatched ones and successful `pull_request` runs whose head is `develop` or `staging` of this repository',
    );
    // case variants of the release branches, and which runs count for the merge
    expect(prose).toContain('A case-variant head costs only the seconds of the failing first steps.');
    expect(prose).toContain(
      'the guard and `release-pr-status.yml` follow only successful `pull_request` runs, so it starts neither.',
    );
    expect(prose).toContain(
      'Check runs belong to the commit, not to the pull request: for an ordinary pull request only a run dispatched by ' +
        'the gate or started by a person for that head counts',
    );
    expect(prose).not.toMatch(/required checks never arrive|cannot be merged/);
    expect(prose).toContain('The race of the head check costs one guard job');
    // an inner `${{` or `}}` is refused
    expect(prose).toContain(
      'A condition that still holds `${{` or `}}` after removing one outer `${{ }}` around the whole value is refused in ' +
        'every case, also inside quotes',
    );
    // the platform App: exactly its one current login, no other bot, no retired login
    expect(prose).toContain('`dfx-agent[bot]` with `user.type` `Bot`, its only current login');
    expect(prose).toContain('any other bot is refused');
    // a bot's association is never accepted
    expect(prose).toContain(
      'The association is never accepted for a bot: GitHub gives an App or bot account the association `CONTRIBUTOR` ' +
        'once one of its commits is on the default branch',
    );
    expect(prose).toContain(
      'once one of its commits is on the default branch (until then it shows `NONE`; a condition must hold for either), ' +
        'so every condition checks `user.type` first',
    );
    // no claim about the association the bots of this repository show (unverified wording refused)
    const oldClaim = /`?(?:dfx-agent|github-actions)\[bot\]`? (?:and [^.]*)?comment with `?CONTRIBUTOR/;
    expect(
      oldClaim.test('(`dfx-agent[bot]` and `github-actions[bot]` comment with `CONTRIBUTOR`), so every condition'),
    ).toBe(true);
    for (const text of [
      contributing,
      ...workflowFiles().map((file) => readFileSync(join(workflowDir, file), 'utf8')),
    ]) {
      expect(oldClaim.test(text.replace(/\s+/g, ' ').replace(/ ?# /g, ' '))).toBe(false);
    }
    expect(contributing).not.toMatch(/App has the association `NONE`/);
    expect(prose).toContain('A comment of the platform App is accepted without that lookup.');
    for (const retired of RETIRED_APP_LOGINS) expect(contributing).not.toContain(retired);
    // the compact JSON of the Review 1 comment
    expect(prose).toContain(
      'written compactly as A38 writes its JSON: `"defects":0`, without a space. A spaced form such as `"defects": 0` ' +
        'does not start the gate',
    );
    // cancellers also on a closed pull request; the gate without a concurrency group
    expect(prose).toContain('and both on every closed pull request (`pull_request` with the type `closed`)');
    expect(prose).toContain('`cancel-heavy-wallet-api-heavy.yml` on every push to any branch');
    expect(prose).toContain('The gate has no concurrency group');
    // the whole document: the A38 signal runs only for the release pull requests
    const all = contributing.replace(/\s+/g, ' ');
    expect(all).toContain('`a38-pr-event.yml` runs without permissions only for the release pull requests');
    expect(all).toContain('An ordinary pull request has no signal run');
    expect(all).not.toMatch(/runs on every pull request event/);
    expect(prose).toContain(
      'It dispatches, always with `-f pr -f head`, only when that workflow declares the input `head` (with `pr`): only ' +
        'such a workflow carries the head check.',
    );
    expect(prose).not.toMatch(/dispatches it without inputs/);
  });

  it('pins the rule sentences of the CI start rule items word for word, and catches a change of each', () => {
    const contributing = readFileSync(join(__dirname, '..', 'CONTRIBUTING.md'), 'utf8');
    const prose = contributing
      .slice(contributing.indexOf('## CI start rule'), contributing.indexOf('## Development and release workflow'))
      .replace(/\s+/g, ' ');
    expect(missingRuleSentences(prose)).toEqual([]);
    for (const sentence of CI_RULE_SENTENCES) {
      // one word of the sentence changed (its first word, then a "not" or "only" dropped where it has one)
      const variants = [
        sentence.replace(/^\S+/, 'Changed'),
        sentence.replace(/\b(?:not|never|only|also|everything|exception)\b/, ''),
      ].filter((variant) => variant !== sentence);
      expect(variants.length).toBeGreaterThan(0);
      for (const variant of variants) {
        expect({ sentence, missing: missingRuleSentences(prose.replace(sentence, variant)) }).toEqual({
          sentence,
          missing: [sentence],
        });
      }
    }
  });

  it('states what ready for review starts on a release pull request, and that matches the triggers', () => {
    const contributing = readFileSync(join(__dirname, '..', 'CONTRIBUTING.md'), 'utf8').replace(/\s+/g, ' ');
    expect(contributing).toContain(
      'Marking a release pull request ready for review starts no light check and no heavy suite; it starts only the ' +
        'signal jobs of `a38-pr-event.yml`, `release-pr-author.yml` and `release-source-branch.yml` (their ' +
        '`ready_for_review` trigger, each job a few seconds, its exact first step "Check the release pull request" and ' +
        'an echo), whose completion starts `release-pr-status.yml` and the guard to read the new state at once.',
    );
    expect(contributing).not.toContain('marks the pull request ready for review, which starts no run');
    // the sentence holds: exactly these workflows have the trigger, and no light or heavy workflow has it
    const withReady = workflowFiles().filter((file) => {
      const config = triggersOf(readWorkflow(file)).pull_request;
      return isMapping(config) && Array.isArray(config.types) && config.types.map(String).includes('ready_for_review');
    });
    expect(withReady).toEqual(Object.keys(RELEASE_SIGNAL_JOBS).sort());
  });

  it('m) refuses a path filter on the light workflow, so every push of a long-lived branch runs the light checks', () => {
    expect(triggerProblems('wallet-api-ci.yml', readWorkflow('wallet-api-ci.yml'))).toEqual([]);
    for (const [key, value] of [
      ['paths', ['src/**']],
      ['paths-ignore', ['docs/**', '**.md']],
    ] as [string, string[]][]) {
      const workflow = readWorkflow('wallet-api-ci.yml');
      ((workflow.on as Mapping).push as Mapping)[key] = value;
      expect({ key, problems: triggerProblems('wallet-api-ci.yml', workflow) }).toEqual({
        key,
        problems: ['m) trigger push of wallet-api-ci.yml differs from its pin'],
      });
    }
    // the generic rule j) still refuses a filter on a release pull_request trigger of a light workflow
    const filtered = lightWorkflow();
    ((filtered.on as Mapping).pull_request as Mapping).paths = ['src/**'];
    expect(startRuleProblems('wallet-api-ci.yml', filtered)).toEqual(['j) pull_request has the filter paths']);
  });

  it('runs the light checks of a release pull request once per head: on the push of its head, never on pull_request', () => {
    // default CI budget (CONTRIBUTING.md): the push run of develop or staging puts Format, Lint, Build and Test on the
    // head commit of the release pull request; a pull_request run of the same tree would double the runner time
    const workflow = readWorkflow('wallet-api-ci.yml');
    expect(Object.keys(triggersOf(workflow)).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(triggersOf(workflow).push).toEqual({ branches: ['develop', 'staging', 'main'] });
    // re-adding the release pull_request trigger fails the pin
    const readded = readWorkflow('wallet-api-ci.yml');
    (readded.on as Mapping).pull_request = {
      branches: ['staging', 'main'],
      types: ['opened', 'synchronize', 'reopened'],
    };
    expect(triggerProblems('wallet-api-ci.yml', readded)).toEqual([
      'm) pull_request is no pinned trigger of wallet-api-ci.yml',
    ]);
    // the release gate of main reads the push or dispatch run of the head, never a pull_request run
    const gate = readFileSync(join(__dirname, '..', 'scripts', 'release-gate-main.sh'), 'utf8');
    expect(gate).toContain('workflow_items "${LIGHT_WORKFLOW}" "$2" "push workflow_dispatch"');
  });

  it('claims no serialized run is never cancelled: a newer run replaces a waiting one', () => {
    // a concurrency group holds one run in progress and one waiting run; cancel-in-progress false protects only the run
    // in progress, so no text may say that a deploy, serialized or guard run is never cancelled
    const claim =
      /no run is ever cancelled|none is cancelled|are never cancelled|queues? (?:behind|and never cancels)/i;
    const texts: [string, string][] = [
      ['CONTRIBUTING.md', readFileSync(join(__dirname, '..', 'CONTRIBUTING.md'), 'utf8')],
      ['.github/a38.json', readFileSync(join(__dirname, '..', '.github', 'a38.json'), 'utf8')],
      ...workflowFiles().map((file) => [file, readFileSync(join(workflowDir, file), 'utf8')] as [string, string]),
    ];
    for (const [file, text] of texts) {
      const flat = text.replace(/\s*\n\s*#?\s*/g, ' ');
      expect({ file, claim: claim.exec(flat)?.[0] ?? null }).toEqual({ file, claim: null });
    }
    for (const old of [
      'Deploy workflows (`wallet-api-dev.yml`) are never cancelled: each pushed head is built',
      'A deploy workflow of the CI start rule (CONTRIBUTING.md): no run is ever cancelled;',
      'Promote queues behind the promote of the same tag',
    ]) {
      expect({ old, caught: claim.test(old) }).toEqual({ old, caught: true });
    }
  });

  it('k) keys a merged close by the pull request, never by github.ref (the base branch then)', () => {
    // for a pull request closed by merge github.ref is the base branch; the keys must not read it on pull_request
    for (const [file, { group }] of Object.entries(CANCELLERS)) {
      for (const [head, base, headRepo] of [
        ['feature', 'develop', REPO],
        ['develop', 'staging', REPO],
        ['staging', 'main', REPO],
        ['feature', 'develop', 'someone/wallet-api'],
      ] as [string, string, string][]) {
        const merged = closedContext({ number: 21, head, base, headRepo });
        const github = merged.github as Mapping;
        github.ref = `refs/heads/${base}`;
        github.ref_name = base;
        const key = interpolate(group, merged);
        expect({ file, head, base, key }).toEqual({
          file,
          head,
          base,
          key: interpolate(group, closedContext({ number: 21, head, base, headRepo })),
        });
        for (const branch of LONG_LIVED_BRANCHES) {
          expect({ file, head, base, branch, push: key === interpolate(group, pushContext(branch)) }).toEqual({
            file,
            head,
            base,
            branch,
            push: false,
          });
        }
      }
    }
  });

  it('requires only light checks', () => {
    const root = join(__dirname, '..');
    const ci = readWorkflow('wallet-api-ci.yml');
    const lightNames = jobsOf(ci).map(([, job]) => String(job.name));
    expect(lightNames).toEqual(REQUIRED_CHECK_NAMES);
    const guard = JSON.parse(readFileSync(join(root, '.github', 'pr-guard.json'), 'utf8'));
    const required = guard.lifecycle.required_checks as Record<string, string[]>;
    expect(required).toEqual({ '.github/workflows/wallet-api-ci.yml': REQUIRED_CHECK_NAMES });
    expect(guard.lifecycle.required_workflows).toEqual(['.github/workflows/wallet-api-ci.yml']);
    // every workflow is required or ignored by the guard's lifecycle
    expect([...guard.lifecycle.required_workflows, ...guard.lifecycle.ignored_workflows].sort()).toEqual(
      workflowFiles().map((file) => `.github/workflows/${file}`),
    );
    const a38 = JSON.parse(readFileSync(join(root, '.github', 'a38.json'), 'utf8'));
    for (const job of a38.jobs as Mapping[]) {
      expect({ workflow: job.workflow, light: LIGHT['wallet-api-ci.yml'].includes(String(job.job)) }).toEqual({
        workflow: '.github/workflows/wallet-api-ci.yml',
        light: true,
      });
    }
    // the reasons state the CI start rule as it is: the cancellers also run on a closed pull request, and no reason
    // names a start by label or on every pull request
    for (const entry of a38.exclusions as Mapping[]) {
      const reason = String(entry.reason);
      expect({
        job: `${String(entry.workflow)}#${String(entry.job)}`,
        old: /label|every pull request/i.test(reason),
      }).toEqual({
        job: `${String(entry.workflow)}#${String(entry.job)}`,
        old: false,
      });
      // the A38 policy parser refuses the whole manifest for a reason above 500 characters
      expect({ job: `${String(entry.workflow)}#${String(entry.job)}`, withinLimit: reason.length <= 500 }).toEqual({
        job: `${String(entry.workflow)}#${String(entry.job)}`,
        withinLimit: true,
      });
      if (String(entry.workflow).includes('/cancel-')) {
        // a closed pull request joins the group of its branch only when the gate could have dispatched for it; any
        // other one is keyed by its number
        expect(reason).toContain(
          'on a closed pull request the gate could have dispatched for (head in this repository, base develop, head ' +
            'no long-lived branch)',
        );
        expect(reason).toContain('any other closed pull request is keyed release-pr:<number>');
      }
      if (String(entry.workflow).endsWith('/cancel-heavy-wallet-api-heavy.yml')) {
        expect(reason).toContain(
          'any other closed pull request is keyed release-pr:<number>, which matches no heavy group, so its close ' +
            'cancels no heavy run',
        );
      }
    }
    // every job of every workflow is classified exactly once by the A38 manifest (docs/a38-guard.md)
    const classified = [...(a38.jobs as Mapping[]), ...(a38.exclusions as Mapping[])]
      .map((entry) => `${String(entry.workflow)}#${String(entry.job)}`)
      .sort();
    const all = workflowFiles()
      .flatMap((file) => jobsOf(readWorkflow(file)).map(([id]) => `.github/workflows/${file}#${id}`))
      .sort();
    expect(classified).toEqual(all);
  });

  it('accepts a light workflow with the job condition and the concurrency', () => {
    expect(startRuleProblems('wallet-api-ci.yml', lightWorkflow())).toEqual([]);
    const wrapped = lightWorkflow();
    (wrapped.jobs as Record<string, Mapping>).lint.if = `\${{\n  ${LIGHT_JOB_IF.replace(/ \|\| \(/g, '\n  || (')} }}`;
    expect(startRuleProblems('wallet-api-ci.yml', wrapped)).toEqual([]);
  });

  it('a) refuses an automatic trigger of a job outside the allowlists', () => {
    const workflow = lightWorkflow();
    (workflow.jobs as Record<string, Mapping>).e2e = { if: LIGHT_JOB_IF, 'runs-on': 'ubuntu-latest', steps: [] };
    expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual([
      'a) job e2e starts on pull_request, push; a heavy job starts only on workflow_dispatch',
      'j) job e2e can take a runner on pull_request before Review 1',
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

  it('c) refuses pull_request types beyond the release types and dispatch inputs other than pr and head', () => {
    for (const extra of ['labeled', 'ready_for_review', 'unlabeled']) {
      const workflow = lightWorkflow();
      (triggersOf(workflow).pull_request as Mapping).types = [...LIGHT_PR_TYPES, extra];
      expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual([
        `c) pull_request type ${extra} is not allowed`,
      ]);
    }
    const noReopen = lightWorkflow();
    (triggersOf(noReopen).pull_request as Mapping).types = ['opened', 'synchronize'];
    expect(startRuleProblems('wallet-api-ci.yml', noReopen)).toEqual(['c) pull_request lacks the type reopened']);
    const implicit = lightWorkflow();
    (implicit.on as Mapping).pull_request = { branches: [...RELEASE_BASES] };
    expect(startRuleProblems('wallet-api-ci.yml', implicit)).toEqual([
      `c) pull_request lists no types; list ${LIGHT_PR_TYPES.join(', ')}`,
    ]);
    const bare = lightWorkflow();
    (bare.on as Mapping).workflow_dispatch = null;
    expect(startRuleProblems('wallet-api-ci.yml', bare)).toEqual([
      'c) workflow_dispatch lacks exactly the inputs pr, head',
    ]);
    const optional = lightWorkflow();
    ((triggersOf(optional).workflow_dispatch as Mapping).inputs as Mapping).head = { required: false, type: 'string' };
    expect(startRuleProblems('wallet-api-ci.yml', optional)).toEqual(['c) input head is not a required string']);
  });

  it('d) refuses a light or heavy workflow whose newer commit does not cancel the older run', () => {
    const perSha = lightWorkflow();
    perSha.concurrency = { group: 'ci-${{ github.sha }}', 'cancel-in-progress': "${{ github.event_name == 'push' }}" };
    expect(startRuleProblems('wallet-api-ci.yml', perSha)).toEqual([
      'd) concurrency lacks cancel-in-progress: true',
      `d) concurrency group is not exactly ${LIGHT_GROUP}`,
    ]);
    // the group of the earlier rule, per pull request: the event of a dispatched run has no `pull_request`, so that
    // group would hold no number and split a branch's dispatch runs from its cancellers
    const perPr = lightWorkflow();
    (perPr.concurrency as Mapping).group = PR_GROUP;
    expect(startRuleProblems('wallet-api-ci.yml', perPr)).toEqual([
      `d) concurrency group is not exactly ${LIGHT_GROUP}`,
    ]);
    const heavy = readWorkflow(HEAVY_FILE);
    heavy.concurrency = { group: REF_GROUP, 'cancel-in-progress': true };
    expect(startRuleProblems(HEAVY_FILE, heavy)).toEqual([`d) concurrency group is not exactly ${HEAVY_GROUP}`]);
    // a control signal or a push-only workflow needs its exact group as well
    const signal = readWorkflow('a38-pr-event.yml');
    signal.concurrency = { group: `${PR_GROUP}-\${{ github.run_id }}`, 'cancel-in-progress': true };
    expect(startRuleProblems('a38-pr-event.yml', signal)).toEqual([`d) concurrency group is not exactly ${PR_GROUP}`]);
    const perCommit = {
      on: { push: { branches: ['main'] } },
      concurrency: { group: `${REF_GROUP}-\${{ github.sha }}`, 'cancel-in-progress': true },
      jobs: { ensure: { 'runs-on': 'ubuntu-latest', steps: [] } },
    };
    expect(startRuleProblems('ensure-branches.yml', perCommit)).toEqual([
      `d) concurrency group is not exactly ${REF_GROUP}`,
    ]);
    const none = lightWorkflow();
    delete none.concurrency;
    expect(startRuleProblems('wallet-api-ci.yml', none)).toHaveLength(2);
    expect(
      startRuleProblems('auto-release-pr.yaml', {
        on: { push: null },
        concurrency: { group: 'auto-release-pr', 'cancel-in-progress': false },
        jobs: { 'create-release-pr': {} },
      }),
    ).toEqual([]);
  });

  it('f) refuses triggers of a light workflow beyond pull_request, push to long-lived branches and dispatch', () => {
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
    const noDispatch = lightWorkflow();
    delete (noDispatch.on as Mapping).workflow_dispatch;
    expect(startRuleProblems('wallet-api-ci.yml', noDispatch)).toEqual([
      'c) workflow_dispatch lacks exactly the inputs pr, head',
      'f) light workflow lacks workflow_dispatch',
    ]);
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

  it('h) lets only the gate start workflows, only the light ones, only with the pinned line', () => {
    const heavier = readWorkflow(GATE_FILE);
    const step = stepsOf((heavier.jobs as Record<string, Mapping>).gate)[0];
    (step.env as Mapping).LIGHT_WORKFLOWS = 'wallet-api-ci.yml wallet-api-heavy.yml';
    expect(startRuleProblems(GATE_FILE, heavier)).toEqual(['h) job gate starts a workflow']);
    const noHead = readWorkflow(GATE_FILE);
    const noHeadStep = stepsOf((noHead.jobs as Record<string, Mapping>).gate)[0];
    noHeadStep.run = String(noHeadStep.run).replace(' -f head="${head_sha}"', '');
    expect(startRuleProblems(GATE_FILE, noHead)).toEqual(['h) job gate starts a workflow']);
    const twice = readWorkflow(GATE_FILE);
    const twiceStep = stepsOf((twice.jobs as Record<string, Mapping>).gate)[0];
    twiceStep.run = `${String(twiceStep.run)}\ngh workflow run wallet-api-heavy.yml --ref main\n`;
    expect(startRuleProblems(GATE_FILE, twice)).toEqual(['h) job gate starts a workflow']);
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
    const gate = readWorkflow(GATE_FILE);
    (gate.jobs as Record<string, Mapping>).gate.steps = [{ uses: 'actions/checkout@0' }, { run: 'npm ci' }];
    expect(startRuleProblems(GATE_FILE, gate)).toEqual(['i) control job gate runs npm']);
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
      'j) workflow_run is no allowed trigger here; it would start a run before Review 1',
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

  it('j) refuses any workflow that can take a runner on a pull request event without the gate', () => {
    // a new workflow on pull_request (codeql, a review bot, a notice) without a condition
    const bot = {
      on: { pull_request: { types: ['opened'] } },
      concurrency: { group: PR_GROUP, 'cancel-in-progress': true },
      jobs: { notice: { 'runs-on': 'ubuntu-latest' } },
    };
    expect(startRuleProblems('notice.yml', bot)).toEqual([
      'a) job notice starts on pull_request; a heavy job starts only on workflow_dispatch',
      'j) pull_request is no allowed trigger here; it would start a run before Review 1',
      'j) pull_request does not name exactly the branches staging, main',
      'j) job notice can take a runner on pull_request before Review 1',
    ]);
    for (const event of ['pull_request_target', 'pull_request_review', 'pull_request_review_comment']) {
      const workflow = readWorkflow('a38-pr-event.yml');
      (workflow.on as Mapping)[event] = { types: ['submitted'] };
      expect(startRuleProblems('a38-pr-event.yml', workflow)).toContain(
        `j) ${event} is no allowed trigger here; it would start a run before Review 1`,
      );
    }
    // a skipped job takes no runner
    const quiet = readWorkflow('a38-pr-event.yml');
    (quiet.jobs as Record<string, Mapping>).event.if = false;
    expect(startRuleProblems('a38-pr-event.yml', quiet)).toEqual([]);
    const loud = readWorkflow('a38-pr-event.yml');
    delete (loud.jobs as Record<string, Mapping>).event.if;
    expect(startRuleProblems('a38-pr-event.yml', loud)).toEqual([
      'j) job event can take a runner on pull_request before Review 1',
    ]);
    // the guard on every comment, as the template had it
    const guard = readWorkflow('a38-guard.yml');
    const template = "${{ !(github.event_name == 'issue_comment' && github.event.comment.user.type == 'Bot') }}";
    (guard.jobs as Record<string, Mapping>).guard.if = template;
    expect(startRuleProblems('a38-guard.yml', guard)).toEqual([
      'j) job guard can take a runner on issue_comment, workflow_run before Review 1',
    ]);
  });

  it('k) refuses a canceller that misses the group of its workflow or takes a runner', () => {
    const file = 'cancel-light-wallet-api-ci.yml';
    const ref = readWorkflow(file);
    (ref.concurrency as Mapping).group = 'light-wallet-api-ci-${{ github.ref }}';
    expect(startRuleProblems(file, ref)).toEqual([
      `k) canceller concurrency is not exactly ${LIGHT_CANCEL_GROUP} with cancel-in-progress: true`,
    ]);
    const running = readWorkflow(file);
    delete (running.jobs as Record<string, Mapping>).cancel.if;
    // on a closed pull request a running job would take a runner as well
    expect(startRuleProblems(file, running)).toEqual([
      'j) job cancel can take a runner on pull_request before Review 1',
      'k) canceller job cancel is not skipped',
    ]);
    const everyBranch = readWorkflow(file);
    (everyBranch.on as Mapping).push = { 'branches-ignore': ['develop', 'main'] };
    expect(startRuleProblems(file, everyBranch)).toEqual([
      'k) canceller push is not exactly {"branches-ignore":["develop","staging","main"]}',
    ]);
    // the heavy canceller on every branch, the long-lived ones included
    for (const push of [{ 'branches-ignore': LONG_LIVED_BRANCHES }, { branches: ['feature/**'] }, null]) {
      const heavyPush = readWorkflow('cancel-heavy-wallet-api-heavy.yml');
      (heavyPush.on as Mapping).push = push;
      expect(startRuleProblems('cancel-heavy-wallet-api-heavy.yml', heavyPush)).toEqual([
        'k) canceller push is not exactly {"branches":["**"]}',
      ]);
    }
    const writer = readWorkflow(file);
    writer.permissions = { actions: 'write' };
    expect(startRuleProblems(file, writer)).toEqual(['k) canceller has permissions']);
    const heavy = readWorkflow('cancel-heavy-wallet-api-heavy.yml');
    (heavy.concurrency as Mapping)['cancel-in-progress'] = false;
    expect(startRuleProblems('cancel-heavy-wallet-api-heavy.yml', heavy)).toEqual([
      `k) canceller concurrency is not exactly ${HEAVY_CANCEL_GROUP} with cancel-in-progress: true`,
    ]);
  });

  it('k) pins every canceller group to the group of its workflow for every branch', () => {
    for (const [file, { target, group, targetGroup }] of Object.entries(CANCELLERS)) {
      expect(readWorkflow(file).concurrency).toEqual({ group, 'cancel-in-progress': true });
      expect((readWorkflow(target).concurrency as Mapping).group).toBe(targetGroup);
      for (const branch of ['feature', '01a25f9c-ci-after-review-1', 'fix/a.b', 'release-pr-7']) {
        const pushed = interpolate(group, pushContext(branch));
        const dispatched = interpolate(targetGroup, dispatchContext(branch, { pr: '7', head: 'a'.repeat(40) }));
        expect({ file, branch, pushed }).toEqual({ file, branch, pushed: dispatched });
      }
    }
    // the key for a pull_request event, kept as a guard (no trigger of the light workflow starts such a run): a group of
    // its own, keyed by the number with a colon, which no branch name can hold (git check-ref-format), so no branch's
    // dispatch, push or canceller run ever shares it
    const release = interpolate(LIGHT_GROUP, pullRequestContext({ number: 5 }));
    expect(release).toBe('light-wallet-api-ci-release-pr:5');
    const key = release.slice('light-wallet-api-ci-'.length);
    expect(key).toContain(':');
    for (const branch of ['release-pr-5', 'release-pr/5', 'release-pr5', 'develop']) {
      expect(interpolate(LIGHT_CANCEL_GROUP, pushContext(branch))).not.toBe(release);
      expect(interpolate(LIGHT_GROUP, dispatchContext(branch, { pr: '5', head: 'a'.repeat(40) }))).not.toBe(release);
    }
    expect(interpolate(LIGHT_GROUP, pushContext('develop'))).toBe('light-wallet-api-ci-develop');
    // a push to a long-lived branch cancels a heavy run started by hand there
    for (const branch of LONG_LIVED_BRANCHES) {
      expect(interpolate(HEAVY_CANCEL_GROUP, pushContext(branch))).toBe(
        interpolate(HEAVY_GROUP, dispatchContext(branch, {})),
      );
    }
  });

  it('k) cancels the light and heavy runs of a pull request when it closes, and nothing else', () => {
    const dispatched = (group: string, branch: string) =>
      interpolate(group, dispatchContext(branch, { pr: '9', head: 'a'.repeat(40) }));
    for (const [file, { group, targetGroup }] of Object.entries(CANCELLERS)) {
      // a same-repo branch: the group of its dispatched light or heavy run
      for (const branch of ['feature', 'fix/a.b']) {
        expect({ file, branch, closed: interpolate(group, closedContext({ number: 9, head: branch })) }).toEqual({
          file,
          branch,
          closed: dispatched(targetGroup, branch),
        });
      }
      // a release pull request (head develop, staging or main): never the group of a long-lived branch's push run
      for (const head of ['develop', 'staging', 'main']) {
        const closed = interpolate(group, closedContext({ number: 9, head }));
        expect(closed.endsWith('release-pr:9')).toBe(true);
        expect(closed).not.toBe(interpolate(targetGroup, pushContext(head)));
      }
      // a fork's pull request, and one into another base than develop: keyed by its number, never the group of a
      // branch here, also for a branch name that exists here
      for (const [headRepo, base] of [
        ['someone/wallet-api', 'develop'],
        [null, 'develop'],
        [REPO, 'feature/base'],
        [REPO, 'release'],
        [REPO, 'Develop2'],
      ] as [string | null, string][]) {
        const closed = interpolate(group, closedContext({ number: 9, head: 'feature', headRepo, base }));
        expect({ headRepo, base, closed: closed.endsWith('release-pr:9') }).toEqual({ headRepo, base, closed: true });
        expect(closed).not.toBe(dispatched(targetGroup, 'feature'));
      }
    }
    // each part of the key is needed: a mutation of it lets one of the closes above reach a branch's dispatch group
    const keyMutations: [string, string, string, Parameters<typeof closedContext>[0]][] = [
      [
        'no head repository check',
        'github.event.pull_request.head.repo.full_name == github.repository && ',
        '',
        { number: 9, head: 'feature', headRepo: 'someone/wallet-api' },
      ],
      ['no base check', "github.base_ref == 'develop' && ", '', { number: 9, head: 'feature', base: 'feature/base' }],
      [
        'no long-lived head check',
        '!contains(fromJSON(\'["develop","staging","main"]\'), github.head_ref) && ',
        '',
        { number: 9, head: 'develop', base: 'develop' },
      ],
    ];
    for (const [why, original, replacement, pr] of keyMutations) {
      expect(LIGHT_CANCEL_GROUP).toContain(original);
      const mutated = interpolate(LIGHT_CANCEL_GROUP.replace(original, replacement), closedContext(pr));
      const real = interpolate(LIGHT_CANCEL_GROUP, closedContext(pr));
      expect({ why, real: real.endsWith(`release-pr:${pr.number}`) }).toEqual({ why, real: true });
      expect({ why, mutated: mutated.endsWith(`release-pr:${pr.number}`) }).toEqual({ why, mutated: false });
    }
    // the close of a release pull request keys the light workflow's pull_request group, which no trigger starts any
    // more: it cancels nothing there, and never the push run of its head branch
    expect(interpolate(LIGHT_CANCEL_GROUP, closedContext({ number: 5, head: 'develop', base: 'staging' }))).toBe(
      interpolate(LIGHT_GROUP, pullRequestContext({ number: 5 })),
    );
    // any pull request into staging or main (a release, a stray branch, a fork) is keyed by its number group, which
    // holds no light run (no pull_request trigger), and never the dispatch runs of its head branch or the push runs of
    // a long-lived branch
    for (const base of ['staging', 'main']) {
      for (const [head, headRepo] of [
        ['develop', REPO],
        ['staging', REPO],
        ['feature', REPO],
        ['feature', 'someone/wallet-api'],
        ['main', null],
      ] as [string, string | null][]) {
        const closed = interpolate(LIGHT_CANCEL_GROUP, closedContext({ number: 11, head, base, headRepo }));
        const own = interpolate(LIGHT_GROUP, pullRequestContext({ number: 11, head, base, headRepo }));
        expect({ base, head, headRepo, closed }).toEqual({ base, head, headRepo, closed: own });
        expect(closed).not.toBe(dispatched(LIGHT_GROUP, head));
        for (const branch of LONG_LIVED_BRANCHES)
          expect(closed).not.toBe(interpolate(LIGHT_GROUP, pushContext(branch)));
        const heavy = interpolate(HEAVY_CANCEL_GROUP, closedContext({ number: 11, head, base, headRepo }));
        expect(heavy).toBe('heavy-wallet-api-heavy-release-pr:11');
      }
    }
    // a pull request into develop whose head is a long-lived branch: its number, never that branch's push runs
    for (const head of LONG_LIVED_BRANCHES) {
      const closed = interpolate(LIGHT_CANCEL_GROUP, closedContext({ number: 12, head, base: 'develop' }));
      expect(closed).toBe('light-wallet-api-ci-release-pr:12');
    }
    for (const [file] of Object.entries(CANCELLERS)) {
      expect(triggersOf(readWorkflow(file)).pull_request).toEqual({ types: ['closed'] });
      const wider = readWorkflow(file);
      (wider.on as Mapping).pull_request = { types: ['closed', 'opened'] };
      expect(startRuleProblems(file, wider)).toEqual(['j) a canceller follows pull_request only with the type closed']);
      const gone = readWorkflow(file);
      delete (gone.on as Mapping).pull_request;
      expect(startRuleProblems(file, gone)).toEqual([
        'k) canceller starts on something else than push and a closed pull request',
      ]);
    }
  });

  it('l) refuses a required check name outside the light workflow', () => {
    const canceller = readWorkflow('cancel-light-wallet-api-ci.yml');
    (canceller.jobs as Record<string, Mapping>).cancel.name = 'Test';
    expect(startRuleProblems('cancel-light-wallet-api-ci.yml', canceller)).toEqual([
      'l) job cancel carries the required check name Test',
    ]);
    const gate = readWorkflow(GATE_FILE);
    (gate.jobs as Record<string, Mapping>).gate.name = 'lint';
    expect(startRuleProblems(GATE_FILE, gate)).toEqual(['l) job gate carries the required check name lint']);
    const unnamed = {
      on: { push: { branches: ['main'] } },
      concurrency: { group: REF_GROUP, 'cancel-in-progress': true },
      jobs: { build: {} },
    };
    expect(startRuleProblems('ensure-branches.yml', unnamed)).toEqual([
      'a) job build starts on push; a heavy job starts only on workflow_dispatch',
      'l) job build carries the required check name build',
    ]);
  });
});

describe('CI start rule: what the conditions do', () => {
  const sha = 'a'.repeat(40);

  it('runs the light jobs on a push to a long-lived branch, never on another push', () => {
    for (const branch of LONG_LIVED_BRANCHES) expect(evaluate(LIGHT_JOB_IF, pushContext(branch))).toBe(true);
    for (const branch of ['feature', 'developer', 'main2'])
      expect(evaluate(LIGHT_JOB_IF, pushContext(branch))).toBe(false);
  });

  it('runs the light jobs of every dispatch and fails them in the first step when the head moved', () => {
    // fail closed: the job runs (never skipped, a skipped required check counts as passed) and its first step fails
    // the step's env as GitHub fills it for an event, then its script run by bash as on the runner
    const stepFails = (context: Record<string, unknown>) => {
      const env = Object.fromEntries(
        Object.entries(HEAD_CHECK_STEP.env).map(([key, value]) => [key, interpolate(value, context)]),
      );
      return (
        spawnSync('bash', ['-e', '-c', HEAD_CHECK_STEP.run], { env: { PATH: process.env.PATH ?? '', ...env } })
          .status !== 0
      );
    };
    const fails = (inputs: Record<string, unknown>) => stepFails(dispatchContext('feature', inputs, sha));
    for (const inputs of [{ pr: '7', head: sha }, { pr: '7', head: 'b'.repeat(40) }, { pr: '7', head: '' }, {}]) {
      expect({ inputs, runs: evaluate(LIGHT_JOB_IF, dispatchContext('feature', inputs, sha)) }).toEqual({
        inputs,
        runs: true,
      });
    }
    expect(fails({ pr: '7', head: sha })).toBe(false);
    expect(fails({ pr: '7', head: 'b'.repeat(40) })).toBe(true);
    expect(fails({ pr: '7', head: '' })).toBe(true);
    expect(fails({})).toBe(true);
    // a push or a release pull request never fails there
    expect(stepFails(pushContext('develop'))).toBe(false);
    expect(stepFails(pullRequestContext({}))).toBe(false);
  });

  it('lets the job condition of the light jobs (kept as a guard, no pull_request trigger) and the signals pass only release pull requests', () => {
    const release = [
      { head: 'develop', base: 'staging' },
      { head: 'staging', base: 'main' },
    ];
    for (const pr of release) {
      for (const draft of [true, false]) {
        expect(evaluate(LIGHT_JOB_IF, pullRequestContext({ ...pr, draft }))).toBe(true);
        expect(evaluate(RELEASE_PR_IF, pullRequestContext({ ...pr, draft }))).toBe(true);
      }
    }
    const ordinary = [
      { head: 'feature', base: 'develop' },
      { head: 'develop', base: 'main' },
      { head: 'feature', base: 'staging' },
      { head: 'develop', base: 'staging', headRepo: 'someone/wallet-api' },
      { head: 'develop', base: 'staging', headRepo: null },
      { head: 'develop', base: 'staging', author: 'TaprootFreakAI' },
    ];
    for (const pr of ordinary) {
      expect({ pr, light: evaluate(LIGHT_JOB_IF, pullRequestContext(pr)) }).toEqual({ pr, light: false });
      expect({ pr, signal: evaluate(RELEASE_PR_IF, pullRequestContext(pr)) }).toEqual({ pr, signal: false });
    }
  });

  it('starts the gate job only for a Review 1 comment of a trusted author on a pull request, or by hand', () => {
    const body = reviewOneBody(sha);
    // CONTRIBUTOR too: an organization member with a private membership; the job then checks the write permission
    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']) {
      expect(evaluate(GATE_JOB_IF, commentContext({ body, association }))).toBe(true);
    }
    // the platform's GitHub App, user.type Bot, whatever association GitHub shows for it (NONE, or CONTRIBUTOR once one
    // of its commits is on the default branch)
    for (const login of PLATFORM_APPS) {
      for (const association of ['NONE', 'CONTRIBUTOR', 'MEMBER']) {
        expect(evaluate(GATE_JOB_IF, commentContext({ body, association, userType: 'Bot', login }))).toBe(true);
      }
    }
    // every first-run title the A38 guard counts: the platform's review session and a local review run's reviewer
    for (const title of [
      'Erster Review mit Review session 1',
      'First review with Grok 4.7',
      'Erster Review mit Grok 4.7',
      'First review with some-local-model',
    ]) {
      expect({ title, runs: evaluate(GATE_JOB_IF, commentContext({ body: reviewOneBody(sha, 0, title) })) }).toEqual({
        title,
        runs: true,
      });
    }
    expect(GATE_JOB_IF).toBe(
      "github.event_name == 'workflow_dispatch' || (github.event_name == 'issue_comment' && " +
        "github.event.issue.pull_request && contains(github.event.comment.body, '<!-- A38-REVIEW:v1 -->') && " +
        "(contains(github.event.comment.body, 'First review with ') || " +
        "contains(github.event.comment.body, 'Erster Review mit ')) && " +
        'contains(github.event.comment.body, \'"defects":0\') && ' +
        "((github.event.comment.user.type != 'Bot' && (github.event.comment.author_association == 'OWNER' || " +
        "github.event.comment.author_association == 'MEMBER' || " +
        "github.event.comment.author_association == 'COLLABORATOR' || " +
        "github.event.comment.author_association == 'CONTRIBUTOR')) || " +
        "(github.event.comment.user.type == 'Bot' && github.event.comment.user.login == 'dfx-agent[bot]')))",
    );
    expect(evaluate(GATE_JOB_IF, dispatchContext('develop', { pr: '7' }))).toBe(true);
    const refused: [string, Parameters<typeof commentContext>[0]][] = [
      ['first-time contributor', { body, association: 'FIRST_TIME_CONTRIBUTOR' }],
      ['first-timer', { body, association: 'FIRST_TIMER' }],
      ['mannequin', { body, association: 'MANNEQUIN' }],
      // bots: only the platform App counts; the retired login no App holds any more is refused
      ['the retired App login', { body, association: 'NONE', userType: 'Bot', login: 'dfx-agent-ci[bot]' }],
      ['another bot', { body, association: 'NONE', userType: 'Bot', login: 'renovate[bot]' }],
      ['the Actions bot', { body, association: 'NONE', userType: 'Bot', login: 'github-actions[bot]' }],
      ['a platform App login as a User', { body, association: 'NONE', userType: 'User', login: 'dfx-agent[bot]' }],
      ['a look-alike App', { body, association: 'NONE', userType: 'Bot', login: 'dfx-agent-ci-evil[bot]' }],
      ['no association', { body, association: 'NONE' }],
      ['an issue, not a pull request', { body, onPullRequest: false }],
      ['no marker', { body: body.replace('<!-- A38-REVIEW:v1 -->', '') }],
      ['second review', { body: reviewOneBody(sha, 0, 'Second review with Review session 1') }],
      ['second review, German', { body: reviewOneBody(sha, 0, 'Zweiter Review mit Grok 4.7') }],
      ['a review with defects', { body: reviewOneBody(sha, 2) }],
      ['defects as a string', { body: body.replace('"defects":0', '"defects":"0"') }],
      ['no defects field', { body: body.replace('"defects":0,', '') }],
      // the gate needs the compact JSON A38 writes; a spaced form does not start it
      ['spaced JSON', { body: body.replace('"defects":0', '"defects": 0') }],
      ['plain comment', { body: 'please run CI' }],
      ['the label ci named', { body: 'label ci set' }],
      // a bot with the association GitHub gives it once one of its commits is on the default branch
      ...BOT_ASSOCIATION_CASES.map(
        ([login, association]) =>
          [`${login} as ${association}`, { body, association, userType: 'Bot', login }] as [
            string,
            Parameters<typeof commentContext>[0],
          ],
      ),
    ];
    for (const [why, comment] of refused) {
      // GitHub skips a job whose condition is falsy (false or null)
      expect({ why, runs: Boolean(evaluate(GATE_JOB_IF, commentContext(comment))) }).toEqual({ why, runs: false });
    }
    expect(evaluate(GATE_JOB_IF, pushContext('feature'))).toBe(false);
  });

  it('admits no bot by its association in the gate and guard conditions, and catches a dropped type check', () => {
    const body = reviewOneBody(sha);
    const report = 'EN:\nA38 report\n<!-- DFX-LOCAL-CI:v1 -->\n{}';
    const typeCheck = "github.event.comment.user.type != 'Bot' && ";
    for (const [name, condition] of [
      ['gate', GATE_JOB_IF],
      ['guard', GUARD_JOB_IF],
    ]) {
      expect(condition).toContain(typeCheck);
      const mutated = condition.split(typeCheck).join('');
      for (const [login, association] of BOT_ASSOCIATION_CASES) {
        for (const text of name === 'guard' ? [body, report] : [body]) {
          const context = commentContext({ body: text, association, userType: 'Bot', login });
          const real = Boolean(evaluate(condition, context));
          const weak = Boolean(evaluate(mutated, context));
          expect({ name, login, association, real, weak }).toEqual({
            name,
            login,
            association,
            real: false,
            weak: true,
          });
        }
      }
    }
    // the guard's concurrency group sets such a run aside as well
    const guardGroup = String((readWorkflow('a38-guard.yml').concurrency as Mapping).group);
    for (const [login, association] of BOT_ASSOCIATION_CASES) {
      expect(interpolate(guardGroup, commentContext({ body, association, userType: 'Bot', login }))).toBe(
        'a38-pr-guard-idle-99',
      );
    }
  });

  it('runs the guard only for its marker comments, dispatched light runs, release runs and its sweep', () => {
    const runs = (context: Record<string, unknown>) => evaluate(GUARD_JOB_IF, context);
    const guardGroup = String((readWorkflow('a38-guard.yml').concurrency as Mapping).group);
    const group = (context: Record<string, unknown>) => interpolate(guardGroup, context);
    const report = 'EN:\nA38 report\n<!-- DFX-LOCAL-CI:v1 -->\n{}';
    expect(runs(commentContext({ body: reviewOneBody(sha) }))).toBe(true);
    expect(runs(commentContext({ body: report, association: 'OWNER' }))).toBe(true);
    expect(runs(commentContext({ body: report, association: 'CONTRIBUTOR' }))).toBe(true);
    for (const login of PLATFORM_APPS) {
      expect(runs(commentContext({ body: reviewOneBody(sha), association: 'NONE', userType: 'Bot', login }))).toBe(
        true,
      );
    }
    for (const [userType, login] of [
      ['Bot', 'renovate[bot]'],
      ['User', 'dfx-agent[bot]'],
    ]) {
      const comment = { body: reviewOneBody(sha), association: 'NONE', userType, login };
      expect({ comment, runs: runs(commentContext(comment)) }).toEqual({ comment, runs: false });
    }
    // a bot with CONTRIBUTOR or MEMBER (GitHub gives it once one of its commits is on the default branch)
    for (const [login, association] of BOT_ASSOCIATION_CASES) {
      for (const text of [reviewOneBody(sha), report]) {
        const comment = { body: text, association, userType: 'Bot', login };
        expect({ login, association, runs: runs(commentContext(comment)) }).toEqual({
          login,
          association,
          runs: false,
        });
      }
    }
    expect(runs(commentContext({ body: reviewOneBody(sha, 1, 'Second review with Review session 1') }))).toBe(true);
    for (const comment of [
      { body: 'thanks' },
      { body: report, association: 'NONE' },
      { body: report, association: 'FIRST_TIME_CONTRIBUTOR' },
      { body: reviewOneBody(sha), onPullRequest: false },
      { body: '<!-- PR-GUARD:A38:v1 --> <!-- A38-REVIEW:v1 -->', userType: 'Bot' },
    ]) {
      expect({ comment, runs: runs(commentContext(comment)) }).toEqual({ comment, runs: false });
      expect(group(commentContext(comment))).toBe('a38-pr-guard-idle-99');
    }
    // the group of a completed run: GitHub names the open same-repo pull requests of its head branch in
    // workflow_run.pull_requests whatever the event, so a dispatched light run of an open pull request joins that pull
    // request's group; only a run that names none falls back to its head repository and branch
    expect(group(workflowRunContext({ event: 'workflow_dispatch', conclusion: 'success', pr: 5 }))).toBe(
      `a38-pr-guard-pr-${REPO}-5`,
    );
    expect(group(commentContext({ body: reviewOneBody(sha) }))).toBe(`a38-pr-guard-pr-${REPO}-12`);
    expect(group(workflowRunContext({ event: 'workflow_dispatch', conclusion: 'success' }))).toBe(
      `a38-pr-guard-pr-${REPO}-${REPO}:feature`,
    );
    // a dispatched light run, also a failed one (the race: its first step failed, one guard job follows)
    for (const conclusion of ['success', 'failure'])
      expect(runs(workflowRunContext({ event: 'workflow_dispatch', conclusion }))).toBe(true);
    // a pull_request run only of a release head of this repository
    for (const branch of ['develop', 'staging']) {
      expect(runs(workflowRunContext({ event: 'pull_request', conclusion: 'success', pr: 5, branch }))).toBe(true);
    }
    // a case variant such as `Develop` matches the branch comparison (no letter case), but its signal and light runs
    // fail in their first step: a failed pull_request run never starts the guard
    for (const branch of ['Develop', 'STAGING', 'develop']) {
      const failed = workflowRunContext({ event: 'pull_request', conclusion: 'failure', pr: 5, branch });
      expect({ branch, runs: runs(failed) }).toEqual({ branch, runs: false });
      expect(group(failed)).toBe('a38-pr-guard-idle-98');
    }
    for (const [branch, headRepo] of [
      ['feature', REPO],
      ['main', REPO],
      ['develop', 'someone/wallet-api'],
      ['staging', 'someone/wallet-api'],
    ]) {
      const context = workflowRunContext({ event: 'pull_request', conclusion: 'success', pr: 5, branch, headRepo });
      expect({ branch, headRepo, runs: runs(context) }).toEqual({ branch, headRepo, runs: false });
      expect(group(context)).toBe('a38-pr-guard-idle-98');
    }
    for (const event of ['push', 'schedule', 'issue_comment', 'workflow_run']) {
      const context = workflowRunContext({ event, conclusion: 'success', pr: 5, branch: 'staging' });
      expect({ event, runs: runs(context) }).toEqual({ event, runs: false });
    }
    expect(runs(workflowRunContext({ event: 'workflow_dispatch', conclusion: 'skipped' }))).toBe(false);
    expect(runs(workflowRunContext({ event: 'pull_request', conclusion: 'skipped', pr: 5, branch: 'develop' }))).toBe(
      false,
    );
    // a cancelled run (a dispatched light run cancelled by a new commit or the close, a cancelled release run) never
    // starts the guard: its job is skipped and it has a group of its own, so it never replaces a waiting guard run
    for (const event of ['workflow_dispatch', 'pull_request']) {
      const cancelled = workflowRunContext({ event, conclusion: 'cancelled', pr: 5, branch: 'develop' });
      expect({ event, runs: runs(cancelled) }).toEqual({ event, runs: false });
      expect(group(cancelled)).toBe('a38-pr-guard-idle-98');
    }
    expect(normalize(GUARD_JOB_IF)).toContain("github.event.workflow_run.conclusion == 'cancelled'");
    expect(guardGroup).toContain("github.event.workflow_run.conclusion == 'cancelled'");
    for (const branch of ['develop', 'staging', 'main']) {
      const push = workflowRunContext({ event: 'push', conclusion: 'success', branch });
      expect({ branch, runs: runs(push) }).toEqual({ branch, runs: false });
      expect(group(push)).toBe('a38-pr-guard-idle-98');
    }
    expect(runs(scheduleContext())).toBe(true);
    expect(group(scheduleContext())).toBe(`a38-pr-guard-sweep-${REPO}`);
    expect(group(commentContext({ body: reviewOneBody(sha) }))).toBe(`a38-pr-guard-pr-${REPO}-12`);
  });

  it('runs the release status on its sweep and on a signal that ran its job only', () => {
    const run = (context: Record<string, unknown>) => evaluate(STATUS_JOB_IF, context);
    const group = (context: Record<string, unknown>) => interpolate(STATUS_GROUP, context);
    expect(run(scheduleContext())).toBe(true);
    expect(group(scheduleContext())).toBe('release-pr-status');
    expect(run(dispatchContext('develop', {}))).toBe(true);
    expect(run(workflowRunContext({ event: 'pull_request', conclusion: 'success' }))).toBe(true);
    expect(group(workflowRunContext({ event: 'pull_request', conclusion: 'success' }))).toBe('release-pr-status');
    for (const conclusion of ['skipped', 'cancelled']) {
      const context = workflowRunContext({ event: 'pull_request', conclusion });
      expect({ conclusion, run: run(context) }).toEqual({ conclusion, run: false });
      expect(group(context)).toBe('release-pr-status-idle-98');
    }
  });

  it("reads values with GitHub's type coercion", () => {
    // equality across types coerces to numbers; strings compare without case
    for (const expression of [
      "1 == '1'",
      'null == 0',
      'false == 0',
      "'' == 0",
      'true == 1',
      "fromJSON('true') == 1",
      "contains(fromJSON('[1]'), '1')",
      "'ABC' == 'abc'",
      "'a' < 'b'",
      "'B' > 'a'",
      "'abc' <= 'ABC'",
      '2 > 1',
      "'2' > 1",
    ]) {
      expect({ expression, value: evaluate(expression, {}) }).toEqual({ expression, value: true });
    }
    // format(): {{ and }} are escaped braces
    expect(evaluate("format('{{0}}', 'x')", {})).toBe('{0}');
    expect(evaluate("format('{0}}}', 'x')", {})).toBe('x}');
    expect(evaluate("format('{{{0}}}', 'x')", {})).toBe('{x}');
    expect(evaluate("format('{0}-{1}', 'a', 'b')", {})).toBe('a-b');
    // what is not equal
    for (const expression of ["'abc' == 0", "fromJSON('[1]') == fromJSON('[1]')", "'b' < 'a'"]) {
      expect({ expression, value: evaluate(expression, {}) }).toEqual({ expression, value: false });
    }
  });

  it('reads the expressions it is given and refuses what it cannot read', () => {
    expect(evaluate("'A' == 'a' && 'x' || 'y'", {})).toBe('x');
    expect(evaluate("contains('Hello', 'ELL')", {})).toBe(true);
    expect(evaluate('github.missing.deeper', { github: {} })).toBeNull();
    expect(() => evaluate('unknown.thing', {})).toThrow('unknown context');
    expect(() => evaluate("hashFiles('x')", {})).toThrow('unknown function');
  });
});

// The script of the gate, run against recorded GitHub answers through a stand-in `gh` (needs bash, jq and yq, as the
// GitHub runner has them).
const tools = ['bash', 'jq', 'yq'].every((tool) => spawnSync(tool, ['--version']).status === 0);
const describeScript = tools || process.env.CI ? describe : describe.skip;

describeScript('CI start rule: the gate script', () => {
  const head = '1'.repeat(40);
  const gate = readWorkflow(GATE_FILE);
  const step = stepsOf((gate.jobs as Record<string, Mapping>).gate)[0];
  const script = String(step.run);
  const env = step.env as Mapping;
  const currentLight = readFileSync(join(workflowDir, 'wallet-api-ci.yml'), 'utf8');

  const fakeGh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'echo "gh $*" >> "${STUB_DIR}/calls"',
    'if [ "$1" = "api" ]; then',
    '  path=""',
    '  for arg in "$@"; do case "${arg}" in repos/*) path="${arg}" ;; esac; done',
    '  case "${path}" in',
    '    repos/*/pulls/*) cat "${STUB_DIR}/pr.json" ;;',
    '    repos/*/issues/comments/*) cat "${STUB_DIR}/comment.json" ;;',
    '    repos/*/issues/*/comments*) cat "${STUB_DIR}/comments.json" ;;',
    // the repository permission of a comment's author; no file: not a collaborator (404); an error file: that error
    '    repos/*/collaborators/*/permission)',
    '      login="${path#*/collaborators/}"; login="${login%/permission}"',
    '      if [ -f "${STUB_DIR}/permission-error" ]; then cat "${STUB_DIR}/permission-error" >&2; exit 1; fi',
    '      if [ ! -f "${STUB_DIR}/permission-${login}.json" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi',
    '      cat "${STUB_DIR}/permission-${login}.json" ;;',
    // the light workflow at the head, raw; a case may answer with an error or without the file
    '    repos/*/contents/.github/workflows/*)',
    '      if [ -n "${STUB_CONTENTS_ERROR}" ]; then echo "${STUB_CONTENTS_ERROR}" >&2; exit 1; fi',
    '      if [ ! -f "${STUB_DIR}/workflow.yml" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi',
    '      cat "${STUB_DIR}/workflow.yml" ;;',
    '    *) echo "unexpected api $*" >&2; exit 2 ;;',
    '  esac',
    'elif [ "$1" = "workflow" ] && [ "$2" = "run" ]; then',
    '  shift 2',
    '  echo "$*" >> "${STUB_DIR}/dispatched"',
    'else',
    '  echo "unexpected gh $*" >&2',
    '  exit 2',
    'fi',
  ].join('\n');

  interface Case {
    // the permission answer per login (default: reviewer has write); a missing login is no collaborator (404)
    permissions?: Record<string, Mapping>;
    permissionError?: string;
    pr?: Mapping;
    comment?: Mapping;
    comments?: Mapping[][];
    event?: 'issue_comment' | 'workflow_dispatch';
    prNumber?: string;
    // the light workflow at the head (default: this repository's own); null: no such file at the head
    workflowFile?: string | null;
    contentsError?: string;
  }

  function pr(overrides: Mapping = {}): Mapping {
    return {
      state: 'open',
      draft: false,
      labels: [],
      head: { sha: head, ref: 'feature/x', repo: { full_name: REPO } },
      base: { ref: 'develop' },
      ...overrides,
    };
  }

  function comment(overrides: Mapping = {}): Mapping {
    return {
      id: 5,
      author_association: 'COLLABORATOR',
      user: { login: 'reviewer' },
      body: reviewOneBody(head),
      ...overrides,
    };
  }

  function run(
    c: Case,
    body = script,
  ): { status: number | null; dispatched: string[]; calls: string[]; output: string } {
    const dir = mkdtempSync(join(tmpdir(), 'ci-gate-'));
    try {
      writeFileSync(join(dir, 'gh'), fakeGh);
      chmodSync(join(dir, 'gh'), 0o755);
      writeFileSync(join(dir, 'pr.json'), JSON.stringify(c.pr ?? pr()));
      writeFileSync(join(dir, 'comment.json'), JSON.stringify(c.comment ?? comment()));
      for (const [login, answer] of Object.entries(
        c.permissions ?? { reviewer: { permission: 'write', role_name: 'write' } },
      )) {
        writeFileSync(join(dir, `permission-${login}.json`), JSON.stringify(answer));
      }
      if (c.permissionError !== undefined) writeFileSync(join(dir, 'permission-error'), c.permissionError);
      writeFileSync(
        join(dir, 'comments.json'),
        (c.comments ?? [[comment()]]).map((page) => JSON.stringify(page)).join('\n'),
      );
      if (c.workflowFile !== null) writeFileSync(join(dir, 'workflow.yml'), c.workflowFile ?? currentLight);
      writeFileSync(join(dir, 'script.sh'), body);
      const result = spawnSync('bash', [join(dir, 'script.sh')], {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          STUB_DIR: dir,
          STUB_CONTENTS_ERROR: c.contentsError ?? '',
          REPO,
          EVENT: c.event ?? 'issue_comment',
          PR: c.prNumber ?? '12',
          COMMENT_ID: c.event === 'workflow_dispatch' ? '' : '5',
          LIGHT_WORKFLOWS: String(env.LIGHT_WORKFLOWS),
        },
      });
      const read = (name: string) =>
        existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean) : [];
      return {
        status: result.status,
        dispatched: read('dispatched'),
        calls: read('calls'),
        output: result.stdout + result.stderr,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const DISPATCH = `wallet-api-ci.yml --repo ${REPO} --ref feature/x -f pr=12 -f head=${head}`;
  const READ_CALL = `gh api -H Accept: application/vnd.github.raw repos/${REPO}/contents/.github/workflows/wallet-api-ci.yml?ref=${head}`;
  const DENIED_403 = 'gh: Resource not accessible by integration (HTTP 403)';
  const outcome = (r: ReturnType<typeof run>) => ({
    status: r.status,
    dispatched: r.dispatched,
    readHead: r.calls.includes(READ_CALL),
  });

  it('reads the light workflow at the head and dispatches it with the inputs it declares', () => {
    const result = run({});
    expect(outcome(result)).toEqual({ status: 0, dispatched: [DISPATCH], readHead: true });
    expect(script).toContain(GATE_READ);
  });

  it('dispatches nothing for an older branch whose light workflow declares no input head, and names the remedy', () => {
    const plain = [
      OLD_LIGHT_WORKFLOW,
      'on: workflow_dispatch\njobs: {}\n',
      'on: [push, workflow_dispatch]\njobs: {}\n',
      // only one of the two inputs is no declaration of both
      'on:\n  workflow_dispatch:\n    inputs:\n      pr:\n        type: string\njobs: {}\n',
      'on:\n  workflow_dispatch:\n    inputs: [head]\njobs: {}\n',
    ];
    for (const workflowFile of plain) {
      const result = run({ workflowFile });
      expect({ workflowFile, ...outcome(result) }).toEqual({ workflowFile, status: 0, dispatched: [], readHead: true });
      expect(result.output).toContain(
        '::notice::wallet-api-ci.yml at 1111111111111111111111111111111111111111 declares no inputs pr and head',
      );
      expect(result.output).toContain(GATE_REMEDY);
      expect(result.calls.filter((call) => call.startsWith('gh workflow run'))).toEqual([]);
    }
  });

  it('skips with the remedy when the workflow at the head has no workflow_dispatch or does not exist', () => {
    for (const workflowFile of ['on: [push]\njobs: {}\n', 'on:\n  pull_request:\njobs: {}\n', null]) {
      const result = run({ workflowFile });
      expect({ workflowFile, ...outcome(result) }).toEqual({ workflowFile, status: 0, dispatched: [], readHead: true });
      expect(result.output).toContain('::notice::wallet-api-ci.yml');
      expect(result.output).toContain(GATE_REMEDY);
    }
  });

  it('fails without dispatching when the workflow cannot be read', () => {
    const result = run({ contentsError: DENIED_403 });
    expect(outcome(result)).toEqual({ status: 1, dispatched: [], readHead: true });
    expect(result.output).toContain(DENIED_403);
  });

  it('the old light workflow runs its jobs on a dispatch without inputs', () => {
    // decision D2: the jobs of the light workflow of develop before this rule run on every workflow_dispatch
    const old = parse(OLD_LIGHT_WORKFLOW) as Mapping;
    expect(triggersOf(old).workflow_dispatch).toBeNull();
    for (const [id, job] of jobsOf(old)) {
      expect({ id, runs: evaluate(job.if, dispatchContext('feature/x', {})) }).toEqual({ id, runs: true });
    }
  });

  // Each mutation alone breaks how the gate reads the workflow; the case named with it then ends otherwise.
  const decision = 'if $inputs then "inputs" else "none" end';
  const readMutations: [string, string, string, Case][] = [
    ['no input head check', ' and has("head"))) as $inputs', ')) as $inputs', { workflowFile: plain1() }],
    ['inputs always assumed', decision, 'if true then "inputs" else "none" end', { workflowFile: OLD_LIGHT_WORKFLOW }],
    [
      'no skip for an old branch',
      'if [ "${mode}" != "inputs" ]; then',
      'if false; then',
      { workflowFile: 'on: [push]\njobs: {}\n' },
    ],
    [
      'a dispatch without inputs for an old branch',
      'declares no inputs pr and head (a branch older than the CI start rule); nothing dispatched. Take develop into the branch once, then post Review 1 for the new head."\n    continue',
      'declares no inputs pr and head"\n    gh workflow run "${workflow}" --repo "${REPO}" --ref "${head_ref}"\n    continue',
      { workflowFile: OLD_LIGHT_WORKFLOW },
    ],
    [
      'a skip on any read error',
      'if [[ "${definition}" == *"HTTP 404"* ]]; then',
      'if true; then',
      { contentsError: DENIED_403 },
    ],
    [
      'no skip for a missing file',
      'if [[ "${definition}" == *"HTTP 404"* ]]; then',
      'if false; then',
      { workflowFile: null },
    ],
    ['the branch tip instead of the head', '?ref=${head_sha}', '?ref=${head_ref}', {}],
  ];

  function plain1(): string {
    return 'on:\n  workflow_dispatch:\n    inputs:\n      pr:\n        type: string\njobs: {}\n';
  }

  it.each(readMutations)('the read tests catch %s', (_, original, replacement, c) => {
    expect(script).toContain(original);
    const real = outcome(run(c));
    const mutated = outcome(run(c, script.replace(original, replacement)));
    expect(mutated).not.toEqual(real);
  });

  it('dispatches nothing at all for a refused comment, also on an old branch', () => {
    const result = run({ workflowFile: OLD_LIGHT_WORKFLOW, comment: comment({ body: reviewOneBody(head, 1) }) });
    expect(result.calls.filter((call) => call.startsWith('gh workflow run'))).toEqual([]);
  });

  it('takes its inputs from the event and lists only the light workflows', () => {
    expect(env).toEqual({
      GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
      REPO: '${{ github.repository }}',
      EVENT: '${{ github.event_name }}',
      PR: '${{ github.event.issue.number || inputs.pr }}',
      COMMENT_ID: '${{ github.event.comment.id }}',
      LIGHT_WORKFLOWS: Object.keys(LIGHT).join(' '),
    });
    // minimal: dispatch, read the workflow file, read the pull request and its comments; nothing else
    expect(gate.permissions).toEqual({ actions: 'write', contents: 'read', issues: 'read', 'pull-requests': 'read' });
    for (const [, job] of jobsOf(gate)) expect(job.permissions).toBeUndefined();
    // no expression in the script: every value of the event reaches it through env, never spliced into the code
    expect(script).not.toContain('${{');
    expect(script).not.toContain('}}');
    expect(Object.keys(step).sort()).toEqual(['env', 'name', 'run']);
    expect(Object.keys(triggersOf(gate))).toEqual(['issue_comment', 'workflow_dispatch']);
    expect(triggersOf(gate).issue_comment).toEqual({ types: ['created'] });
    const inputs = (triggersOf(gate).workflow_dispatch as Mapping).inputs as Mapping;
    expect(Object.keys(inputs)).toEqual(['pr']);
    // no checkout, no action, no code of the pull request
    expect(stepsOf((gate.jobs as Record<string, Mapping>).gate).every((s) => s.uses === undefined)).toBe(true);
    expect(gate.name).toBe('ci after review 1');
    // no concurrency group: a set-aside comment run must never replace or cancel a real gate run
    expect(gate.concurrency).toBeUndefined();
    expect((gate.jobs as Record<string, Mapping>).gate.concurrency).toBeUndefined();
  });

  it('dispatches the light checks for a Review 1 comment that names the head', () => {
    const result = run({});
    expect(result.status).toBe(0);
    expect(result.dispatched).toEqual([DISPATCH]);
    expect(result.calls).toContain(`gh api repos/${REPO}/pulls/12`);
    expect(result.calls).toContain(`gh api repos/${REPO}/issues/comments/5`);
  });

  it('accepts every first-run title the guard counts, any trusted association and the label ci in any case', () => {
    for (const title of [
      'Erster Review mit Review session 7',
      'First review with Grok 4.7',
      'Erster Review mit Grok 4.7',
      'First review with local-model-x',
    ]) {
      const result = run({ comment: comment({ body: reviewOneBody(head, 0, title) }) });
      expect({ title, dispatched: result.dispatched }).toEqual({ title, dispatched: [DISPATCH] });
    }
    // a block without lanes (schema a38-review/v1 style) is judged by head and defects alone
    expect(run({ comment: comment({ body: reviewOneBody(head, 0, undefined, null) }) }).dispatched).toEqual([DISPATCH]);
    for (const association of ['OWNER', 'MEMBER']) {
      expect(run({ comment: comment({ author_association: association }) }).dispatched).toEqual([DISPATCH]);
    }
    for (const name of ['ci', 'CI', 'Ci']) {
      expect(run({ pr: pr({ draft: true, labels: [{ name: 'other' }, { name }] }) }).dispatched).toEqual([DISPATCH]);
    }
  });

  const refusals: [string, Case][] = [
    ['a comment for an older head', { comment: comment({ body: reviewOneBody('2'.repeat(40)) }) }],
    ['a review with defects', { comment: comment({ body: reviewOneBody(head, 1) }) }],
    [
      'defects as a string',
      { comment: comment({ body: reviewOneBody(head).replace('"defects":0', '"defects":"0"') }) },
    ],
    ['no defects field', { comment: comment({ body: reviewOneBody(head).replace('"defects":0,', '') }) }],
    ['an untrusted association', { comment: comment({ author_association: 'FIRST_TIME_CONTRIBUTOR' }) }],
    [
      'the second review',
      { comment: comment({ body: reviewOneBody(head, 0, 'Second review with Review session 7') }) },
    ],
    [
      'no title line',
      { comment: comment({ body: reviewOneBody(head).replace('First review with Review session 0193', '') }) },
    ],
    ['no JSON block', { comment: comment({ body: reviewOneBody(head).replace(/```json[\s\S]*```/, '') }) }],
    ['a closed pull request', { pr: pr({ state: 'closed' }) }],
    ['a fork', { pr: pr({ head: { sha: head, ref: 'feature/x', repo: { full_name: 'someone/wallet-api' } } }) }],
    ['a deleted fork', { pr: pr({ head: { sha: head, ref: 'feature/x', repo: null } }) }],
    ['a draft without ci', { pr: pr({ draft: true, labels: [{ name: 'cix' }] }) }],
    [
      'second-run lanes under a first-run title',
      { comment: comment({ body: reviewOneBody(head, 0, undefined, ['conformity-b', 'logic-b']) }) },
    ],
    [
      'both runs in one comment',
      {
        comment: comment({
          body: reviewOneBody(head, 0, undefined, ['conformity-a', 'logic-a', 'conformity-b', 'logic-b']),
        }),
      },
    ],
    ['one lane only', { comment: comment({ body: reviewOneBody(head, 0, undefined, ['conformity-a']) }) }],
    ['a title without reviewer', { comment: comment({ body: reviewOneBody(head, 0, 'First review with ') }) }],
    [
      'a contributor without write access',
      {
        comment: comment({ author_association: 'CONTRIBUTOR' }),
        permissions: { reviewer: { permission: 'read', role_name: 'read' } },
      },
    ],
    ['an author with triage', { permissions: { reviewer: { permission: 'read', role_name: 'triage' } } }],
    ['an author who is no collaborator', { permissions: {} }],
    ['a login that is no GitHub login', { comment: comment({ user: { login: 'x y' } }), permissions: {} }],
    // only pull requests into develop, by its exact name
    ['a pull request into staging', { pr: pr({ base: { ref: 'staging' } }) }],
    ['a pull request into main', { pr: pr({ base: { ref: 'main' } }) }],
    ['a pull request into another branch', { pr: pr({ base: { ref: 'feature/y' } }) }],
    ['a base Develop', { pr: pr({ base: { ref: 'Develop' } }) }],
    ['no base', { pr: pr({ base: null }) }],
    // a back-merge into develop: its close is keyed by number and would not cancel a dispatch run of the head branch
    ['the head develop', { pr: pr({ head: { sha: head, ref: 'develop', repo: { full_name: REPO } } }) }],
    ['the head staging', { pr: pr({ head: { sha: head, ref: 'staging', repo: { full_name: REPO } } }) }],
    ['the head main', { pr: pr({ head: { sha: head, ref: 'main', repo: { full_name: REPO } } }) }],
  ];

  it('dispatches only for an author with write, maintain or admin permission', () => {
    const accepted: Mapping[] = [
      { permission: 'write', role_name: 'write' },
      { permission: 'write', role_name: 'maintain' },
      { permission: 'admin', role_name: 'admin' },
      { permission: 'write' },
      { permission: 'admin' },
      // a custom role based on write: decided on `permission`, whatever the role's name
      { permission: 'write', role_name: 'deployer' },
    ];
    // `role_name` alone decides nothing
    for (const answer of [
      { permission: 'read', role_name: 'maintain' },
      { role_name: 'write' },
      { permission: 'none' },
    ]) {
      const result = run({ permissions: { reviewer: answer } });
      expect({ answer, dispatched: result.dispatched }).toEqual({ answer, dispatched: [] });
    }
    for (const answer of accepted) {
      // a private organization member shows as CONTRIBUTOR
      const result = run({
        comment: comment({ author_association: 'CONTRIBUTOR' }),
        permissions: { reviewer: answer },
      });
      expect({ answer, dispatched: result.dispatched }).toEqual({ answer, dispatched: [DISPATCH] });
      expect(result.calls).toContain(`gh api repos/${REPO}/collaborators/reviewer/permission`);
    }
    // a lookup that fails otherwise than "no collaborator" fails the run
    const denied = run({ permissionError: 'gh: Resource not accessible by integration (HTTP 403)' });
    expect({ status: denied.status, dispatched: denied.dispatched }).toEqual({ status: 1, dispatched: [] });
    // by hand: any qualifying author with write access is enough
    const reader = comment({ id: 6, user: { login: 'reader' }, author_association: 'CONTRIBUTOR' });
    const writer = comment({ id: 7, user: { login: 'writer' } });
    const both = run({
      event: 'workflow_dispatch',
      comments: [[reader, writer]],
      permissions: {
        reader: { permission: 'read', role_name: 'read' },
        writer: { permission: 'write', role_name: 'write' },
      },
    });
    expect(both.dispatched).toEqual([DISPATCH]);
    expect(
      run({ event: 'workflow_dispatch', comments: [[reader]], permissions: { reader: { role_name: 'read' } } })
        .dispatched,
    ).toEqual([]);
  });

  const app = (login: string, type = 'Bot') => comment({ author_association: 'NONE', user: { login, type } });

  it("dispatches for a platform App's Review 1 without a permission check, never for another bot", () => {
    for (const login of PLATFORM_APPS) {
      // an App is no collaborator: the permission lookup would answer 404, so it must not be asked
      const result = run({ comment: app(login), permissions: {} });
      expect({ login, dispatched: result.dispatched }).toEqual({ login, dispatched: [DISPATCH] });
      expect(result.calls.some((call) => call.includes('/collaborators/'))).toBe(false);
      // by hand as well
      expect(run({ event: 'workflow_dispatch', comments: [[app(login)]], permissions: {} }).dispatched).toEqual([
        DISPATCH,
      ]);
    }
    for (const [login, type] of [
      // the retired login: no App holds it, anyone could register it
      ...RETIRED_APP_LOGINS.map((retired) => [retired, 'Bot']),
      ['renovate[bot]', 'Bot'],
      ['github-actions[bot]', 'Bot'],
      ['dfx-agent-evil[bot]', 'Bot'],
      ['dfx-agent[bot]', 'User'],
    ]) {
      const result = run({ comment: app(login, type), permissions: {} });
      expect({ login, type, dispatched: result.dispatched }).toEqual({ login, type, dispatched: [] });
    }
  });

  it('refuses a bot by its association in the comment filter, and catches a filter without the type check', () => {
    const typeCheck = '.user.type != "Bot" and ';
    expect(script).toContain(typeCheck);
    const mutated = script.replace(typeCheck, '');
    const refusedByFilter = 'No Review 1 comment with zero defects names the head';
    for (const [login, association] of BOT_ASSOCIATION_CASES) {
      const bot = comment({ author_association: association, user: { login, type: 'Bot' } });
      // a write permission on record must not help a bot either
      const permissions = { [login]: { permission: 'write' } };
      for (const c of [
        { comment: bot, permissions },
        { event: 'workflow_dispatch' as const, comments: [[bot]], permissions },
      ]) {
        const real = run(c);
        expect({
          login,
          association,
          dispatched: real.dispatched,
          filtered: real.output.includes(refusedByFilter),
        }).toEqual({
          login,
          association,
          dispatched: [],
          filtered: true,
        });
        // without the type check the bot passes the filter (and only the login check of the permission loop holds)
        const weak = run(c, mutated);
        expect({ login, association, filtered: weak.output.includes(refusedByFilter) }).toEqual({
          login,
          association,
          filtered: false,
        });
      }
    }
    // a person with the same associations still passes
    for (const association of ['CONTRIBUTOR', 'MEMBER']) {
      expect(
        run({ comment: comment({ author_association: association, user: { login: 'reviewer', type: 'User' } }) })
          .dispatched,
      ).toEqual([DISPATCH]);
    }
  });

  // Each mutation alone weakens the platform App rule; the case named with it then ends otherwise. A mutation may
  // change several places at once (re-adding the retired login in both places of the script).
  const appMutations: [string, [string, string][], Case][] = [
    [
      'no App clause',
      [[' or (.user.type == "Bot" and .user.login == "dfx-agent[bot]")', '']],
      { comment: app('dfx-agent[bot]'), permissions: {} },
    ],
    [
      'no user.type check',
      [['.user.type == "Bot" and ', '']],
      { comment: app('dfx-agent[bot]', 'User'), permissions: {} },
    ],
    [
      'the App through the permission check',
      [['"dfx-agent[bot]") allowed=', '"no-such-app") allowed=']],
      { comment: app('dfx-agent[bot]'), permissions: {} },
    ],
    [
      // with the filter's type check no other bot reaches the loop, so this needs that check dropped as well; the
      // narrow exemption then still holds the bot off (it fails the login check)
      'any [bot] login exempt',
      [
        ['"dfx-agent[bot]") allowed=', '*\\[bot\\]) allowed='],
        ['.user.type != "Bot" and ', ''],
      ],
      {
        comment: comment({ author_association: 'COLLABORATOR', user: { login: 'renovate[bot]', type: 'Bot' } }),
        permissions: {},
      },
    ],
    [
      'the retired login re-added',
      [
        ['.user.login == "dfx-agent[bot]"', '(.user.login | IN("dfx-agent[bot]", "dfx-agent-ci[bot]"))'],
        ['"dfx-agent[bot]") allowed=', '"dfx-agent[bot]" | "dfx-agent-ci[bot]") allowed='],
      ],
      { comment: app('dfx-agent-ci[bot]'), permissions: {} },
    ],
  ];

  it.each(appMutations)('the App tests catch %s', (_, replacements, c) => {
    let mutated = script;
    for (const [original, replacement] of replacements) {
      expect(script).toContain(original);
      mutated = mutated.replace(original, replacement);
    }
    const outcome = (r: ReturnType<typeof run>) => ({ status: r.status, dispatched: r.dispatched });
    expect(outcome(run(c, mutated))).not.toEqual(outcome(run(c)));
  });

  it('lists no retired App login anywhere', () => {
    const files = [...workflowFiles().map((file) => join(workflowDir, file)), join(__dirname, '..', 'CONTRIBUTING.md')];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const retired of RETIRED_APP_LOGINS)
        expect({ file, listed: text.includes(retired) }).toEqual({ file, listed: false });
    }
    expect(PLATFORM_APPS).toEqual(['dfx-agent[bot]']);
  });

  // Each mutation alone weakens the permission check; the case named with it then ends otherwise.
  const permissionMutations: [string, string, string, Case][] = [
    ['no permission check', 'admin|maintain|write) allowed=', '*) allowed=', refusals[16][1]],
    ['read accepted', 'admin|maintain|write)', 'admin|maintain|write|read)', refusals[17][1]],
    [
      'a decision on role_name',
      `jq -r '.permission // ""'`,
      `jq -r '.role_name // .permission // ""'`,
      { permissions: { reviewer: { permission: 'write', role_name: 'deployer' } } },
    ],
    ['lookup errors ignored', 'echo "${permission}" >&2', 'continue', { permissionError: 'HTTP 403' }],
    [
      'the association list without CONTRIBUTOR',
      '"COLLABORATOR", "CONTRIBUTOR"',
      '"COLLABORATOR"',
      { comment: comment({ author_association: 'CONTRIBUTOR' }) },
    ],
  ];

  it.each(permissionMutations)('the permission tests catch %s', (_, original, replacement, c) => {
    expect(script).toContain(original);
    const outcome = (r: ReturnType<typeof run>) => ({ status: r.status, dispatched: r.dispatched });
    expect(outcome(run(c, script.replace(original, replacement)))).not.toEqual(outcome(run(c)));
  });

  it.each(refusals)('dispatches nothing for %s', (_, c) => {
    const result = run(c);
    expect({ status: result.status, dispatched: result.dispatched }).toEqual({ status: 0, dispatched: [] });
  });

  it('starts nothing for a long-lived head in any letter case, and its tests catch a script without that check', () => {
    const check = 'case "${head_ref,,}" in\n  develop|staging|main)';
    expect(script).toContain(check);
    const withHead = (ref: string): Case => ({ pr: pr({ head: { sha: head, ref, repo: { full_name: REPO } } }) });
    const dispatchOf = (ref: string) => `wallet-api-ci.yml --repo ${REPO} --ref ${ref} -f pr=12 -f head=${head}`;
    for (const ref of ['develop', 'staging', 'main']) {
      const real = run(withHead(ref));
      expect({ ref, status: real.status, dispatched: real.dispatched }).toEqual({ ref, status: 0, dispatched: [] });
      expect(real.output).toContain(`has the long-lived head ${ref}`);
      for (const mutated of [
        script.replace(check, 'case "${head_ref,,}" in\n  no-such-branch)'),
        // the check without this one branch
        script.replace(
          check,
          `case "\${head_ref,,}" in\n  ${LONG_LIVED_BRANCHES.filter((branch) => branch !== ref).join('|')})`,
        ),
      ]) {
        expect(mutated).not.toBe(script);
        expect(run(withHead(ref), mutated).dispatched).toEqual([dispatchOf(ref)]);
      }
    }
    // a case variant: its dispatch run would join the push group of the long-lived branch (group names have no case)
    const caseSensitive = script.replace(check, 'case "${head_ref}" in\n  develop|staging|main)');
    expect(caseSensitive).not.toBe(script);
    for (const ref of ['Develop', 'STAGING', 'Main', 'DeVeLoP', 'sTaGiNg', 'MAIN']) {
      const real = run(withHead(ref));
      expect({ ref, status: real.status, dispatched: real.dispatched }).toEqual({ ref, status: 0, dispatched: [] });
      expect(real.output).toContain(`has the long-lived head ${ref}`);
      // the mutation restoring the case-sensitive match dispatches it
      expect({ ref, dispatched: run(withHead(ref), caseSensitive).dispatched }).toEqual({
        ref,
        dispatched: [dispatchOf(ref)],
      });
    }
    // a branch that only contains a long-lived name is no long-lived head
    for (const ref of ['develop-fix', 'develop-feature', 'Develop-Feature', 'feature/main', 'staging2', 'mainline']) {
      expect({ ref, dispatched: run(withHead(ref)).dispatched }).toEqual({ ref, dispatched: [dispatchOf(ref)] });
    }
  });

  it('fails for a pull request number that is none', () => {
    const result = run({ prNumber: '12; echo x' });
    expect(result.status).toBe(1);
    expect(result.dispatched).toEqual([]);
  });

  it('looks for a Review 1 comment among all comments when a person starts it', () => {
    const other = { id: 1, author_association: 'NONE', body: 'hello' };
    const stale = comment({ id: 2, body: reviewOneBody('2'.repeat(40)) });
    const found = run({ event: 'workflow_dispatch', comments: [[other, stale], [comment({ id: 3 })]] });
    expect(found.dispatched).toEqual([DISPATCH]);
    expect(found.calls).toContain(`gh api --paginate repos/${REPO}/issues/12/comments?per_page=100`);
    expect(run({ event: 'workflow_dispatch', comments: [[other, stale]] }).dispatched).toEqual([]);
    expect(run({ event: 'workflow_dispatch', comments: [[]] }).dispatched).toEqual([]);
    const untrusted = comment({ id: 4, author_association: 'NONE' });
    expect(run({ event: 'workflow_dispatch', comments: [[untrusted]] }).dispatched).toEqual([]);
  });

  // Each mutation alone removes one check from the script; the case named with it then dispatches, so the refusal
  // test of that case fails.
  const mutations: [string, string, string, Case][] = [
    ['head check', '.head == $head and ', '', { comment: comment({ body: reviewOneBody('2'.repeat(40)) }) }],
    ['defects check', ' and .defects == 0', '', { comment: comment({ body: reviewOneBody(head, 1) }) }],
    [
      'association check',
      '(.author_association | IN("OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"))',
      'true',
      refusals[4][1],
    ],
    ['title check', '(First review with|Erster Review mit)', '(First|Second) review', refusals[5][1]],
    ['first-run lanes check', '([.lanes[] | .id?] | sort) == ["conformity-a", "logic-a"]', 'true', refusals[12][1]],
    ['reviewer check', ' [^ \\t\\n]"))', ' ?"))', refusals[15][1]],
    ['state check', 'if [ "${state}" != "open" ]; then', 'if false; then', refusals[8][1]],
    ['fork check', 'if [ "${head_repo}" != "${REPO}" ]; then', 'if false; then', refusals[9][1]],
    ['draft check', 'if [ "${draft}" = "true" ] && [ "${has_ci}" != "true" ]; then', 'if false; then', refusals[11][1]],
    ['label case', 'ascii_downcase', 'ascii_upcase', { pr: pr({ draft: true, labels: [{ name: 'CI' }] }) }],
    [
      'base check',
      'if [ "${base_ref}" != "develop" ]; then',
      'if false; then',
      { pr: pr({ base: { ref: 'staging' } }) },
    ],
    [
      'exact base name',
      'if [ "${base_ref}" != "develop" ]; then',
      'if [ "${base_ref,,}" != "develop" ]; then',
      { pr: pr({ base: { ref: 'Develop' } }) },
    ],
  ];

  it.each(mutations)('the refusal tests catch a script without its %s', (_, original, replacement, c) => {
    expect(script).toContain(original);
    const mutated = run(c, script.replace(original, replacement));
    // the label case mutation refuses what it must accept; every other one accepts what it must refuse
    if (original === 'ascii_downcase') expect(mutated.dispatched).toEqual([]);
    else expect(mutated.dispatched).toEqual([DISPATCH]);
    expect(run(c).dispatched).toEqual(original === 'ascii_downcase' ? [DISPATCH] : []);
  });
});
