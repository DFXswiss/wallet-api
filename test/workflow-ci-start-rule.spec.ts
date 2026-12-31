import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';
import { runsHeavySuite, suitesOf } from './heavy-commands.fixtures';
import {
  dispatchContext,
  evaluate,
  HEAVY_ROWS_CONTEXT,
  HEAVY_ROWS_STEP,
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
  laterStepConditionAllowed,
  LIGHT_ACTIONS,
  RELEASE_CHECK_STEP,
  RELEASE_SIGNAL_JOBS,
  LIGHT_JOB_KEYS,
  LIGHT_JOB_NAMES,
  LIGHT_JOB_PINS,
  LIGHT_PERMISSIONS,
  LIGHT_STATUS_RUN,
  lightStatusContext,
  lightStatusSteps,
  rawConditionAllowed,
  RELEASE_GATE_GROUP,
  RELEASE_GATE_PR_IF,
  RELEASE_PR_IF,
  RELEASE_STATUS_NAMES,
  REPO,
  REQUIRED_CHECK_NAMES,
  scheduleContext,
  STATUS_GROUP,
  STATUS_JOB_IF,
  workflowRunContext,
} from './workflow-ci-rule.fixtures';

// The CI start rule of CONTRIBUTING.md. When the checks of a pull request start is defined in the A38 method:
// https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks
// Which head keeps its Review 1 record is defined there as well:
// https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#review-records
// What this test checks in the workflows of this repository:
// 1. no workflow starts a run that takes a runner on an ordinary pull request by itself, and the label `ci` starts none;
// 2. the light checks take the dispatch of the Hub of agent.dfx.swiss (draft or not, without the label `ci`); the
//    in-repository gate, the A38 guard and its event signal are retired, the Hub judges A38 with agent/approval;
// 3. the one exception these workflows start are the release pull requests of auto-release-pr.yaml (develop -> staging,
//    staging -> main, head in this repository, opened by github-actions[bot]), which keep their light checks
//    automatically;
// 4. no heavy check is in the CI, neither by itself nor by hand (workflow_dispatch, workflow_call): every job of every
//    workflow is a listed light, control, canceller or deploy job, and none starts a heavy suite or a heavy run;
// 5. a newer commit cancels the light runs of the older one at once (canceller, without a runner); deploy
//    workflows keep their serialization.
// This test reads every workflow and fails when one breaks the rule. It is part of `npm test` (the light check "Test").

type Mapping = Record<string, unknown>;

// Light jobs: no service, database, browser or Docker build.
export const LIGHT: Record<string, string[]> = {
  'wallet-api-ci.yml': ['format', 'lint', 'build', 'test', 'lists'],
};
// Control jobs: they build and test nothing (release signals, release statuses, the release gate, housekeeping).
export const CONTROL: Record<string, string[]> = {
  'release-source-branch.yml': ['signal'],
  'release-pr-author.yml': ['signal'],
  'release-pr-status.yml': ['status'],
  'release-gate-main.yml': ['verdict'],
  'ensure-branches.yml': ['ensure'],
  'auto-release-pr.yaml': ['create-release-pr'],
};
// Cancellers: one per light workflow; a push to a branch joins that workflow's group for the branch, on every branch but
// develop, staging and main (their push runs cancel each other in their own group).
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
};
// Deploy workflows: they keep their non-cancelling serialization.
export const DEPLOY: Record<string, string[]> = {
  'wallet-api-dev.yml': ['build-and-push', 'promote'],
  'wallet-api-stg.yml': ['build-and-push', 'promote'],
  'wallet-api-prd.yml': ['build-and-push', 'promote'],
  'breez-lnurl-image.yml': ['check', 'key', 'build', 'publish'],
};
// The workflows the Hub of agent.dfx.swiss replaced (ADR-871 of DFXswiss/agent, phase 3): none of them comes back, and
// no workflow follows the runs of their names.
export const RETIRED_WORKFLOWS = ['a38-guard.yml', 'a38-pr-event.yml', 'ci-after-review-1.yml'];
export const RETIRED_WORKFLOW_NAMES = ['dfx pr guard', 'a38 pr event', 'ci after review 1'];
// Control workflows serialized by design: one run at a time (cancel-in-progress false), so a run in progress is never
// cancelled; a newer run replaces a waiting one of the same group.
export const SERIALIZED_CONTROL = ['release-pr-status.yml', 'release-gate-main.yml', 'auto-release-pr.yaml'];

// The concurrency of the deploy and serialized control workflows, per scope (`workflow` or a job id): a run in progress
// is never cancelled (cancel-in-progress false), and a newer run replaces a waiting one of the same group. A string is
// the exact group, `contains` a part of a longer expression.
type GroupPin = string | { contains: string };
export const NON_CANCELLING: Record<string, Record<string, GroupPin>> = {
  'wallet-api-dev.yml': { promote: 'wallet-api-image-beta' },
  'wallet-api-stg.yml': { promote: 'wallet-api-image-stg' },
  'wallet-api-prd.yml': { promote: 'wallet-api-image-latest' },
  'breez-lnurl-image.yml': { workflow: 'breez-lnurl-image-${{ github.ref }}' },
  // one sweep group; a signal completion that did not run its job gets a group of its own
  'release-pr-status.yml': { workflow: STATUS_GROUP },
  // one group of the release pull request; a start with nothing to do gets a group of its own
  'release-gate-main.yml': { workflow: RELEASE_GATE_GROUP },
  'auto-release-pr.yaml': { workflow: 'auto-release-pr' },
};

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
  'release-source-branch.yml': ['pull_request'],
  'release-pr-author.yml': ['pull_request'],
  'release-pr-status.yml': ['workflow_run'],
  // the release pull request into main only (its job condition)
  'release-gate-main.yml': ['pull_request'],
  // a closed pull request, for the runner-free canceller (its only job is skipped)
  'cancel-light-wallet-api-ci.yml': ['pull_request'],
};
// The exact condition of every job of a workflow with a pull request event: release pull requests only, the status and
// release gate conditions, or the light job condition. A job may instead be skipped (`if: false`).
export const PR_JOB_IF: Record<string, Record<string, string>> = {
  'wallet-api-ci.yml': {
    format: LIGHT_JOB_IF,
    lint: LIGHT_JOB_IF,
    build: LIGHT_JOB_IF,
    test: LIGHT_JOB_IF,
    lists: LIGHT_JOB_IF,
  },
  'release-source-branch.yml': { signal: RELEASE_PR_IF },
  'release-pr-author.yml': { signal: RELEASE_PR_IF },
  'release-pr-status.yml': { status: STATUS_JOB_IF },
  'release-gate-main.yml': { verdict: RELEASE_GATE_PR_IF },
};
// The rule of CONTRIBUTING.md for a draft (decision D1 of the five repositories), pinned word for word.
export const DRAFT_ORDER_RULE =
  'On a draft the Review 1 record starts the light checks as on any other pull request; the label `ci` is no ' +
  'condition and starts nothing.';

// The rule sentences of the items of the CI start rule in CONTRIBUTING.md, word for word (whitespace made one space).
export const CI_RULE_SENTENCES = [
  'No heavy check runs in the CI, neither by itself nor by hand (section "Heavy test runs"). The heavy suites run ' +
    'outside it. The nightly measuring run of agent.dfx.swiss (ADR-2852 of DFXswiss/agent) renews the rows of ' +
    '`docs/test-results.csv` for the head of `develop` in test VMs of the platform, never on a runner of GitHub and ' +
    'never for a pull request.',
  'A newer commit cancels everything of the older one at once (the light runs of its branch).',
  'This does not hold in the cases that section "Limits of the cancellers" lists: the close of a conflicted pull ' +
    'request, a newer commit that leaves a release pull request conflicted, a skip instruction (the `[skip ci]` ' +
    'markers or the trailer `skip-checks: true`) in a push or in the head commit of a pull request, and a branch ' +
    'created before this rule until `develop` is merged into it once.',
  'The exception that workflows of this repository start: the release pull requests that `auto-release-pr.yaml` opens ' +
    '(`develop` -> `staging` and `staging` -> `main`, head branch in this repository, opened by `github-actions[bot]`).',
  'For the other exceptions of the A38 method the Hub starts the light checks (section "The Hub starts the light ' +
    'checks").',
  'so they keep their light checks automatically, draft or not, and the signals of their status (below).',
  'The deploy workflows keep their serialization: a run in progress is never cancelled, and a newer run replaces a ' +
    'waiting one of the same group.',
  'A concurrency group without `queue: max` holds one run in progress and at most one waiting run: with ' +
    '`cancel-in-progress: false` a run in progress is never cancelled, and a newer run replaces a waiting one of ' +
    'the same group, which ends cancelled; the newest run decides.',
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

/** The directory the command of a step starts in: its own, else the default of the job, else that of the workflow. */
function directoryOf(workflow: Mapping, job: Mapping, step: Mapping): string {
  const defaults = [job, workflow].map((level) => (isMapping(level.defaults) ? level.defaults.run : undefined));
  const levels = [step, ...defaults].map((level) => (isMapping(level) ? level['working-directory'] : undefined));
  return String(levels.find((directory) => directory !== undefined) ?? '');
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
// The scripts of package.json with those that start a heavy suite (test/heavy-commands.fixtures.ts).
const PACKAGE_SUITES = suitesOf(JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).scripts);
const WORKFLOW_START =
  /\bgh\s+workflow\s+run\b|\bgh\s+run\s+rerun\b|\/actions\/workflows\/[^\s"']*\/dispatches\b|\bgh\s+api\b[^\n]*\/actions\/runs\/[^\s"']*\/rerun/;
const HEAVY_WORKFLOW_USE = /(?:wallet-api-heavy|full-stack-e2e)\.ya?ml/;
// The tools of a build or a test, which a control job never calls.
const BUILD_TOOL = /(?:^|[\s;&|(`])(?:npm|npx|node|yarn|pnpm|make|docker)(?=\s|$)/m;
const BUILD_ACTION = /^(?:actions\/setup-node|docker\/|docker:\/\/)/;
// Docker in deploy jobs: build-and-push builds and pushes the image; promote only retags it. The breez-lnurl image is
// built in `build` and pushed and signed, never built, in `publish`.
export const DOCKER_JOBS: Record<string, Record<string, 'build' | 'retag'>> = {
  'wallet-api-dev.yml': { 'build-and-push': 'build', promote: 'retag' },
  'wallet-api-stg.yml': { 'build-and-push': 'build', promote: 'retag' },
  'wallet-api-prd.yml': { 'build-and-push': 'build', promote: 'retag' },
  'breez-lnurl-image.yml': { build: 'build', publish: 'retag' },
};

/** Whether a job is skipped by its condition and so takes no runner. */
function skipped(job: Mapping): boolean {
  return normalize(job.if) === 'false';
}

/** The reasons why a workflow breaks the CI start rule; empty when it keeps it. */
export function startRuleProblems(file: string, workflow: Mapping): string[] {
  const problems: string[] = [];
  const triggers = triggersOf(workflow);
  const names = Object.keys(triggers);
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

  // a) only allowlisted jobs, whatever starts them: a heavy check has no place in the CI, also not by hand.
  for (const [id] of jobs) {
    if (!allowed.includes(id)) {
      problems.push(
        `a) job ${id} is no light, control, canceller or deploy job; a heavy check runs only outside the CI, also not by hand`,
      );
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
  if (file in LIGHT) {
    const concurrency = workflow.concurrency;
    const group = isMapping(concurrency) ? String(concurrency.group ?? '') : '';
    if (!isMapping(concurrency) || concurrency['cancel-in-progress'] !== true) {
      problems.push('d) concurrency lacks cancel-in-progress: true');
    }
    const expected = LIGHT_GROUPS[file];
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

  // h) rule 4 for every job, whatever starts it: no service, container or heavy suite, no start of another
  // workflow (the Hub of agent.dfx.swiss dispatches the light workflows, no job here), and Docker only in the deploy jobs.
  for (const [id, job] of jobs) {
    const light = (LIGHT[file] ?? []).includes(id);
    if (!light && job.services !== undefined) problems.push(`h) job ${id} has services`);
    if (!light && job.container !== undefined) problems.push(`h) job ${id} has a container`);
    if (HEAVY_WORKFLOW_USE.test(String(job.uses ?? ''))) problems.push(`h) job ${id} calls the heavy workflow`);
    const docker = DOCKER_JOBS[file]?.[id];
    for (const step of stepsOf(job)) {
      const run = String(step.run ?? '');
      const uses = String(step.uses ?? '');
      // the command of a step, and one it hands to an action (`script` of github-script, `command` of a retry)
      const inputs = isMapping(step.with) ? [step.with.script, step.with.command] : [];
      const commands = inputs.map((input) => String(input ?? ''));
      if (
        runsHeavySuite(run, PACKAGE_SUITES, directoryOf(workflow, job, step)) ||
        commands.some((command) => runsHeavySuite(command, PACKAGE_SUITES))
      ) {
        problems.push(`h) job ${id} runs a heavy suite`);
      }
      if (WORKFLOW_START.test(run) || HEAVY_WORKFLOW_USE.test(uses)) {
        problems.push(`h) job ${id} starts a workflow`);
      }
      if (SERVICE_RUN.test(run) || SERVICE_ACTION.test(uses)) problems.push(`h) job ${id} starts a browser or service`);
      if (light || docker === 'build') continue;
      const dockerStep = DOCKER_ACTION.test(uses) || DOCKER_RUN.test(run);
      const dockerBuild = DOCKER_BUILD_ACTION.test(uses) || DOCKER_BUILD.test(run);
      const retagOnly = docker === 'retag';
      const forbiddenDocker = (retagOnly && dockerBuild) || (!retagOnly && dockerStep);
      if (forbiddenDocker) problems.push(`h) job ${id} builds or runs Docker`);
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
  // pull_request names only the release bases, and every job carries the exact condition pinned for it (release pull
  // requests only, the status and release gate conditions, the light job condition) or is skipped.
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
    const expected = ['created', 'edited', 'deleted'];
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

  // o) the gate, the guard and its event signal are retired (the Hub of agent.dfx.swiss does their work): no workflow
  // follows the runs of their names.
  const followed = isMapping(triggers.workflow_run) ? triggers.workflow_run.workflows : undefined;
  for (const name of Array.isArray(followed) ? followed.map(String) : []) {
    if (RETIRED_WORKFLOW_NAMES.includes(name.trim().toLowerCase())) {
      problems.push(`o) workflow_run follows the retired workflow ${name}`);
    }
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
// The steps of light jobs that may run after a failure, each pinned exactly (name, condition, env, command): only the
// last step of each job, which posts the result of a dispatched run. A new one is added here on purpose, in the same
// reviewed change.
const PINNED_CLEANUP_STEPS: Mapping[] = LIGHT_JOB_NAMES.map((name) => lightStatusSteps(name).result);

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
    // (but for the pinned step that posts the result of a dispatched run)
    stepsOf(job)
      .slice(1)
      .forEach((step, index) => {
        // an exact allowlist, independent of the event (test/workflow-ci-rule.fixtures.ts, laterStepConditionAllowed);
        // only an exactly pinned cleanup step is exempt
        const pinned = PINNED_CLEANUP_STEPS.some((cleanup) => JSON.stringify(cleanup) === JSON.stringify(step));
        if (!pinned && !laterStepConditionAllowed(step.if)) {
          problems.push(`n) step ${index + 2} of job ${id} runs after a failure`);
        }
        // in any form: a red step that lets the job pass hides its result
        if ('continue-on-error' in step) problems.push(`n) step ${index + 2} of job ${id} continues on error`);
      });
  }
  return problems;
}

/**
 * q) A dispatched light run shows on the pull request: every light job posts its commit status, `pending` in the second
 * step and the result in the last one, both exactly as pinned under the job's own name; the job Result lists also posts
 * the rows of the heavy runs, exactly as pinned, right before its result. No other step names the token, the checkout
 * does not keep it, and it has exactly the pinned rights, for the whole workflow.
 */
export function statusStepProblems(file: string, workflow: Mapping): string[] {
  if (!(file in LIGHT)) return [];
  const problems: string[] = [];
  if (JSON.stringify(workflow.permissions) !== JSON.stringify(LIGHT_PERMISSIONS)) {
    problems.push('q) the permissions of the light workflow are not exactly as pinned');
  }
  for (const [id, job] of jobsOf(workflow)) {
    const steps = stepsOf(job);
    const { pending, result } = lightStatusSteps(String(job.name));
    if (JSON.stringify(steps[1]) !== JSON.stringify(pending)) {
      problems.push(`q) job ${id} does not post pending right after the head check`);
    }
    if (JSON.stringify(steps[steps.length - 1]) !== JSON.stringify(result)) {
      problems.push(`q) job ${id} does not post its result last`);
    }
    const postsRows = id === 'lists' && JSON.stringify(steps[steps.length - 2]) === JSON.stringify(HEAVY_ROWS_STEP);
    if (id === 'lists' && !postsRows) problems.push(`q) job ${id} does not post the rows of the heavy runs`);
    // by name, by an index (`github['token']`) or with the whole context (`toJSON(github)`)
    const named = /GITHUB_TOKEN|\b(github|secrets)\s*(\.\s*token\b|\[|\))/i;
    if (named.test(JSON.stringify([job.env, steps[0], ...steps.slice(2, postsRows ? -2 : -1)]))) {
      problems.push(`q) job ${id} gives the token to another step`);
    }
    // the checkout must not leave the token in .git/config, where the code of the head could read it
    const checkouts = steps.filter((step) => String(step.uses).startsWith('actions/checkout@'));
    if (checkouts.some((step) => JSON.stringify(step.with) !== JSON.stringify({ 'persist-credentials': false }))) {
      problems.push(`q) job ${id} has a checkout that is not exactly persist-credentials: false`);
    }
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
  'cancel-light-wallet-api-ci.yml': { push: { 'branches-ignore': LONG_LIVED }, pull_request: { types: ['closed'] } },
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
    workflow_run: { workflows: ['Release PR author', 'Release source branch'], types: ['completed'] },
    schedule: [{ cron: '*/10 * * * *' }],
    workflow_dispatch: null,
  },
  'release-gate-main.yml': {
    pull_request: { ...PR_BASES, types: ['opened', 'synchronize', 'reopened'] },
  },
  'auto-release-pr.yaml': { push: { branches: ['develop', 'staging'] }, workflow_dispatch: null },
  'ensure-branches.yml': { push: { branches: ['main'] } },
  'wallet-api-dev.yml': { push: { branches: ['develop'] }, workflow_dispatch: null },
  'wallet-api-stg.yml': { push: { branches: ['staging'] }, workflow_dispatch: null },
  'wallet-api-prd.yml': { push: { branches: ['main'] }, workflow_dispatch: null },
  'breez-lnurl-image.yml': {
    push: { branches: ['develop'], paths: ['docker/breez-lnurl/**', '.github/workflows/breez-lnurl-image.yml'] },
    workflow_dispatch: null,
  },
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
  'cancel-light-wallet-api-ci.yml': 'd7e2f8b92482c1deb6394fa2975e4908313b87c81473eee40d3ac6945c31e515',
  'release-source-branch.yml': '749ea36e675907d88f4f1319656eeb436b4c1464e052dffca0c2780592b3fe8a',
  'release-pr-author.yml': 'bc7fa295979c51e0d1639df634024b7a107989580a0eaddb334efee4cef150b6',
  'release-pr-status.yml': 'eea2922ee61976e103b4292d650134593397228131354b86374552aa943d604b',
  'release-gate-main.yml': '9aadd4b3d28a16c1457d2d77e0b71e38d4e23d4ddd4b7d8ec08daa64e0835152',
};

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
    const known = [LIGHT, CONTROL, DEPLOY, CANCELLERS].flatMap((list) => Object.keys(list));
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

  it('has a canceller for every light workflow', () => {
    expect(
      Object.values(CANCELLERS)
        .map(({ target }) => target)
        .sort(),
    ).toEqual(Object.keys(LIGHT).sort());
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
    // no later step may swallow its failure either, such as the one that runs the tests
    for (const value of [true, '${{ true }}', false]) {
      expect(mutate((_, steps) => (steps[steps.length - 2]['continue-on-error'] = value))).toEqual([
        expect.stringMatching(/^n\) step \d+ of job test continues on error$/),
      ]);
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
        (_, steps) => (steps[2].uses = 'actions/checkout@v4'),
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
    // no step has a condition but those that post a commit status of a dispatched run
    for (const [id, job] of jobsOf(readWorkflow('wallet-api-ci.yml'))) {
      const { pending, result } = lightStatusSteps(String(job.name));
      const rows = id === 'lists' ? [HEAVY_ROWS_STEP] : [];
      expect(stepsOf(job).filter((step) => step.if !== undefined)).toEqual([pending, ...rows, result]);
    }
    const withDefaults = readWorkflow('wallet-api-ci.yml');
    withDefaults.defaults = { run: { shell: 'true {0}' } };
    expect(headCheckProblems('wallet-api-ci.yml', withDefaults)).toEqual(['n) the light workflow sets defaults']);
    // the step never checks out: it is the first step and runs no action
    expect(HEAD_CHECK_STEP).not.toHaveProperty('uses');
    expect(Object.keys(HEAD_CHECK_STEP).sort()).toEqual(HEAD_CHECK_KEYS);
  });

  it('q) posts the commit status of every light job of a dispatched run, pending first and the result last', () => {
    const file = 'wallet-api-ci.yml';
    expect(statusStepProblems(file, readWorkflow(file))).toEqual([]);
    const mutate = (change: (job: Mapping, steps: Mapping[], workflow: Mapping) => void) => {
      const workflow = readWorkflow(file);
      const job = (workflow.jobs as Record<string, Mapping>).lint;
      change(job, job.steps as Mapping[], workflow);
      return statusStepProblems(file, workflow);
    };
    const noPending = 'q) job lint does not post pending right after the head check';
    const noResult = 'q) job lint does not post its result last';
    const last = (steps: Mapping[]) => steps[steps.length - 1];
    expect(mutate((_, steps) => steps.splice(1, 1))).toEqual([noPending]);
    expect(mutate((_, steps) => steps.pop())).toEqual([noResult]);
    // a result step that a failure skips, or a step after it that could still fail
    expect(mutate((_, steps) => (last(steps).if = "github.event_name == 'workflow_dispatch'"))).toEqual([noResult]);
    expect(mutate((_, steps) => steps.push({ run: 'exit 1' }))).toContain(noResult);
    // a result that is not the job's own, and the name of another job
    expect(mutate((_, steps) => ((last(steps).env as Mapping).RESULT = 'success'))).toEqual([noResult]);
    expect(mutate((job) => (job.name = 'Test'))).toEqual([noPending, noResult]);
    const leak = 'q) job lint gives the token to another step';
    expect(mutate((_, steps) => (steps[4].env = { GH_TOKEN: '${{ github.token }}' }))).toEqual([leak]);
    for (const value of [
      '${{ secrets.GITHUB_TOKEN }}',
      "${{ github['token'] }}",
      '${{ toJSON(github) }}',
      '${{ toJSON( secrets ) }}',
    ]) {
      expect({ value, problems: mutate((_, steps) => (steps[4].env = { T: value })) }).toEqual({
        value,
        problems: [leak],
      });
    }
    expect(mutate((job) => (job.env = { GH_TOKEN: '${{ github.token }}' }))).toEqual([leak]);
    // a checkout that keeps the token (true, or the action's default) or takes any other input
    const kept = 'q) job lint has a checkout that is not exactly persist-credentials: false';
    for (const inputs of [{ 'persist-credentials': true }, {}, { 'persist-credentials': false, ref: 'develop' }]) {
      expect(mutate((_, steps) => (steps[2].with = inputs))).toEqual([kept]);
    }
    expect(mutate((_, steps) => delete steps[2].with)).toEqual([kept]);
    for (const permissions of [{ contents: 'read' }, { contents: 'write', statuses: 'write' }, 'write-all']) {
      expect(mutate((_, __, workflow) => (workflow.permissions = permissions))).toEqual([
        'q) the permissions of the light workflow are not exactly as pinned',
      ]);
    }
    // the Hub counts a context that starts with a required check name and ` / ` for that check
    for (const name of LIGHT_JOB_NAMES) {
      expect(REQUIRED_CHECK_NAMES.some((check) => lightStatusContext(name).startsWith(`${check} / `))).toBe(false);
      expect(REQUIRED_CHECK_NAMES).not.toContain(lightStatusContext(name));
    }
    // the rows of the heavy runs: the step is there, unchanged, and no other step of its job is given the token
    const lists = (change: (steps: Mapping[]) => void) => {
      const workflow = readWorkflow(file);
      change((workflow.jobs as Record<string, Mapping>).lists.steps as Mapping[]);
      return statusStepProblems(file, workflow);
    };
    const noRows = 'q) job lists does not post the rows of the heavy runs';
    expect(lists((steps) => steps.splice(-2, 1))).toEqual([noRows]);
    expect(lists((steps) => ((steps[steps.length - 2].env as Mapping).ROWS = 'success'))).toContain(noRows);
    expect(lists((steps) => (steps[steps.length - 3].env = { GH_TOKEN: '${{ github.token }}' }))).toEqual([
      'q) job lists gives the token to another step',
    ]);
  });

  it('q) posts the state of the job on the dispatched head (run by bash with a stand-in gh)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'light-status-'));
    try {
      const log = join(dir, 'calls');
      // fails the first FAILS calls; `sleep` costs nothing here
      writeFileSync(
        join(dir, 'gh'),
        '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CALLS"\n[ "$(wc -l < "$CALLS")" -gt "$FAILS" ]\n',
      );
      writeFileSync(join(dir, 'sleep'), '#!/bin/bash\n');
      for (const name of ['gh', 'sleep']) chmodSync(join(dir, name), 0o755);
      const sha = 'a'.repeat(40);
      const post = (result: string, head: string, fails = 0) => {
        rmSync(log, { force: true });
        const run = spawnSync('bash', ['-e', '-c', LIGHT_STATUS_RUN], {
          encoding: 'utf8',
          env: {
            PATH: `${dir}:${process.env.PATH ?? ''}`,
            CALLS: log,
            FAILS: String(fails),
            CONTEXT: lightStatusContext('Lint'),
            RESULT: result,
            DISPATCHED_HEAD: head,
            SHA: sha,
            GITHUB_REPOSITORY: REPO,
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_RUN_ID: '5',
          },
        });
        const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
        return { status: run.status, stdout: run.stdout, calls };
      };
      const call = (on: string, state: string, description: string) =>
        `api -X POST repos/${REPO}/statuses/${on} -f state=${state} -f context=Wallet API CI / Lint (workflow_dispatch) ` +
        `-f description=${description} -f target_url=https://github.com/${REPO}/actions/runs/5`;
      for (const [result, state, description] of [
        ['pending', 'pending', 'running'],
        ['success', 'success', 'passed'],
        ['failure', 'failure', 'failed'],
        ['cancelled', 'error', 'cancelled'],
        ['', 'error', 'unknown result'],
      ]) {
        expect(post(result, sha)).toEqual({ status: 0, stdout: '', calls: [call(sha, state, description)] });
      }
      // a stale dispatch reports on the head it named; anything but a full SHA falls back to the commit of the run
      const old = 'b'.repeat(40);
      expect(post('failure', old).calls).toEqual([call(old, 'failure', 'failed')]);
      for (const head of ['', 'main', 'B'.repeat(40), `${old}/../x`]) {
        expect(post('failure', head).calls).toEqual([call(sha, 'failure', 'failed')]);
      }
      // three tries; a result that is not posted fails the job, a missing pending only warns
      expect(post('success', sha, 2)).toMatchObject({ status: 0, calls: { length: 3 } });
      const lost = post('success', sha, 3);
      expect(lost).toMatchObject({ status: 1, calls: { length: 3 } });
      expect(lost.stdout).toContain('::error::');
      const quiet = post('pending', sha, 3);
      expect(quiet).toMatchObject({ status: 0, calls: { length: 3 } });
      expect(quiet.stdout).toContain('::warning::');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('judges the whole lists on develop, the touched rows of a pull request, and nothing on staging and main', () => {
    const jobs = readWorkflow('wallet-api-ci.yml').jobs as Record<string, Mapping>;
    const judges = Object.keys(jobs).filter((id) => JSON.stringify(jobs[id]).includes('/check.js'));
    expect(judges).toEqual(['lists']);
    const step = stepsOf(jobs.lists).find(({ id }) => id === 'lists');
    const run = String(step?.run);
    const dir = mkdtempSync(join(tmpdir(), 'light-lists-'));
    try {
      const log = join(dir, 'calls');
      const output = join(dir, 'output');
      // `node` ends with CODE for the list RED names
      const stub = '#!/bin/bash\necho "${0##*/} $*" >> "$CALLS"\n';
      writeFileSync(join(dir, 'git'), stub);
      writeFileSync(join(dir, 'node'), `${stub}case "$1" in "$RED") exit "$CODE" ;; esac\n`);
      for (const name of ['git', 'node']) chmodSync(join(dir, name), 0o755);
      const judge = (ref: string, red = 'none', code = 1) => {
        for (const file of [log, output]) rmSync(file, { force: true });
        const { status } = spawnSync('bash', ['-e', '-c', run], {
          env: {
            PATH: `${dir}:${process.env.PATH ?? ''}`,
            CALLS: log,
            CODE: String(code),
            GITHUB_OUTPUT: output,
            GITHUB_REF: ref,
            RED: red,
          },
        });
        const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
        return { status, calls, rows: readFileSync(output, 'utf8').trim().replace('heavy_rows=', '') };
      };
      const lists = ['scripts/response-times/check.js', 'scripts/heavy-runs/check.js'];
      const whole = lists.map((script) => `node ${script}`);
      const touched = [
        'git fetch --quiet --no-tags --unshallow origin refs/heads/feature +refs/heads/develop:refs/remotes/origin/develop',
        ...lists.map((script) => `node ${script} --base origin/develop`),
      ];
      const [times, heavy] = lists;
      expect(judge('refs/heads/develop')).toEqual({ status: 0, calls: whole, rows: 'none' });
      expect(judge('refs/heads/feature')).toEqual({ status: 0, calls: touched, rows: 'success' });
      // on develop one red list is enough, and the other one is judged all the same
      for (const red of lists) {
        expect(judge('refs/heads/develop', red)).toEqual({ status: 1, calls: whole, rows: 'none' });
      }
      // on a pull request the response times fail the job; a due or red heavy run is only the verdict of the next step
      expect(judge('refs/heads/feature', times)).toEqual({ status: 1, calls: touched, rows: 'success' });
      expect(judge('refs/heads/feature', heavy)).toEqual({ status: 0, calls: touched, rows: 'failure' });
      // a list that cannot be judged fails the job everywhere
      for (const red of lists) {
        expect(judge('refs/heads/develop', red, 2).status).toBe(1);
        expect(judge('refs/heads/feature', red, 2).status).toBe(1);
      }
      for (const branch of ['staging', 'main']) {
        expect(judge(`refs/heads/${branch}`)).toEqual({ status: 0, calls: [], rows: 'none' });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('posts the verdict on the heavy rows under the name the Hub reads, or fails (run by bash with a stand-in gh)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'light-rows-'));
    try {
      const log = join(dir, 'calls');
      writeFileSync(
        join(dir, 'gh'),
        '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CALLS"\n[ "$(wc -l < "$CALLS")" -gt "$FAILS" ]\n',
      );
      writeFileSync(join(dir, 'sleep'), '#!/bin/bash\n');
      for (const name of ['gh', 'sleep']) chmodSync(join(dir, name), 0o755);
      const sha = 'a'.repeat(40);
      const post = (rows: string, fails = 0) => {
        rmSync(log, { force: true });
        const { status } = spawnSync('bash', ['-e', '-c', HEAVY_ROWS_STEP.run], {
          env: {
            PATH: `${dir}:${process.env.PATH ?? ''}`,
            CALLS: log,
            FAILS: String(fails),
            CONTEXT: HEAVY_ROWS_CONTEXT,
            ROWS: rows,
            SHA: sha,
            GITHUB_REPOSITORY: REPO,
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_RUN_ID: '5',
          },
        });
        return { status, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
      };
      for (const state of ['success', 'failure']) {
        const { status, calls } = post(state);
        expect({ status, count: calls.length }).toEqual({ status: 0, count: 1 });
        expect(calls[0]).toContain(`repos/${REPO}/statuses/${sha} -f state=${state} -f context=heavy test rows -f `);
        // GitHub refuses a description above 140 characters
        const description = / -f description=(.*) -f target_url=/.exec(calls[0])?.[1] ?? '';
        expect(description.length).toBeGreaterThan(0);
        expect(description.length).toBeLessThanOrEqual(140);
      }
      // develop, staging and main: no status of a pull request; no verdict at all fails the job
      expect(post('none')).toEqual({ status: 0, calls: [] });
      for (const rows of ['', 'unjudged']) expect(post(rows)).toEqual({ status: 1, calls: [] });
      // three tries; the Hub takes a missing status as green, so one that is not posted fails the job
      expect(post('failure', 2)).toMatchObject({ status: 0, calls: { length: 3 } });
      expect(post('failure', 3)).toMatchObject({ status: 1, calls: { length: 3 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    expect(moved.stdout).toContain(
      "::error::The branch moved after the gate's check; the new head needs its own dispatch.",
    );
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

  it('o) keeps the retired gate, guard and event signal gone, and no workflow follows their runs', () => {
    for (const retired of RETIRED_WORKFLOWS)
      expect({ retired, present: workflowFiles().includes(retired) }).toEqual({
        retired,
        present: false,
      });
    for (const [file, name] of [
      ['release-pr-status.yml', 'a38 pr event'],
      ['release-pr-status.yml', 'dfx pr guard'],
      ['release-pr-status.yml', 'CI after Review 1'],
    ]) {
      const workflow = readWorkflow(file);
      const run = (workflow.on as Mapping).workflow_run as Mapping;
      run.workflows = [...(run.workflows as string[]), name];
      expect({ file, problems: startRuleProblems(file, workflow) }).toEqual({
        file,
        problems: [`o) workflow_run follows the retired workflow ${name}`],
      });
    }
    // the light workflow keeps workflow_dispatch with the input head the Hub sends after Review 1
    const noHead = readWorkflow('wallet-api-ci.yml');
    delete (((noHead.on as Mapping).workflow_dispatch as Mapping).inputs as Mapping).head;
    expect(startRuleProblems('wallet-api-ci.yml', noHead)).toContain(
      'c) workflow_dispatch lacks exactly the inputs pr, head',
    );
  });

  it('G) pins every stable control workflow as a whole file by its normalised content hash', () => {
    for (const [file, hash] of Object.entries(STABLE_CONTROL_HASHES)) {
      expect({ file, hash: workflowHash(readWorkflow(file)) }).toEqual({ file, hash });
    }
    // comments and key order are no content
    const text = readFileSync(join(workflowDir, 'release-pr-status.yml'), 'utf8');
    expect(workflowHash(parse(`# a new comment\n${text}`))).toBe(STABLE_CONTROL_HASHES['release-pr-status.yml']);
    // every change of content is caught: one mutation per pinned file
    const mutations: [string, (workflow: Mapping) => void][] = [
      ['cancel-light-wallet-api-ci.yml', (w) => ((w.jobs as Record<string, Mapping>).cancel.if = true)],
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
    const author = readWorkflow('release-pr-author.yml');
    (author.jobs as Record<string, Mapping>).signal.if = `\${{ ${RELEASE_PR_IF} && '}}' == '}}' }}`;
    expect(startRuleProblems('release-pr-author.yml', author)).toContain(
      'j) job signal can take a runner on pull_request before Review 1',
    );
    // the raw check alone, with the normalised comparison satisfied
    const statusIf = `\${{ ${STATUS_JOB_IF} }}`;
    expect(rawConditionAllowed(statusIf)).toBe(true);
    expect(rawConditionAllowed(`${statusIf} && \${{ true }}`)).toBe(false);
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
      ['release-gate-main.yml', 'check_suite', { types: ['completed'] }],
      // nothing but its pull request starts the release gate
      ['release-gate-main.yml', 'schedule', [{ cron: '*/10 * * * *' }]],
      ['release-gate-main.yml', 'workflow_run', { workflows: ['Wallet API CI'], types: ['completed'] }],
      ['release-gate-main.yml', 'issue_comment', { types: ['created'] }],
      ['release-gate-main.yml', 'workflow_dispatch', null],
      ['release-pr-status.yml', 'check_run', { types: ['completed'] }],
      ['wallet-api-ci.yml', 'merge_group', null],
      ['ensure-branches.yml', 'repository_dispatch', null],
      ['wallet-api-prd.yml', 'pull_request_target', null],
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
        'release-pr-status.yml',
        (on) =>
          ((on.workflow_run as Mapping).workflows = ['Release PR author', 'Release source branch', 'a38 pr event']),
        'workflow_run',
      ],
      ['release-pr-status.yml', (on) => ((on.schedule as Mapping[])[0].cron = '* * * * *'), 'schedule'],
      ['release-gate-main.yml', (on) => ((on.pull_request as Mapping).types = ['opened']), 'pull_request'],
      ['release-pr-author.yml', (on) => delete (on.pull_request as Mapping).branches, 'pull_request'],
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
      ['release-gate-main.yml', 'verdict'],
    ]) {
      for (const name of [
        ...RELEASE_STATUS_NAMES,
        'release source branch',
        'RELEASE GATE',
        'Release Gate / Heavy Test Runs',
      ]) {
        const workflow = readWorkflow(file);
        (workflow.jobs as Record<string, Mapping>)[id].name = name;
        expect(startRuleProblems(file, workflow)).toEqual([`l) job ${id} carries the required status name ${name}`]);
      }
    }
  });

  it('a) and h) refuse a heavy check in the CI, whatever starts it', () => {
    // the removed suites stay gone
    expect(workflowFiles().filter((file) => /heavy|e2e/.test(file))).toEqual([]);
    const steps = [{ run: 'npm run test:sync' }];
    const heavyJob =
      'is no light, control, canceller or deploy job; a heavy check runs only outside the CI, also not by hand';
    // a workflow of its own, by hand, for another workflow or for a branch
    for (const on of ['workflow_dispatch', 'workflow_call', 'push', 'schedule']) {
      const suite = { 'runs-on': 'ubuntu-latest', services: { postgres: { image: 'postgres:16' } }, steps };
      const problems = startRuleProblems('wallet-api-heavy.yml', { on, jobs: { suite } });
      expect({ on, problems }).toEqual({
        on,
        problems: expect.arrayContaining([
          `a) job suite ${heavyJob}`,
          'h) job suite has services',
          'h) job suite runs a heavy suite',
        ]),
      });
      expect(triggerProblems('wallet-api-heavy.yml', { on, jobs: { suite } })).toEqual([
        'm) wallet-api-heavy.yml has no pinned trigger set',
      ]);
    }
    // the full-stack E2E of the app as a called workflow
    const uses = 'DFXswiss/app/.github/workflows/full-stack-e2e.yml@develop';
    expect(startRuleProblems('e2e.yml', { on: 'workflow_dispatch', jobs: { e2e: { uses } } })).toEqual([
      `a) job e2e ${heavyJob}`,
      'h) job e2e calls the heavy workflow',
    ]);
    // one more job in a listed workflow, also when only a dispatch starts it
    const deploy = readWorkflow('wallet-api-dev.yml');
    (deploy.jobs as Record<string, Mapping>).e2e = { if: "github.event_name == 'workflow_dispatch'", steps: [] };
    expect(startRuleProblems('wallet-api-dev.yml', deploy)).toEqual([`a) job e2e ${heavyJob}`]);
    // a step of a listed job: the tool of the heavy runs, or a suite
    for (const run of [
      "node scripts/heavy-runs/run.js 'waystone'",
      'npm run check:architecture',
      'npx jest -c jest.spark.config.js',
    ]) {
      const light = readWorkflow('wallet-api-ci.yml');
      ((light.jobs as Record<string, Mapping>).test.steps as Mapping[]).push({ run });
      expect({ run, problems: startRuleProblems('wallet-api-ci.yml', light) }).toEqual({
        run,
        problems: ['h) job test runs a heavy suite'],
      });
    }
    // what the light jobs reach through npm starts none either; the checks of the rows are no heavy run
    for (const name of ['format:check', 'lint', 'build', 'test', 'pretest', 'posttest', 'prebuild', 'postinstall']) {
      expect({ name, heavy: PACKAGE_SUITES.heavy.has(name) }).toEqual({ name, heavy: false });
    }
    for (const run of ['node scripts/heavy-runs/check.js', 'node scripts/heavy-runs/app-e2e.js --root app']) {
      expect({ run, heavy: runsHeavySuite(run, PACKAGE_SUITES) }).toEqual({ run, heavy: false });
    }
  });

  it('h) judges a script of package.json by what it runs, however its call is written', () => {
    const heavy = [
      'check:architecture',
      'test:sync',
      'test:spark',
      'test:spark-contract',
      'test:sync:regtest',
      'regtest:up',
      'regtest:down',
      'lnurl:up',
      'lnurl:down',
    ];
    expect([...PACKAGE_SUITES.heavy].sort()).toEqual([...heavy].sort());
    for (const name of Object.keys(PACKAGE_SUITES.scripts)) {
      for (const run of [
        `npm run ${name}`,
        `npm run '${name}'`,
        `npm run-script "${name}"`,
        `npm rum ${name}`,
        `npm urn ${name}`,
        `npm --silent run -s ${name}`,
        `npm run -s ${name}`,
        `npm run --silent '${name}'`,
        `npm run --if-present -s ${name}`,
        `npm run --loglevel=error ${name}`,
        `npm run --loglevel error -w api ${name}`,
        `npm run -- ${name}`,
        `npm run \\\n  ${name}`,
        `pnpm ${name}`,
        `pnpm run ${name}`,
        `corepack pnpm@9 run '${name}'`,
        `yarn "${name}"`,
        `yarn run ${name}`,
        `bun run ${name}`,
        `node --run ${name}`,
        `node --run=${name}`,
        `bash -c "npm run ${name}"`,
        `cd api && npm run ${name}`,
      ]) {
        const light = readWorkflow('wallet-api-ci.yml');
        ((light.jobs as Record<string, Mapping>).test.steps as Mapping[]).push({ run });
        const problems = heavy.includes(name) ? ['h) job test runs a heavy suite'] : [];
        expect({ run, problems: startRuleProblems('wallet-api-ci.yml', light) }).toEqual({ run, problems });
      }
    }
  });

  it('h) refuses every heavy jest configuration as a step of a listed job, however it is given', () => {
    // every configuration beside the light one, so a new one is heavy as well
    const configs = readdirSync(join(__dirname, '..')).filter((file) => /^jest\..*config\.\w+$/.test(file));
    expect(configs).toEqual(
      expect.arrayContaining([
        'jest.architecture.config.js',
        'jest.config.js',
        'jest.contract.config.js',
        'jest.regtest.config.js',
        'jest.spark.config.js',
        'jest.sync.config.js',
      ]),
    );
    for (const config of configs) {
      for (const run of [
        `npx jest -c ${config}`,
        `npx jest -c=${config}`,
        `npx jest -c${config}`,
        `npx jest --config ${config}`,
        `npx jest --config=${config}`,
        `npx jest --config '${config}' --runInBand`,
        `npx jest --config="./${config}"`,
        `npx jest \\\n  -c ${config}`,
        `node node_modules/.bin/jest -c ${config}`,
      ]) {
        const light = readWorkflow('wallet-api-ci.yml');
        ((light.jobs as Record<string, Mapping>).test.steps as Mapping[]).push({ run });
        const problems = config === 'jest.config.js' ? [] : ['h) job test runs a heavy suite'];
        expect({ run, problems: startRuleProblems('wallet-api-ci.yml', light) }).toEqual({ run, problems });
      }
    }
  });

  it('h) finds a script that starts a heavy one, and a name only a variable gives', () => {
    const suites = suitesOf({
      specs: 'jest -c jest.sync.config.js',
      everything: 'npm run build && pnpm "specs"',
      build: 'nest build',
      prepack: 'yarn specs',
      pack: 'nest build',
      ship: 'nest build',
      postship: 'node scripts/heavy-runs/run.js waystone',
      database: 'docker compose up -d postgres',
      'loop:a': 'npm run loop:b',
      'loop:b': 'npm run loop:a; npm run specs',
      ping: 'npm run pong',
      pong: 'npm run ping',
      restart: 'npm run specs',
      test: 'jest',
      'specs:docs': 'node docs.js',
    });
    expect([...suites.heavy].sort()).toEqual(
      ['specs', 'everything', 'prepack', 'pack', 'ship', 'postship', 'database', 'loop:a', 'loop:b', 'restart'].sort(),
    );
    const refused = [
      "npm run spe'cs'",
      String.raw`"npm" run sp\ecs`,
      'npm run sp\\\necs',
      'npm run -- specs',
      'npm run -s specs extra',
      'npm --workspace api run specs',
      'npm run specs,',
      'npm restart',
      '/usr/local/bin/npm run specs',
      'pnpm --filter "$PACKAGE" specs',
      'yarn workspace api specs',
      'yarn workspaces foreach -A run specs',
      'node --no-warnings --run specs',
      "exec('npm', ['run', 'specs'])",
      // a variable that can give a heavy name
      'npm run $SUITE',
      'npm run "${{ matrix.suite }}"',
      'npm run -s "$SUITE"',
      'npm run $(cat suite)',
      'npm run `cat suite`',
      'npm run "`cat suite`" -- test/a.db-spec.ts',
      'npm run spec`cat suite`',
      'npm `cat command`',
      'echo `npm run specs`',
      'npm run -s "$SUITE" -- test/a.db-spec.ts',
      'npm run -s "$SUITE" build',
      'npm run -s `cat suite` -- test/a.db-spec.ts',
      'npm run --prefix "$DIR" -s "$SUITE" -- test/a.db-spec.ts',
      'pnpm --silent "$SUITE" test/a.db-spec.ts',
      'npm run spec$X',
      'npm run specs:$X',
      'npm $COMMAND',
      'pnpm $SUITE',
      'node --run "$SUITE"',
      // jest and the tool of the heavy runs without a script
      'npx jest -c "jest.spark.config.js"',
      'npx jest --config=./jest.contract.config.js',
      'npx jest -c jest.$SUITE.config.js',
      'npx jest --config "$CONFIG"',
      'npx jest --config=$CONFIG',
      'npx jest -c $CONFIG',
      'npx jest -c=$CONFIG',
      'npx jest -c$CONFIG',
      'npx jest -c"${CONFIG}" --runInBand',
      'npx jest -ic$CONFIG',
      'npx jest -c `cat config`',
      "node './scripts/heavy-runs/run.js' waystone",
      'node scripts/heavy-runs/run waystone',
      'cd scripts/heavy-runs && node run.js waystone',
      'cd scripts/heavy-runs && node --no-warnings "$PWD/run.js" waystone',
      'node scripts/heavy-runs/./run.js waystone',
      'node scripts//heavy-runs//run.js waystone',
      'node "scripts/heavy-runs/../heavy-runs/x/../run.js" waystone',
    ];
    for (const run of refused) {
      expect({ run, heavy: runsHeavySuite(run, suites) }).toEqual({ run, heavy: true });
    }
    const allowed = [
      'npm ci --no-audit --no-fund',
      'npm --prefix "$DIR" ci',
      'npm test',
      'npm t',
      'npm test -- specs',
      'npm run build',
      'npm run "build"',
      'npm run ping',
      'npm run specs:docs',
      'npm run specs2',
      'npm run unknown',
      'npm run build -- specs',
      'npm run build$X',
      'npm run --prefix "$DIR" build',
      'npm specs',
      'npm run',
      'yarn',
      'yarn build',
      'pnpm --filter "$PACKAGE" build',
      'yarn workspace "$PACKAGE" build',
      'npm --prefix `pwd` ci',
      'echo `npm run build`',
      'pnpm install',
      'node specs',
      'node --run build',
      'node build.js --run specs',
      'echo specs',
      'npx jest --config jest.config.js',
      'npx jest -c jest.config.js "$FILE"',
      'npx jest --ci -i "$FILE"',
      'npx jest test/a.spec.ts',
      'node scripts/heavy-runs/check.js --base "$BASE"',
      'cd scripts/heavy-runs && node check.js',
      'node scripts/heavy-runs/./check.js',
    ];
    for (const run of allowed) {
      expect({ run, heavy: runsHeavySuite(run, suites) }).toEqual({ run, heavy: false });
    }
    // `npm test` and its short names are heavy as soon as the script is
    const tests = suitesOf({ test: 'jest -c jest.sync.config.js' });
    for (const run of ['npm test', 'npm t', 'npm tst', 'npm it', 'npm cit', 'pnpm test', 'yarn test']) {
      expect({ run, heavy: runsHeavySuite(run, tests) }).toEqual({ run, heavy: true });
    }
  });

  it('h) reads the options of npm and node with their values, and an expression as one word', () => {
    const own = 'scripts/heavy-runs';
    const workspace = '${{ github.workspace }}';
    for (const [run, isHeavy, directory] of [
      // npm: a variable is the value of an option that takes one, and else can be the name
      ['npm --cache "$RUNNER_TEMP/npm" ci', false],
      ['npm --userconfig "$NPMRC" run build', false],
      ['npm run -w "$PACKAGE" build', false],
      ['npm --userconfig "$NPMRC" run test:sync', true],
      ['npm run --cache "$DIR" "$SUITE" -- test/a.db-spec.ts', true],
      ['npm run --if-present "$SUITE" build', true],
      // node: a syntax check runs nothing
      ['node --check run.js', false, own],
      ['node -r dotenv/config -c run.js', false, own],
      ['node --check scripts/heavy-runs/run.js', false],
      ['node --check run.js && node run.js waystone', true, own],
      ['node --check -r ./run.js', true, own],
      ['npx jest --env node -c jest.sync.config.js', true],
      // node: an option with a value of its own before the script
      ['node -r dotenv/config run.js waystone', true, own],
      ['node --env-file .env --no-warnings run.js waystone', true, own],
      ['cd scripts/heavy-runs && node --import ./a.mjs run.js waystone', true],
      ['pushd scripts/heavy-runs && node -r dotenv/config run.js waystone', true],
      ['node -r ./run.js check.js', true, own],
      ['node -r dotenv/config check.js', false, own],
      // an expression, in a command as in a directory
      [`npm --prefix "${workspace}" run test:sync`, true],
      [`npm --prefix "${workspace}" run build`, false],
      [`cd ${workspace}/scripts/heavy-runs && node run.js waystone`, true],
      [`node --env-file "${workspace}/.env" run.js waystone`, true, `${workspace}/${own}`],
      ["npm ci ${{ inputs.all && '&& npm run test:sync' }}", true],
    ] as [string, boolean, string?][]) {
      const heavy = runsHeavySuite(run, PACKAGE_SUITES, directory);
      expect({ run, directory, heavy }).toEqual({ run, directory, heavy: isHeavy });
    }
  });

  it('h) reads a command in the directory its step starts in', () => {
    const heavy = ['h) job test runs a heavy suite'];
    const own = 'scripts/heavy-runs';
    for (const [run, directories, problems] of [
      ['node run.js waystone', { step: own }, heavy],
      ['node ./run.js waystone', { step: `./${own}/` }, heavy],
      ['node run.js waystone', { step: 'scripts/./x/../heavy-runs' }, heavy],
      ['node run.js waystone', { step: '${{ github.workspace }}/scripts/heavy-runs' }, heavy],
      ['node ../run.js waystone', { step: `${own}/x` }, heavy],
      ['node heavy-runs/run.js waystone', { step: 'scripts' }, heavy],
      ['cd heavy-runs && node run.js waystone', { step: 'scripts' }, heavy],
      ['node run.js waystone', { job: own }, heavy],
      ['node run.js waystone', { workflow: own }, heavy],
      // the nearest one counts
      ['node run.js', { step: 'scripts', job: own, workflow: own }, []],
      ['node run.js', { job: 'scripts', workflow: own }, []],
      ['node run.js', {}, []],
      ['node check.js', { step: own }, []],
      ['npm run build', { step: own }, []],
    ] as [string, { step?: string; job?: string; workflow?: string }, string[]][]) {
      const light = readWorkflow('wallet-api-ci.yml');
      const { test } = light.jobs as Record<string, Mapping>;
      const defaults = (directory?: string) => directory && { run: { 'working-directory': directory } };
      light.defaults = defaults(directories.workflow);
      test.defaults = defaults(directories.job);
      (test.steps as Mapping[]).push({ run, 'working-directory': directories.step });
      const found = startRuleProblems('wallet-api-ci.yml', light);
      expect({ run, directories, found }).toEqual({ run, directories, found: problems });
    }
  });

  it('h) reads the command a step hands to an action', () => {
    for (const input of ['script', 'command']) {
      for (const [command, problems] of [
        ["await exec.exec('npm', ['run', 'test:sync']);", ['h) job promote runs a heavy suite']],
        ['npm run build', []],
      ] as [string, string[]][]) {
        const deploy = readWorkflow('wallet-api-dev.yml');
        const { steps } = (deploy.jobs as Record<string, Mapping>).promote;
        (steps as Mapping[]).push({ uses: 'some/action@0', with: { [input]: command } });
        expect(startRuleProblems('wallet-api-dev.yml', deploy)).toEqual(problems);
      }
    }
  });

  it('states in CONTRIBUTING.md that no heavy check runs in the CI', () => {
    const prose = readFileSync(join(__dirname, '..', 'CONTRIBUTING.md'), 'utf8').replace(/\s+/g, ' ');
    expect(prose).toContain(
      'A heavy check never runs in the CI: not for a pull request, not for a branch, not by itself and not by hand.',
    );
    expect(prose).not.toMatch(/gh workflow run (?:wallet-api-heavy|full-stack-e2e)/);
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
    // the label ci is no condition on a draft, and no reversed order needs a remedy
    expect(prose).not.toMatch(/set the label `ci` first|In the reverse order|a draft also needs the label/);
    // fork pull requests: never run a fork's workflows here
    expect(prose).toContain(
      "Never push a fork's head to a branch of this repository and dispatch it: its workflows and scripts would run " +
        "with this repository's token and secrets.",
    );
    expect(prose).not.toMatch(/pushing the reviewed head|fork's branch pushed to this repository/);
    // no comment starts a run
    expect(prose).toContain('### No run on a comment');
    // a non-release pull request into staging or main has no window to pass on skipped runs
    expect(prose).toContain('There is no window in which such a pull request passes.');
    // old branches: nothing dispatched, the remedy
    expect(prose).toContain(
      'The remedy for every old branch is to merge `develop` into it once (it then carries the current workflows); ' +
        'whether its new head needs a new Review 1, the central rule decides (item 1).',
    );
    // point 1: the review process takes no runner here; the Hub judges A38
    expect(prose).toContain(
      'The review process itself takes no runner of this repository: the Hub of agent.dfx.swiss reads the review ' +
        'records and judges them with its check run `agent/approval`',
    );
    // where the workflows run from, and the release pull request exception
    expect(prose).toContain('### Where the workflows run from');
    expect(prose).toContain('runs from the default branch (`develop`)');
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
        'branch (the Hub dispatches nothing for it).',
    );
    expect(prose).toContain('GitHub compares concurrency group names without letter case');
    expect(prose).toContain('no branch may be a case variant of `develop`, `staging` or `main`');
    expect(prose).toContain('keyed by its number, `release-pr:<number>`, with a `:` separator');
    // the base the Hub dispatches for and the head check of a pull_request run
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
    // the race fails closed and its cost
    expect(prose).toContain(
      'The job never ends skipped there, because a skipped required check counts as passed: the race fails closed. It ' +
        'costs a few seconds of a runner, only in that race.',
    );
    expect(prose).not.toMatch(/every job is skipped|the dispatch skips it/);
    // CONTRIBUTOR comments are never called trusted; the write check is named, decided on `permission`
    expect(contributing).not.toMatch(/\btrusted (?:A38 comments|author|Review)/);
    // no later step after the failed head check
    expect(prose).toContain(
      'with a status function only exactly `success()` or a top-level conjunction that starts ' +
        'with `success() &&` (also `success() && (...)`) is allowed. Everything else is refused',
    );
    // case variants of the release branches, and which runs count for the merge
    expect(prose).toContain('A case-variant head costs only the seconds of the failing first steps.');
    expect(prose).toContain(
      'Such a run ends failed, and `release-pr-status.yml` follows only successful `pull_request` runs, so it starts ' +
        'no status run.',
    );
    expect(prose).toContain(
      'Check runs belong to the commit, not to the pull request: for an ordinary pull request only a run dispatched by ' +
        'the Hub or started by a person for that head counts',
    );
    expect(prose).not.toMatch(/required checks never arrive|cannot be merged/);
    // no comment and no light run starts a workflow of this repository: the Hub reads the records
    expect(prose).toContain('No workflow runs a job for a comment on a pull request, also not for a release record');
    expect(prose).toContain('The Hub of agent.dfx.swiss reads the records of the review process');
    // an inner `${{` or `}}` is refused
    expect(prose).toContain(
      'A condition that still holds `${{` or `}}` after removing one outer `${{ }}` around the whole value is refused in ' +
        'every case, also inside quotes',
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
    for (const retired of RETIRED_APP_LOGINS) expect(contributing).not.toContain(retired);
    // cancellers also on a closed pull request
    expect(prose).toContain('and on every closed pull request (`pull_request` with the type `closed`)');
    // the whole document: the release signals run only for the release pull requests
    const all = contributing.replace(/\s+/g, ' ');
    expect(all).toContain(
      '`release-pr-author.yml` and `release-source-branch.yml` run without permissions only for the release pull requests',
    );
    expect(all).toContain('An ordinary pull request has no signal run');
    expect(all).not.toMatch(/runs on every pull request event/);
    // who takes a pull request out of draft is defined in the A38 method alone; the settings are facts of this repository
    expect(all).toContain(
      'Who takes a pull request out of draft is defined in the A38 method, chapter ' +
        '[Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges).',
    );
    expect(all).toContain('`lifecycle.auto_ready` and `workflow_approval.enabled` are false.');
    expect(all).not.toMatch(/Draft and Ready are the author's|the author marks/);
    expect(all).not.toMatch(/Hub (?:leaves draft|sets Ready|has taken the pull request out of draft)|which sets Ready/);
    // who approves held runs until the Hub releases them (release_held_runs, ADR-871 phase 2)
    expect(prose).toContain(
      'Until the Hub releases held runs itself (`release_held_runs`, ADR-871 of DFXswiss/agent, phase 2), a maintainer ' +
        'with write access approves them ("Approve workflows to run"), for a fork\'s pull request only after its review ' +
        'records exist.',
    );
    // old branches: the Hub dispatches with the inputs pr and head only
    expect(prose).toContain(
      "whose `workflow_dispatch` has no inputs `pr` and `head`, so it cannot take the Hub's dispatch and carries no head " +
        'check.',
    );
    expect(prose).not.toMatch(/dispatches it without inputs/);
    // the retired gate and guard are named nowhere as running workflows
    expect(all).not.toMatch(/`ci-after-review-1\.yml` \(gate\)|`a38-guard\.yml` \(|gh workflow run ci-after-review-1/);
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
      'Marking a release pull request ready for review starts no light check; it starts only the ' +
        'signal jobs of `release-pr-author.yml` and `release-source-branch.yml` (their `ready_for_review` trigger, each ' +
        'job a few seconds, its exact first step "Check the release pull request" and an echo), whose completion starts ' +
        '`release-pr-status.yml` to read the new state at once.',
    );
    expect(contributing).not.toContain('marks the pull request ready for review, which starts no run');
    // the sentence holds: exactly these workflows have the trigger, and no light workflow has it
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
    // in progress, so no text may say that a deploy or serialized run is never cancelled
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
    expect(lightNames).toEqual(LIGHT_JOB_NAMES);
    const guard = JSON.parse(readFileSync(join(root, '.github', 'pr-guard.json'), 'utf8'));
    const required = guard.lifecycle.required_checks as Record<string, string[]>;
    expect(required).toEqual({ '.github/workflows/wallet-api-ci.yml': REQUIRED_CHECK_NAMES });
    expect(guard.lifecycle.required_workflows).toEqual(['.github/workflows/wallet-api-ci.yml']);
    // The Hub of agent.dfx.swiss dispatches exactly lifecycle.light_workflows after a defect-free Review 1 (the job of
    // the retired gate), with the inputs each declares among pr, head and base: the light workflow and no other
    expect(guard.lifecycle.light_workflows).toEqual(['.github/workflows/wallet-api-ci.yml']);
    const dispatch = triggersOf(ci).workflow_dispatch;
    const dispatchInputs = isMapping(dispatch) && isMapping(dispatch.inputs) ? Object.keys(dispatch.inputs) : [];
    expect(dispatchInputs.filter((name) => ['pr', 'head', 'base'].includes(name)).sort()).toEqual(['head', 'pr']);
    expect(readFileSync(join(root, 'CONTRIBUTING.md'), 'utf8').replace(/\s+/g, ' ')).toContain(
      'The Hub dispatches exactly the workflows that `lifecycle.light_workflows` of `.github/pr-guard.json` lists, `.github/workflows/wallet-api-ci.yml` and no other, and passes exactly the inputs each declares among `pr`, `head` and `base`.',
    );
    // the settings CONTRIBUTING.md names: no auto-ready, and no workflow approval with it
    expect(guard.lifecycle.enabled).toBe(true);
    expect(guard.lifecycle.auto_ready).toBe(false);
    expect(guard.workflow_approval.enabled).toBe(false);
    // every workflow is required or ignored by the lifecycle of the Hub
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
        // a closed pull request joins the group of its branch only when the Hub could have dispatched for it; any
        // other one is keyed by its number
        expect(reason).toContain(
          'on a closed pull request the Hub could have dispatched for (head in this repository, base develop, head ' +
            'no long-lived branch)',
        );
        expect(reason).toContain('any other closed pull request is keyed release-pr:<number>');
      }
    }
    // every job of every workflow is classified exactly once by the A38 manifest (docs/a38.md)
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

  it('a) refuses a job outside the allowlists', () => {
    const workflow = lightWorkflow();
    (workflow.jobs as Record<string, Mapping>).e2e = { if: LIGHT_JOB_IF, 'runs-on': 'ubuntu-latest', steps: [] };
    expect(startRuleProblems('wallet-api-ci.yml', workflow)).toEqual([
      'a) job e2e is no light, control, canceller or deploy job; a heavy check runs only outside the CI, also not by hand',
      'j) job e2e can take a runner on pull_request before Review 1',
    ]);
    expect(startRuleProblems('heavy.yml', { on: 'push', jobs: { suite: {} } })[0]).toMatch(/^a\) job suite/);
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

  it('d) refuses a light workflow whose newer commit does not cancel the older run', () => {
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
    // a control signal or a push-only workflow needs its exact group as well
    const signal = readWorkflow('release-pr-author.yml');
    signal.concurrency = { group: `${PR_GROUP}-\${{ github.run_id }}`, 'cancel-in-progress': true };
    expect(startRuleProblems('release-pr-author.yml', signal)).toEqual([
      `d) concurrency group is not exactly ${PR_GROUP}`,
    ]);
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

  it('h) refuses heavy work in any job', () => {
    const signal = readWorkflow('release-pr-author.yml');
    const event = (signal.jobs as Record<string, Mapping>).signal;
    event.services = { postgres: { image: 'postgres:16' } };
    event.container = 'node:24';
    event.steps = [{ run: 'npm ci && npm run test:sync' }];
    expect(startRuleProblems('release-pr-author.yml', signal)).toEqual([
      'h) job signal has services',
      'h) job signal has a container',
      'h) job signal runs a heavy suite',
      'i) control job signal runs npm',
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

  it('h) lets no workflow start a workflow, also not the light ones (the Hub of agent.dfx.swiss dispatches them)', () => {
    for (const run of [
      'gh workflow run wallet-api-ci.yml --ref feature -f pr=1 -f head=x',
      'gh workflow run wallet-api-heavy.yml --ref main',
    ]) {
      const status = readWorkflow('release-pr-status.yml');
      const job = (status.jobs as Record<string, Mapping>).status;
      job.steps = [...stepsOf(job), { run }];
      expect({ run, problems: startRuleProblems('release-pr-status.yml', status) }).toEqual({
        run,
        problems: ['h) job status starts a workflow'],
      });
    }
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
      const signal = readWorkflow('release-pr-author.yml');
      (signal.jobs as Record<string, Mapping>).signal.steps = [{ run: `echo x\n${run}` }];
      expect(startRuleProblems('release-pr-author.yml', signal)).toEqual([
        `i) control job signal runs ${run.split(' ')[0]}`,
      ]);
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

  it('j) refuses any workflow that can take a runner on a pull request event before Review 1', () => {
    // a new workflow on pull_request (codeql, a review bot, a notice) without a condition
    const bot = {
      on: { pull_request: { types: ['opened'] } },
      concurrency: { group: PR_GROUP, 'cancel-in-progress': true },
      jobs: { notice: { 'runs-on': 'ubuntu-latest' } },
    };
    expect(startRuleProblems('notice.yml', bot)).toEqual([
      'a) job notice is no light, control, canceller or deploy job; a heavy check runs only outside the CI, also not by hand',
      'j) pull_request is no allowed trigger here; it would start a run before Review 1',
      'j) pull_request does not name exactly the branches staging, main',
      'j) job notice can take a runner on pull_request before Review 1',
    ]);
    for (const event of ['pull_request_target', 'pull_request_review', 'pull_request_review_comment']) {
      const workflow = readWorkflow('release-pr-author.yml');
      (workflow.on as Mapping)[event] = { types: ['submitted'] };
      expect(startRuleProblems('release-pr-author.yml', workflow)).toContain(
        `j) ${event} is no allowed trigger here; it would start a run before Review 1`,
      );
    }
    // a skipped job takes no runner
    const quiet = readWorkflow('release-pr-author.yml');
    (quiet.jobs as Record<string, Mapping>).signal.if = false;
    expect(startRuleProblems('release-pr-author.yml', quiet)).toEqual([]);
    const loud = readWorkflow('release-pr-author.yml');
    delete (loud.jobs as Record<string, Mapping>).signal.if;
    expect(startRuleProblems('release-pr-author.yml', loud)).toEqual([
      'j) job signal can take a runner on pull_request before Review 1',
    ]);
    // a job on every comment, as the retired guard template had it
    const gate = readWorkflow('release-gate-main.yml');
    const template = "${{ !(github.event_name == 'issue_comment' && github.event.comment.user.type == 'Bot') }}";
    (gate.jobs as Record<string, Mapping>).verdict.if = template;
    expect(
      startRuleProblems('release-gate-main.yml', gate).filter((problem) => problem.startsWith('j) job verdict')),
    ).toHaveLength(1);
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
    const writer = readWorkflow(file);
    writer.permissions = { actions: 'write' };
    expect(startRuleProblems(file, writer)).toEqual(['k) canceller has permissions']);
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
  });

  it('k) cancels the light runs of a pull request when it closes, and nothing else', () => {
    const dispatched = (group: string, branch: string) =>
      interpolate(group, dispatchContext(branch, { pr: '9', head: 'a'.repeat(40) }));
    for (const [file, { group, targetGroup }] of Object.entries(CANCELLERS)) {
      // a same-repo branch: the group of its dispatched light run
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
    const status = readWorkflow('release-pr-status.yml');
    (status.jobs as Record<string, Mapping>).status.name = 'lint';
    expect(startRuleProblems('release-pr-status.yml', status)).toEqual([
      'l) job status carries the required check name lint',
    ]);
    const unnamed = {
      on: { push: { branches: ['main'] } },
      concurrency: { group: REF_GROUP, 'cancel-in-progress': true },
      jobs: { build: {} },
    };
    expect(startRuleProblems('ensure-branches.yml', unnamed)).toEqual([
      'a) job build is no light, control, canceller or deploy job; a heavy check runs only outside the CI, also not by hand',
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

describe('CI start rule: platform App logins', () => {
  it('lists no retired App login anywhere', () => {
    const files = [...workflowFiles().map((file) => join(workflowDir, file)), join(__dirname, '..', 'CONTRIBUTING.md')];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const retired of RETIRED_APP_LOGINS)
        expect({ file, listed: text.includes(retired) }).toEqual({ file, listed: false });
    }
    expect(PLATFORM_APPS).toEqual(['dfx-agent[bot]']);
  });
});
