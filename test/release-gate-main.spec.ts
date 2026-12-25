import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { parse } from 'yaml';
import {
  commentContext,
  dispatchContext,
  evaluate,
  interpolate,
  pullRequestContext,
  RELEASE_GATE_GROUP,
  RELEASE_GATE_JOB_IF,
  RELEASE_GATE_JUDGE_IF,
  RELEASE_GATE_PR_IF,
  RELEASE_RECORD_MARKER,
  RELEASE_STATUS_NAMES,
  REPO,
  REQUIRED_CHECK_NAMES,
  scheduleContext,
  workflowRunContext,
} from './workflow-ci-rule.fixtures';

// The release gate of main (stage 3, CONTRIBUTING.md "Test and review protocol"): release-gate-main.yml runs
// scripts/release-gate-main.sh, which posts one status per item ("release gate / <item>") and the overall status
// "release gate" on the head of every open pull request into main. This test pins the workflow, evaluates its
// conditions, and runs the script against recorded GitHub answers through a stand-in `gh` (needs bash and jq, as the
// GitHub runner has them). Each condition of the gate has a negative case (never success: pending while something is
// not started, running or not recorded yet, failure otherwise), and each check of the script a mutation: with the
// check removed, its negative case passes, so this test fails for every removed check.

type Mapping = Record<string, unknown>;

const root = join(__dirname, '..');
const workflowFile = join(root, '.github', 'workflows', 'release-gate-main.yml');
const scriptFile = join(root, 'scripts', 'release-gate-main.sh');
const readYaml = (file: string) => parse(readFileSync(file, 'utf8')) as Mapping;
const script = readFileSync(scriptFile, 'utf8');
const workflowText = readFileSync(workflowFile, 'utf8');
// the two recorder filters of the script: inside jq (so no stranger text leaves it) and in the shell
const LISTED_JQ = '      | select(listed)\n';
const RECORDER_SH = '      recorder "${login}" || continue\n';
// the value checks of a record: strings compared with ==, never jq's index (which matches subsequences of an array)
const KIND_JQ =
  '      | select((.kind | type) == "string" and (.kind == "release-review" or .kind == "cloudflare-security-review"))\n';
const RESULT_JQ = '      | select((.result | type) == "string" and (.result == "pass" or .result == "fail"))\n';
// the last filter of the runs of workflow_green (no run is dropped after it), and a run that ended cancelled or skipped
const RUNS_END_JQ = '      | select(.head_repository.full_name == $repo)]';
const DROP_ENDED = '(.status == "completed" and (.conclusion == "cancelled" or .conclusion == "skipped"))';
const withoutRecorderFilter = (text: string) => text.split(LISTED_JQ).join('').split(RECORDER_SH).join('');

const CONTEXT = 'release gate';
// the items, each its own status, and every context the gate posts (overall first)
const ITEMS = [
  'light checks',
  'heavy test runs',
  'Full-stack E2E',
  'release review',
  'Cloudflare security review',
  'response times',
];
const CONTEXTS = [CONTEXT, ...ITEMS.map((name) => `${CONTEXT} / ${name}`)];
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** The names of a bash array of the script, such as LIGHT_JOBS=('A' 'B'). */
function scriptArray(name: string): string[] {
  const match = new RegExp(`^${name}=\\(([^)]*)\\)$`, 'm').exec(script);
  if (!match) throw new Error(`no array ${name}`);
  return [...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

/** The names of the jobs of a workflow. */
function jobNames(file: string): string[] {
  const jobs = readYaml(join(root, '.github', 'workflows', file)).jobs as Record<string, Mapping>;
  return Object.values(jobs).map((job) => String(job.name));
}

describe('release gate of main: the workflow', () => {
  const workflow = readYaml(workflowFile);
  const jobs = workflow.jobs as Record<string, Mapping>;
  const judgeJob = jobs.judge;
  const verdictJob = jobs.verdict;
  const steps = judgeJob.steps as Mapping[];
  const verdictSteps = verdictJob.steps as Mapping[];

  it('runs from the default branch on the completions, record comments, a sweep and by hand', () => {
    expect(workflow.name).toBe('release gate');
    expect(workflow.on).toEqual({
      // the verdict run of the release pull request into main
      pull_request: { branches: ['staging', 'main'], types: ['opened', 'synchronize', 'reopened'] },
      workflow_run: {
        workflows: ['Wallet API CI', 'Release source branch'],
        types: ['completed'],
      },
      issue_comment: { types: ['created', 'edited', 'deleted'] },
      schedule: [{ cron: '*/10 * * * *' }],
      workflow_dispatch: null,
    });
    // the followed workflows exist under these names
    for (const [file, name] of [
      ['wallet-api-ci.yml', 'Wallet API CI'],
      ['release-source-branch.yml', 'Release source branch'],
    ]) {
      expect({ file, name: readYaml(join(root, '.github', 'workflows', file)).name }).toEqual({ file, name });
    }
  });

  it('posts statuses only from the shared job, and only the verdict job may write Actions (its own cancel)', () => {
    // no permission at the workflow level; each job names its own
    expect(workflow.permissions).toEqual({});
    expect(judgeJob.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
      statuses: 'write',
    });
    expect(verdictJob.permissions).toEqual({
      actions: 'write',
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(Object.keys(jobs).sort()).toEqual(['judge', 'verdict']);
    expect(workflow.concurrency).toEqual({ group: RELEASE_GATE_GROUP, 'cancel-in-progress': false });
    expect(judgeJob.if).toBe(RELEASE_GATE_JUDGE_IF);
    expect(verdictJob.if).toBe(RELEASE_GATE_PR_IF);
    expect(RELEASE_GATE_JOB_IF).toBe(`${RELEASE_GATE_PR_IF} || ${RELEASE_GATE_JUDGE_IF}`);
    // the shared judgement: 3 minutes, and at most 3 more waiting in its group (6 of the 10 allowed); the verdict run
    // never waits (a group per run) and lasts at most 6 minutes, the 300 s for its own cancel included
    expect(judgeJob['timeout-minutes']).toBe(3);
    expect(verdictJob['timeout-minutes']).toBe(6);
    expect(judgeJob.name).toBe('Judge pull requests into main');
    expect(verdictJob.name).toBe('Verdict of the release pull request');
  });

  it('names nothing after the protocol and gives no job the name of a status', () => {
    const names = [String(workflow.name), ...Object.values(jobs).map((job) => String(job.name)), ...CONTEXTS];
    for (const name of names) expect({ name, a38: /a38/i.test(name) }).toEqual({ name, a38: false });
    // a skipped job named like a required status would stand in for it
    for (const job of Object.values(jobs)) {
      expect(CONTEXTS.map((c) => c.toLowerCase())).not.toContain(String(job.name).toLowerCase());
    }
  });

  it('checks out only the default branch, without credentials, and runs the script of that branch', () => {
    for (const jobSteps of [steps, verdictSteps]) {
      expect(jobSteps).toHaveLength(2);
      expect(String(jobSteps[0].uses)).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
      // the default branch also on pull_request, where the checkout's default would be the pull request's merge commit
      expect(jobSteps[0].with).toEqual({
        ref: '${{ github.event.repository.default_branch }}',
        'persist-credentials': false,
      });
      expect(jobSteps[1].run).toBe('bash scripts/release-gate-main.sh');
      // who may record: only the repository variable, which only an admin can change
      expect((jobSteps[1].env as Mapping).RELEASE_RECORDERS).toBe('${{ vars.A38_RELEASE_RECORDERS }}');
      expect((jobSteps[1].env as Mapping).EVENT_NAME).toBe('${{ github.event_name }}');
    }
    expect(Object.keys(steps[1].env as Mapping).sort()).toEqual([
      'EVENT_NAME',
      'GH_TOKEN',
      'RELEASE_RECORDERS',
      'REPO',
      'RUN_URL',
    ]);
    expect(Object.keys(verdictSteps[1].env as Mapping).sort()).toEqual([
      'EVENT_NAME',
      'GH_TOKEN',
      'PR_BASE_REF',
      'PR_HEAD_REF',
      'PR_HEAD_REPO',
      'PR_HEAD_SHA',
      'PR_NUMBER',
      'RELEASE_RECORDERS',
      'REPO',
      'RUN_ID',
      'RUN_URL',
    ]);
    expect((verdictSteps[1].env as Mapping).PR_HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}');
    // the run that cancels itself is exactly this run
    expect((verdictSteps[1].env as Mapping).RUN_ID).toBe('${{ github.run_id }}');
    expect(existsSync(join(root, '.github', 'release-recorders.json'))).toBe(false);
  });

  it('starts nothing: no workflow, no heavy suite, no re-run; its only Actions write is the cancel of its own run', () => {
    const start =
      /\bgh\s+workflow\s+run\b|\bgh\s+run\s+rerun\b|\/dispatches\b|\/rerun|\bnpm\b|\bnpx\b|wallet-api-heavy\.ya?ml\s+--ref/;
    // The pending descriptions name the manual start for people as data: a line that only passes one quoted text to
    // `item ... pending` and runs nothing. The text runs to the end of the line and holds plain text and ${VAR}
    // expansions only (no $( ), no backtick, no second command), so the exempt line can never start anything. Exactly
    // two lines are such hints: the hint of the light checks and the E2E hint.
    const hint =
      /^\s*item "\$\{[A-Za-z0-9_]+\}" pending "not started(?: - start by hand)?: gh workflow run (?:[^"\\`$]|\$\{[A-Za-z0-9_]+\})*"$/;
    const codeOf = (text: string) =>
      text
        .split('\n')
        .filter((line) => !/^\s*#/.test(line) && !hint.test(line))
        .join('\n');
    expect(script.split('\n').filter((line) => hint.test(line))).toHaveLength(2);
    const code = codeOf(script);
    expect(start.test(code)).toBe(false);
    // a real start is still refused, also next to or inside a hint, or as a hint that is no pending description
    for (const line of [
      '  gh workflow run wallet-api-heavy.yml --ref staging',
      '  item "${E2E_ITEM}" pending "not started: gh workflow run x.yml"; gh workflow run y.yml',
      '  item "${E2E_ITEM}" pending "not started: gh workflow run $(gh workflow run y.yml)"',
      '  item "${E2E_ITEM}" pending "not started: gh workflow run `gh workflow run y.yml`"',
      '  item "${E2E_ITEM}" failure "not started: gh workflow run x.yml"',
      '  gh api -X POST "repos/${REPO}/actions/workflows/x.yml/dispatches"',
    ]) {
      expect({ line, refused: start.test(codeOf(`${script}\n${line}\n`)) }).toEqual({ line, refused: true });
    }
    // what the workflow runs
    expect([...steps, ...verdictSteps].some((step) => start.test(String(step.run ?? '')))).toBe(false);
    // every write: the statuses, and the cancel of this run (RUN_ID) only
    const writes = code.split('\n').filter((line) => /-X\s+(POST|PUT|PATCH|DELETE)/.test(line));
    expect(writes.map((line) => line.trim())).toEqual([
      'gh api -X POST "repos/${REPO}/statuses/${sha}" \\',
      'if ! gh api -X POST "repos/${REPO}/actions/runs/${RUN_ID}/cancel" > /dev/null; then',
    ]);
  });

  it('requires every light check by name and no run of a heavy suite', () => {
    expect(script).not.toContain('wallet-api-heavy');
    expect(script).toContain("RUNS_ITEM='heavy test runs'");
    expect(scriptArray('LIGHT_JOBS')).toEqual(jobNames('wallet-api-ci.yml'));
    expect(scriptArray('LIGHT_JOBS')).toEqual(REQUIRED_CHECK_NAMES);
    expect(scriptArray('KINDS')).toEqual(['release-review', 'cloudflare-security-review']);
    expect(script).toContain("E2E_WORKFLOW='full-stack-e2e.yml'");
    expect(script).toContain("CONTEXT='release gate'");
    expect(script).toContain("LIGHT_ITEM='light checks'");
    expect(script).toContain("E2E_ITEM='Full-stack E2E'");
    expect(scriptArray('KIND_ITEMS')).toEqual(['release review', 'Cloudflare security review']);
    expect(ITEMS).toEqual([
      'light checks',
      'heavy test runs',
      'Full-stack E2E',
      ...scriptArray('KIND_ITEMS'),
      'response times',
    ]);
    expect(script).toContain("TIMES_ITEM='response times'");
    // every context is a required release status name, so the start rule refuses a job of that name
    for (const context of CONTEXTS) expect(RELEASE_STATUS_NAMES).toContain(context);
    expect(script).toContain(`MARKER='${RELEASE_RECORD_MARKER}'`);
  });
});

describe('release gate of main: when its job runs', () => {
  const run = (context: Record<string, unknown>) => Boolean(evaluate(RELEASE_GATE_JOB_IF, context));
  // which job: the shared judgement never on a pull request event, the verdict only on the release pull request
  const judges = (context: Record<string, unknown>) => Boolean(evaluate(RELEASE_GATE_JUDGE_IF, context));
  const verdicts = (context: Record<string, unknown>) => Boolean(evaluate(RELEASE_GATE_PR_IF, context));
  const group = (context: Record<string, unknown>) => interpolate(RELEASE_GATE_GROUP, context);
  const record = `${RELEASE_RECORD_MARKER}{"kind":"release-review","head":"${HEAD}","result":"pass"} -->`;

  // a manual start on another ref (with a run id for its idle group)
  const dispatchOn = (ref: string) => {
    const context = dispatchContext(ref, {});
    (context.github as Mapping).run_id = 96;
    return context;
  };
  // an edit of a comment: the new body, and the old one in changes.body.from
  const edited = (body: string, from: string) => {
    const context = commentContext({ body });
    const event = (context.github as Mapping).event as Mapping;
    event.action = 'edited';
    event.changes = { body: { from } };
    return context;
  };

  const busy: [string, Record<string, unknown>][] = [
    ['the sweep', scheduleContext()],
    ['a manual start on the default branch', dispatchContext('develop', {})],
    ['an edit that removes a record', edited('withdrawn', `text\n${record}`)],
    ['an edit that adds a record', edited(record, 'text')],
    // the marker edited out, even a broken one: the tag alone in the old text re-judges
    ['an edit that removes a broken marker', edited('withdrawn', 'A38-RELEASE-RECORD:v1 {"kind":')],
    [
      'a heavy run on staging',
      workflowRunContext({ event: 'workflow_dispatch', conclusion: 'success', branch: 'staging' }),
    ],
    [
      'a failed run on staging',
      workflowRunContext({ event: 'workflow_dispatch', conclusion: 'failure', branch: 'staging' }),
    ],
    [
      'a release pull request run',
      workflowRunContext({ event: 'pull_request', conclusion: 'success', branch: 'staging' }),
    ],
    // a cancelled run now fails its item, so its completion re-judges at once
    ['a cancelled run', workflowRunContext({ event: 'workflow_dispatch', conclusion: 'cancelled', branch: 'staging' })],
    ['a record of a user on a pull request', commentContext({ body: `text\n${record}` })],
  ];
  const idle: [string, Record<string, unknown>][] = [
    // a start on another ref would run that ref's workflow file; the default branch's definition refuses it
    ['a manual start on a feature branch', dispatchOn('feature/x')],
    ['a manual start on staging', dispatchOn('staging')],
    ['an edit of a comment without a record', edited('looks better', 'looks good')],
    ['a skipped signal', workflowRunContext({ event: 'pull_request', conclusion: 'skipped', branch: 'staging' })],
    ['a run of a feature branch', workflowRunContext({ event: 'workflow_dispatch', conclusion: 'success' })],
    ['a run of develop', workflowRunContext({ event: 'push', conclusion: 'success', branch: 'develop' })],
    ['a comment without a record', commentContext({ body: 'looks good' })],
    ['a record of a bot', commentContext({ body: record, userType: 'Bot', login: 'github-actions[bot]' })],
    ['a record on an issue', commentContext({ body: record, onPullRequest: false })],
  ];

  it('runs for the sweep, a manual start, a finished run on staging and a record comment of a user', () => {
    for (const [name, context] of busy) {
      expect({
        name,
        run: run(context),
        group: group(context),
        judges: judges(context),
        verdicts: verdicts(context),
      }).toEqual({
        name,
        run: true,
        group: 'release-gate-main',
        judges: true,
        verdicts: false,
      });
    }
  });

  // a pull_request event (with a run id for an idle group)
  const prEvent = (pr: Parameters<typeof pullRequestContext>[0]) => {
    const context = pullRequestContext(pr);
    (context.github as Mapping).run_id = 95;
    return context;
  };

  it('runs the verdict run for the release pull request into main, in a group of that run, so it never waits', () => {
    // any author: a person's pull request from staging gets a real verdict as well
    for (const author of ['github-actions[bot]', 'someone']) {
      const context = prEvent({ number: 125, head: 'staging', base: 'main', author });
      expect({
        author,
        run: run(context),
        group: group(context),
        judges: judges(context),
        verdicts: verdicts(context),
      }).toEqual({
        author,
        run: true,
        group: 'release-gate-main-pr-125-95',
        judges: false,
        verdicts: true,
      });
    }
  });

  it('takes no runner for any other pull request before Review 1', () => {
    for (const [name, pr] of [
      ['develop -> staging', { head: 'develop', base: 'staging' }],
      ['a feature branch into main', { head: 'feature/x', base: 'main' }],
      ['develop into main', { head: 'develop', base: 'main' }],
      ['staging of a fork into main', { head: 'staging', base: 'main', headRepo: 'someone/wallet-api' }],
      ['a deleted head repository', { head: 'staging', base: 'main', headRepo: null }],
    ] as [string, Parameters<typeof pullRequestContext>[0]][]) {
      const context = prEvent(pr);
      expect({
        name,
        run: run(context),
        group: group(context),
        judges: judges(context),
        verdicts: verdicts(context),
      }).toEqual({
        name,
        run: false,
        group: 'release-gate-main-idle-95',
        judges: false,
        verdicts: false,
      });
    }
  });

  it('takes no runner and joins no shared group for anything else', () => {
    for (const [name, context] of idle) {
      const github = context.github as Mapping;
      expect({
        name,
        run: run(context),
        group: group(context),
        judges: judges(context),
        verdicts: verdicts(context),
      }).toEqual({
        name,
        run: false,
        group: `release-gate-main-idle-${String(github.run_id)}`,
        judges: false,
        verdicts: false,
      });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The script against a stand-in gh.

const tools = ['bash', 'jq'].every((tool) => spawnSync(tool, ['--version']).status === 0);
const describeScript = tools || process.env.CI ? describe : describe.skip;

const fakeGh = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'echo "gh $*" >> "${STUB_DIR}/calls"',
  '[ "$1" = "api" ] || { echo "unexpected gh $*" >&2; exit 2; }',
  'path=""; post=""',
  'for arg in "$@"; do case "${arg}" in repos/*) path="${arg}" ;; POST) post=1 ;; esac; done',
  'answer() { if [ -f "${STUB_DIR}/$1" ]; then cat "${STUB_DIR}/$1"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi; }',
  'if [ -n "${post}" ]; then',
  '  shift; printf "%s\\n" "$*" >> "${STUB_DIR}/posted"; exit 0',
  'fi',
  'case "${path}" in',
  // the repository and any file on any ref: a recorder file, if a case offers one (it must never count)
  '  repos/DFXswiss/wallet-api) answer repo.json ;;',
  '  repos/*/contents/*) answer recorder-file.raw ;;',
  '  repos/DFXswiss/wallet-api/tarball/*) answer head.tgz ;;',
  // the app's full-stack E2E runs, and the raw log of a job
  '  repos/DFXswiss/app/actions/workflows/full-stack-e2e.yml/runs*) answer app-runs.json ;;',
  // the compare of a run's commit with its branch: compare-<commit>.json; none: 404
  '  repos/DFXswiss/app/compare/*) c="${path#*/compare/}"; answer "compare-${c%%...*}.json" ;;',
  '  repos/DFXswiss/app/actions/jobs/*/logs) id="${path%/logs}"; answer "log-${id##*/}.txt" ;;',
  '  repos/*/pulls*) answer pulls.json ;;',
  '  repos/*/actions/workflows/wallet-api-ci.yml/runs*) answer light-runs.json ;;',
  '  repos/*/actions/runs/*/jobs*) id="${path#*/actions/runs/}"; answer "jobs-${id%%/*}.json" ;;',
  '  repos/*/commits/*/status*) answer status.json ;;',
  '  repos/*/commits/*) answer commit.json ;;',
  '  repos/*/issues/*/comments*) answer comments.json ;;',
  // the permission of a login; an error file: that error on stderr and exit 1; no file: gh's exact 404
  '  repos/*/collaborators/*/permission) login="${path#*/collaborators/}"; login="${login%/permission}"',
  '    if [ -f "${STUB_DIR}/permission-error-${login}.txt" ]; then cat "${STUB_DIR}/permission-error-${login}.txt" >&2; exit 1; fi',
  '    answer "permission-${login}.json" ;;',
  '  *) echo "unexpected api $*" >&2; exit 2 ;;',
  'esac',
].join('\n');

/** An archive as GitHub answers it: the files below one directory. `links` are symbolic links (path -> target). */
function archive(files: Record<string, string>, links: Record<string, string> = {}): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'release-gate-archive-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, 'head', name)), { recursive: true });
      writeFileSync(join(dir, 'head', name), text);
    }
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(dir, 'head', name));
    return spawnSync('tar', ['-cz', '-C', dir, 'head']).stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// A head with one endpoint and the five routes of the API documentation.
const HEAD_ROUTES = ['', '-json', '-yaml', '/docs/swagger-ui-init.js', '/swagger-ui-init.js'].map(
  (suffix) => `GET /v1/docs${suffix}`,
);
const HEAD_FILES = {
  'src/app-setup.ts': `app.setGlobalPrefix('v1'); SwaggerModule.setup('v1/docs', app, document);`,
  'src/a.controller.ts': `@Controller('a') class A { @Get() a() {} }`,
  'docs/response-times.csv': 'endpoint,duration_ms,measured_at,ignored_until\n',
  'test/a.db-spec.ts': '',
  'test/heavy-runs.json': JSON.stringify({
    heavy: '-spec\\.ts$',
    central: [],
    runs: [{ name: 'a', paths: ['test/a.db-spec.ts'], command: 'true', needs: 'nothing', code: ['src'] }],
  }),
  'docs/test-results.csv': 'test,last_run,duration_seconds,cpu_cores,result,ignored_until\n',
};
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
/** The list of the heavy test runs with one run, that ended `hours` ago with `result`. */
const runsList = (hours: number, result = 'pass', until = '') => ({
  'docs/test-results.csv': `${HEAD_FILES['docs/test-results.csv']}a,${hoursAgo(hours).slice(0, 19)}Z,1.0,1,${result},${until}\n`,
});
/** The head whose endpoint `GET /v1/a` has `row`; the documentation was measured just now, the heavy run is green. */
function headWith(row: string, files: Record<string, string> = runsList(1)): Buffer {
  const now = new Date().toISOString();
  const rows = [...HEAD_ROUTES.map((route) => `${route},1.0,${now},`), `GET /v1/a,${row},`];
  const csv = `${HEAD_FILES['docs/response-times.csv']}${rows.join('\n')}\n`;
  return archive({ ...HEAD_FILES, 'docs/response-times.csv': csv, ...files });
}
const NO_RUN = { 'docs/test-results.csv': `${HEAD_FILES['docs/test-results.csv']}a,0,0,0,,\n` };
const ANY_HEAD = archive(HEAD_FILES);
// The checks of the two lists have tests of their own (scripts/response-times/check.test.js and
// scripts/heavy-runs/check.test.js): where a case is about another item, this stand-in answers for them at once.
const fakeNode = [
  '#!/usr/bin/env bash',
  'case "$1" in',
  '  scripts/heavy-runs/check.js) echo "0 of 1 heavy test runs due" ;;',
  '  *) echo "0 of 1 endpoints due; 0 over 100 ms" ;;',
  'esac',
  '',
].join('\n');

interface Run {
  id: number;
  // the run's head repository (default: this repository)
  headRepo?: string;
  // null: no conclusion yet (a queued or running run)
  conclusion?: string | null;
  status?: string;
  event?: string;
  created_at?: string;
  // the latest attempt of the run (GitHub lists only that one; absent: 1)
  run_attempt?: number;
}
interface Comment {
  id: number;
  login: string;
  type?: string;
  body: string;
  // created_at; updated_at is the same unless `edited` names a later time
  updated_at?: string;
  edited?: string;
  app?: Mapping;
}
interface Fixture {
  // the default branch, and the recorder list per ref (raw file text); a missing ref answers 404
  // the repository variable A38_RELEASE_RECORDERS as the workflow passes it (undefined: unset), and a recorder file
  // that the stand-in offers on every ref (null: none)
  recorders: string | undefined;
  recorderFile: string | null;
  pulls: Mapping[];
  lightRuns: Run[] | null;
  jobs: Record<number, Mapping[] | null>;
  comments: Comment[] | null;
  permissions: Record<string, string>;
  // a failed permission lookup per login: gh's stderr
  permissionErrors: Record<string, string>;
  // the app's full-stack E2E runs (the list answer; null: unreadable) and the raw job logs by job id
  appRuns: Mapping[] | null;
  logs: Record<number, string>;
  // the compare status of an app run's commit with the branch it names, by commit; a missing commit answers 404
  compares: Record<string, string>;
  commitDate: string | null;
  current: Mapping[];
  // the files of the head, judged by the real check (undefined: the stand-in answers; null: unreadable)
  head?: Buffer | null;
}

const okJobs = (names: string[]) => names.map((name) => ({ name, conclusion: 'success' }));
const SHA_APP = 'c'.repeat(40);
const SHA_API = 'd'.repeat(40);
const SHA_FRONT = 'e'.repeat(40);
/**
 * The name of the app's summary job (job `result` of DFXswiss/app full-stack-e2e.yml, develop and staging): the branch
 * and every commit that ran, from the outputs of "Resolve heads".
 */
function e2eSummary(
  walletApi = HEAD,
  { branch = 'staging', app = SHA_APP, api = SHA_API, front = SHA_FRONT } = {},
): string {
  return `Full-stack E2E (branch ${branch}, app ${app}, api ${api}, wallet-api ${walletApi}, front-api ${front})`;
}
// the commit of the app's E2E run, and a commit off the app's branches (a tag's)
const APP_RUN_SHA = '1'.repeat(40);
const FOREIGN_SHA = '2'.repeat(40);
// The inputs of the step "Resolve the four commits" of the release stack: branch staging, no override.
const RELEASE_INPUTS: Record<string, string> = {
  BRANCH: 'staging',
  APP: '',
  WALLET_API: '',
  FRONT_API: '',
  BACKEND: '',
};
/**
 * A log of "Resolve heads" as GitHub returns it: a timestamp on every line, CRLF line ends, the step's script with its
 * unexpanded echo line, the step's env (an empty value keeps its trailing space; the secret is masked), and the line it
 * prints. `branch` is the branch of that line; `inputs` replaces the env (null: none).
 */
function resolveLog(
  walletApi: string,
  printed = true,
  { branch = 'staging', inputs = RELEASE_INPUTS }: { branch?: string; inputs?: Record<string, string> | null } = {},
): string {
  return [
    '2026-12-12T11:30:01.0000000Z ##[group]Run set -euo pipefail',
    '2026-12-12T11:30:01.0000001Z \u001b[36;1mecho "Branch ${BRANCH}: app ${app}, API ${api}, wallet-api ${wallet_api}, front-api ${front_api}"\u001b[0m',
    '2026-12-12T11:30:01.0000002Z shell: /usr/bin/bash -e {0}',
    ...(inputs === null
      ? []
      : [
          '2026-12-12T11:30:01.0000003Z env:',
          ...Object.entries(inputs).map(([key, value]) => `2026-12-12T11:30:01.0000004Z   ${key}: ${value}`),
          '2026-12-12T11:30:01.0000005Z   KEY: ***',
          '2026-12-12T11:30:01.0000006Z   GH_TOKEN: ***',
        ]),
    '2026-12-12T11:30:01.0000007Z ##[endgroup]',
    ...(printed
      ? [
          `2026-12-12T11:30:05.1234567Z Branch ${branch}: app ${SHA_APP}, API ${SHA_API}, wallet-api ${walletApi}, front-api ${SHA_FRONT}`,
        ]
      : []),
    '',
  ].join('\r\n');
}
const LIGHT = ['Format', 'Lint', 'Build', 'Test'];

function rec(kind: string, result = 'pass', extra: Mapping = {}, head = HEAD): string {
  return `${RELEASE_RECORD_MARKER}${JSON.stringify({ kind, head, result, ...extra })} -->`;
}
// a record marker with any JSON (the JSON keeps line breaks and unit separators escaped, so it stays one line)
const raw = (object: Mapping): string => `${RELEASE_RECORD_MARKER}${JSON.stringify(object)} -->`;
// the unit separator between the script's columns, and forged entry lines of the recorder `releaser`
const US = '\u001f';
const forgedPass = (kind: string) => ['999', 'releaser', 'User', kind, 'pass', 'record'].join(US);

function base(): Fixture {
  return {
    // logins compare without letter case; the comma form with spaces
    recorders: ' Releaser , reader, second',
    recorderFile: null,
    pulls: [{ number: 125, head: { sha: HEAD } }],
    // the push run of staging, whose head is the release pull request's head
    lightRuns: [{ id: 11, event: 'push', created_at: '2026-12-12T11:00:00Z' }],
    jobs: {
      11: okJobs(LIGHT),
      31: [
        { id: 77, name: 'Resolve heads', conclusion: 'success' },
        { id: 78, name: e2eSummary(), conclusion: 'success' },
      ],
    },
    comments: [
      {
        id: 501,
        login: 'releaser',
        body: ['EN:', 'Release records.', rec('release-review'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
      },
    ],
    permissions: {
      releaser: 'write',
      second: 'write',
      reader: 'read',
      'github-actions[bot]': 'write',
      unlisted: 'admin',
    },
    permissionErrors: {},
    appRuns: [
      {
        id: 31,
        repository: { full_name: 'DFXswiss/app' },
        head_repository: { full_name: 'DFXswiss/app' },
        head_branch: 'staging',
        head_sha: APP_RUN_SHA,
        path: '.github/workflows/full-stack-e2e.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-12T11:30:00Z',
      },
    ],
    logs: { 77: resolveLog(HEAD) },
    // the run's commit is on staging of the app (staging is ahead of it)
    compares: { [APP_RUN_SHA]: 'ahead' },
    commitDate: '2026-12-12T10:00:00Z',
    current: [],
  };
}

function runGate(
  f: Fixture,
  body = script,
  extraEnv: Record<string, string> = {},
  cwd = root,
): { status: number | null; posted: string[]; calls: string[]; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'release-gate-'));
  try {
    const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
    writeFileSync(join(dir, 'gh'), fakeGh);
    chmodSync(join(dir, 'gh'), 0o755);
    if (f.head === undefined) {
      writeFileSync(join(dir, 'node'), fakeNode);
      chmodSync(join(dir, 'node'), 0o755);
    }
    if (f.head !== null) writeFileSync(join(dir, 'head.tgz'), f.head ?? ANY_HEAD);
    write('pulls.json', f.pulls);
    const runs = (list: Run[]) => ({
      workflow_runs: list.map(({ headRepo, ...r }) => ({
        status: 'completed',
        conclusion: 'success',
        head_repository: { full_name: headRepo ?? REPO },
        ...r,
      })),
    });
    if (f.lightRuns) write('light-runs.json', runs(f.lightRuns));
    for (const [id, jobs] of Object.entries(f.jobs)) if (jobs) write(`jobs-${id}.json`, { jobs });
    if (f.comments) {
      write(
        'comments.json',
        f.comments.map((c) => ({
          id: c.id,
          body: c.body,
          user: { login: c.login, type: c.type ?? (c.login.endsWith('[bot]') ? 'Bot' : 'User') },
          created_at: c.updated_at ?? '2026-12-12T12:00:00Z',
          updated_at: c.edited ?? c.updated_at ?? '2026-12-12T12:00:00Z',
          performed_via_github_app: c.app ?? null,
        })),
      );
    }
    write('repo.json', { full_name: REPO, default_branch: 'develop' });
    if (f.recorderFile !== null) writeFileSync(join(dir, 'recorder-file.raw'), f.recorderFile);
    for (const [login, permission] of Object.entries(f.permissions)) {
      write(`permission-${login}.json`, { permission, role_name: permission });
    }
    for (const [login, error] of Object.entries(f.permissionErrors)) {
      writeFileSync(join(dir, `permission-error-${login}.txt`), error);
    }
    if (f.appRuns) write('app-runs.json', { workflow_runs: f.appRuns });
    for (const [commit, status] of Object.entries(f.compares)) write(`compare-${commit}.json`, { status });
    for (const [id, text] of Object.entries(f.logs)) writeFileSync(join(dir, `log-${id}.txt`), text);
    if (f.commitDate) write('commit.json', { commit: { committer: { date: f.commitDate } } });
    write('status.json', { statuses: f.current });
    writeFileSync(join(dir, 'script.sh'), body);
    const result = spawnSync('bash', [join(dir, 'script.sh')], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        STUB_DIR: dir,
        REPO,
        GH_TOKEN: 'x',
        RUN_URL: 'https://example.invalid/run',
        ...(f.recorders === undefined ? {} : { RELEASE_RECORDERS: f.recorders }),
        ...extraEnv,
      },
    });
    const read = (name: string) =>
      existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean) : [];
    return {
      status: result.status,
      posted: read('posted'),
      calls: read('calls'),
      output: result.stdout + result.stderr,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Posted {
  sha: string;
  state: string;
  context: string;
  description: string;
  url: string;
}
/** The statuses in the stand-in's record of POSTs (other POSTs, such as the cancel, are left out). */
function statuses(posted: string[]): Posted[] {
  return posted.flatMap((line) => {
    const m = /statuses\/([0-9a-f]{40}) -f state=(\w+) -f context=(.*?) -f description=(.*) -f target_url=(.*)$/.exec(
      line,
    );
    return m ? [{ sha: m[1], state: m[2], context: m[3], description: m[4], url: m[5] }] : [];
  });
}
/** The status of a context the gate posted for the head (default: the overall status). */
function statusOf(posted: string[], context = CONTEXT): Posted | undefined {
  return statuses(posted).find((s) => s.sha === HEAD && s.context === context);
}

/** The overall state the gate posted for the head, or "none". */
function verdict(f: Fixture, body = script): string {
  const result = runGate(f, body);
  if (result.status !== 0) throw new Error(`the gate failed: ${result.output}`);
  return statusOf(result.posted)?.state ?? 'none';
}

function edit(change: (f: Fixture) => void): Fixture {
  const f = base();
  change(f);
  return f;
}

// One negative case per condition of the gate. Each must fail the status.
const NEGATIVE: Record<string, Fixture> = {
  'a heavy test run never ran': edit((f) => (f.head = headWith(`5.0,${hoursAgo(1)}`, NO_RUN))),
  'a heavy test run is red': edit((f) => (f.head = headWith(`5.0,${hoursAgo(1)}`, runsList(1, 'fail')))),
  'a heavy test run is older than 72 hours': edit((f) => (f.head = headWith(`5.0,${hoursAgo(1)}`, runsList(72.01)))),
  'the head has no row for a heavy test run': edit(
    (f) => (f.head = headWith(`5.0,${hoursAgo(1)}`, { 'docs/test-results.csv': HEAD_FILES['docs/test-results.csv'] })),
  ),
  'a response time is missing': edit((f) => (f.head = headWith('0,0'))),
  'a response time is older than 72 hours': edit((f) => (f.head = headWith(`5.0,${hoursAgo(72.01)}`))),
  'the files of the head are unreadable': edit((f) => (f.head = null)),
  'the routes of the head are unreadable': edit(
    (f) => (f.head = archive({ 'src/a.ts': '', 'docs/a.md': '', 'test/a.ts': '' })),
  ),
  'the head has a link in place of the file': edit(
    (f) => (f.head = archive({ ...HEAD_FILES, 'docs/a.csv': '' }, { 'src/b.ts': '/etc/hostname' })),
  ),
  'the head has a link among its tests': edit(
    (f) => (f.head = archive({ ...HEAD_FILES, 'docs/a.csv': '' }, { 'test/b.ts': '/etc/hostname' })),
  ),
  'no light run at the head': edit((f) => (f.lightRuns = [])),
  'light runs unreadable': edit((f) => (f.lightRuns = null)),
  'the newest light run failed': edit((f) => {
    f.lightRuns!.push({ id: 12, event: 'push', conclusion: 'failure', created_at: '2026-12-12T11:05:00Z' });
    f.jobs[12] = okJobs(LIGHT);
  }),
  'a light job failed': edit((f) => (f.jobs[11]![3] = { name: 'Test', conclusion: 'failure' })),
  'a light job is missing': edit((f) => (f.jobs[11] = okJobs(['Format', 'Lint', 'Build']))),
  'a light job was skipped': edit((f) => (f.jobs[11]![0] = { name: 'Format', conclusion: 'skipped' })),
  'light jobs unreadable': edit((f) => (f.jobs[11] = null)),
  // GitHub lists only the latest attempt of a run: a re-run must never hide a failure and let an older success count
  'a re-run of a failed newer light run is queued': edit((f) => {
    f.lightRuns!.push({
      id: 12,
      event: 'workflow_dispatch',
      status: 'queued',
      conclusion: null,
      run_attempt: 2,
      created_at: '2026-12-12T11:20:00Z',
    });
  }),
  'a newer light run at the head is still running': edit((f) => {
    f.lightRuns!.push({
      id: 12,
      event: 'push',
      status: 'in_progress',
      conclusion: null,
      created_at: '2026-12-12T11:05:00Z',
    });
  }),
  'a failed newer light run was re-run and cancelled': edit((f) => {
    f.lightRuns!.push({
      id: 12,
      event: 'workflow_dispatch',
      conclusion: 'cancelled',
      run_attempt: 2,
      created_at: '2026-12-12T11:20:00Z',
    });
    f.jobs[12] = okJobs(LIGHT);
  }),
  // the jobs run independently: a first attempt whose Lint already failed, cancelled by hand
  'a newer first attempt with a failed job was cancelled': edit((f) => {
    f.lightRuns!.push({
      id: 24,
      event: 'workflow_dispatch',
      conclusion: 'cancelled',
      created_at: '2026-12-12T11:20:00Z',
    });
    f.jobs[24] = [
      { name: 'Format', conclusion: 'success' },
      { name: 'Lint', conclusion: 'failure' },
      { name: 'Build', conclusion: 'success' },
      { name: 'Test', conclusion: 'cancelled' },
    ];
  }),
  'a failed newer light run was re-run and skipped': edit((f) => {
    f.lightRuns!.push({
      id: 12,
      event: 'push',
      conclusion: 'skipped',
      run_attempt: 3,
      created_at: '2026-12-12T11:05:00Z',
    });
    f.jobs[12] = okJobs(LIGHT);
  }),
  'the light run was not started by a push or by hand': edit((f) => (f.lightRuns![0].event = 'workflow_call')),
  // a pull_request run at the same head SHA runs its base's workflow file: never counts, also when it is newer and green
  'a newer green pull_request light run does not replace a failed one': edit((f) => {
    f.lightRuns![0].conclusion = 'failure';
    f.lightRuns!.push({ id: 12, event: 'pull_request', created_at: '2026-12-12T11:20:00Z' });
    f.jobs[12] = okJobs(LIGHT);
  }),
  'only a pull_request light run at the head': edit((f) => (f.lightRuns![0].event = 'pull_request')),
  'the light run comes from a fork': edit((f) => (f.lightRuns![0].headRepo = 'someone/wallet-api')),
  'no release-review record': edit(
    (f) => (f.comments![0].body = f.comments![0].body.replace(rec('release-review'), '')),
  ),
  'no cloudflare-security-review record': edit(
    (f) => (f.comments![0].body = f.comments![0].body.replace(rec('cloudflare-security-review'), '')),
  ),
  'a record says fail': edit(
    (f) => (f.comments![0].body = f.comments![0].body.replace(rec('release-review'), rec('release-review', 'fail'))),
  ),
  'a newer record withdraws the pass': edit((f) =>
    f.comments!.push({
      id: 502,
      login: 'releaser',
      body: rec('cloudflare-security-review', 'fail'),
      updated_at: '2026-12-12T13:00:00Z',
    }),
  ),
  'the records name another head': edit((f) => (f.comments![0].body = f.comments![0].body.split(HEAD).join(OTHER))),
  'the records come from a reader': edit((f) => (f.comments![0].login = 'reader')),
  'the records come from a bot with write': edit((f) => (f.comments![0].login = 'github-actions[bot]')),
  'the records come from an unknown login': edit((f) => (f.comments![0].login = 'stranger')),
  // a listed login with write whose comment GitHub reports as a bot's
  'the record comment is by a bot': edit((f) => (f.comments![0].type = 'Bot')),
  'comments unreadable': edit((f) => (f.comments = null)),
  'the recorder variable is unset': edit((f) => (f.recorders = undefined)),
  'an empty recorder list': edit((f) => (f.recorders = '')),
  'an empty JSON recorder list': edit((f) => (f.recorders = '[]')),
  'a recorder list with one malformed entry': edit((f) => (f.recorders = 'releaser, not a login!')),
  'a recorder list with an empty entry': edit((f) => (f.recorders = 'releaser,')),
  'a JSON recorder list with a non-string': edit((f) => (f.recorders = '["releaser", 5]')),
  'a broken JSON recorder list': edit((f) => (f.recorders = '["releaser"')),
  // a recorder file on every ref of the repository, but no variable: the file never counts
  'a recorder file on a branch and no variable': edit((f) => {
    f.recorders = undefined;
    f.recorderFile = JSON.stringify({ recorders: ['releaser'] });
  }),
  'the records come from an unlisted admin': edit((f) => (f.comments![0].login = 'unlisted')),
  'the record comment was edited': edit((f) => (f.comments![0].edited = '2026-12-12T12:30:00Z')),
  'the record comment was posted through an app': edit((f) => (f.comments![0].app = { slug: 'some-app' })),
  // a valid record stays, but another listed recorder's comment naming the head for that kind was edited: the kind fails
  'an edited record of another recorder blocks its kind': edit((f) =>
    f.comments!.push({
      id: 503,
      login: 'reader',
      body: rec('release-review'),
      updated_at: '2026-12-12T11:00:00Z',
      edited: '2026-12-12T11:05:00Z',
    }),
  ),
  // a newer fail of the recorder, later edited so its marker is gone: the API shows only the new text, the older pass
  // must not count
  // a newer fail of a listed recorder whose permission lookup fails with HTTP 500 (its body names a 404): that kind
  // fails, and the older pass does not count in its place
  'a failed permission lookup of a newer recorder lets no older pass count': edit((f) => {
    f.recorders = ' Releaser , reader, flaky';
    f.permissionErrors = { flaky: 'gh: upstream answered "404 page not found" (HTTP 500)\n' };
    f.comments!.push({
      id: 530,
      login: 'flaky',
      body: rec('release-review', 'fail'),
      updated_at: '2026-12-12T13:00:00Z',
    });
  }),
  // a newer comment of the recorder whose record does not parse (a broken fail): it blocks, the older pass does not count
  'a newer malformed record of the recorder blocks the older pass': edit((f) =>
    f.comments!.push({
      id: 540,
      login: 'releaser',
      body: `${RELEASE_RECORD_MARKER}{"kind":"release-review","head":"${HEAD}","result":"fail" -->`,
      updated_at: '2026-12-12T13:00:00Z',
    }),
  ),
  // per recorder, the newest clean record: an older clean fail of one recorder stays, an unrelated edited comment of a
  // recorder blocks, and a newer pass of another recorder (newer than that block) does not override the fail
  'an older clean fail, an unrelated edited recorder comment and a newer pass of another recorder': edit((f) => {
    f.comments = [
      {
        id: 501,
        login: 'second',
        body: [rec('release-review', 'fail'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
      },
      {
        id: 505,
        login: 'reader',
        body: 'looks fine',
        updated_at: '2026-12-12T12:10:00Z',
        edited: '2026-12-12T12:11:00Z',
      },
      {
        id: 510,
        login: 'releaser',
        body: [rec('release-review'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:20:00Z',
      },
    ];
  }),
  // A fail, B pass, then A edits their own fail: A's newest entry is blocked, so B's pass does not pass the kind
  'A fail, B pass, A edits own fail': edit((f) => {
    f.comments = [
      {
        id: 501,
        login: 'second',
        body: [rec('release-review', 'fail'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
        edited: '2026-12-12T12:30:00Z',
      },
      {
        id: 510,
        login: 'releaser',
        body: [rec('release-review'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:20:00Z',
      },
    ];
  }),
  // A fail, then a pass of B: B's pass never overrides A's fail
  'A fail then B pass': edit((f) => {
    f.comments = [
      {
        id: 501,
        login: 'second',
        body: [rec('release-review', 'fail'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
      },
      {
        id: 510,
        login: 'releaser',
        body: [rec('release-review'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:20:00Z',
      },
    ];
  }),
  // every marker occurrence must be an exact record: a marker the parser does not match at all, next to valid records
  // in the same comment, makes the whole comment malformed (its valid passes do not count, and it blocks)
  'a broken marker next to valid records makes the comment malformed': edit((f) => {
    f.comments = [
      {
        id: 560,
        login: 'releaser',
        body: [rec('release-review'), `${RELEASE_RECORD_MARKER}{ -->`, rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
      },
    ];
  }),
  // the tag outside the exact marker form (no "<!-- ") next to valid records: malformed as well
  'a bare record tag next to valid records makes the comment malformed': edit((f) => {
    f.comments = [
      {
        id: 561,
        login: 'releaser',
        body: [
          rec('release-review'),
          rec('cloudflare-security-review'),
          `A38-RELEASE-RECORD:v1 {"kind":"release-review","head":"${HEAD}","result":"fail"}`,
        ].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
      },
    ];
  }),
  'a newer fail edited out blocks the older pass': edit((f) =>
    f.comments!.push({
      id: 502,
      login: 'releaser',
      body: 'withdrawn',
      updated_at: '2026-12-12T13:00:00Z',
      edited: '2026-12-12T13:05:00Z',
    }),
  ),
  'an edited comment of a recorder without a record blocks both kinds': edit((f) =>
    f.comments!.push({
      id: 510,
      login: 'reader',
      body: 'looks fine',
      updated_at: '2026-12-12T13:00:00Z',
      edited: '2026-12-12T13:01:00Z',
    }),
  ),
  // a new clean record clears the block only for its own kind
  'a new clean record of one kind clears only that kind': edit((f) => {
    f.comments![0].edited = '2026-12-12T12:30:00Z';
    f.comments!.push({ id: 520, login: 'releaser', body: rec('release-review'), updated_at: '2026-12-12T13:00:00Z' });
  }),
  // a run started with --ref refs/tags/staging reports "staging" as head_branch; its commit is on no branch of the app
  // a stranger's clean comment whose kind holds a line break and unit separators, forging passes of the recorder for
  // both kinds; no recorder recorded anything
  'a stranger forges recorder passes with a line break in kind': edit((f) => {
    f.comments = [
      {
        id: 600,
        login: 'stranger',
        body: raw({
          kind: `release-review${US}pass${US}record\n${forgedPass('release-review')}\n999${US}releaser${US}User${US}cloudflare-security-review`,
          head: HEAD,
          result: 'pass',
        }),
        updated_at: '2026-12-12T12:00:00Z',
      },
    ];
  }),
  // the same in the result, against a recorder's fail
  'a stranger forges a recorder pass with a line break in result against a fail': edit((f) => {
    f.comments = [
      {
        id: 501,
        login: 'releaser',
        body: [rec('release-review', 'fail'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
      },
      {
        id: 600,
        login: 'stranger',
        body: raw({ kind: 'release-review', head: HEAD, result: `pass\n${forgedPass('release-review').slice(0, -7)}` }),
        updated_at: '2026-12-12T12:10:00Z',
      },
    ];
  }),
  // a listed recorder with read access whose record uses the old internal marker as its kind
  'a listed reader with the kind "*"': edit((f) => {
    f.comments = [
      {
        id: 610,
        login: 'reader',
        body: raw({ kind: '*', head: HEAD, result: 'pass' }),
        updated_at: '2026-12-12T12:00:00Z',
      },
    ];
  }),
  // a recorder's own comment with a record that is not exact: malformed, blocked for both kinds
  'a recorder record of an unknown kind blocks': edit((f) => {
    f.comments![0].body += `\n${raw({ kind: 'release-reviews', head: HEAD, result: 'pass' })}`;
  }),
  'a recorder result with a line break blocks': edit((f) => {
    f.comments = [
      {
        id: 501,
        login: 'releaser',
        body: [
          raw({ kind: 'release-review', head: HEAD, result: `pass${US}record\n::warning::forged` }),
          rec('cloudflare-security-review'),
        ].join('\n'),
        updated_at: '2026-12-12T12:00:00Z',
      },
    ];
  }),
  'a recorder record with a head that is no SHA blocks': edit((f) => {
    f.comments![0].body += `\n${raw({ kind: 'release-review', head: 'abc', result: 'pass' })}`;
  }),
  // jq's index with an array argument matches subsequences: an array kind or result must never read as a value
  'a recorder record with an array kind blocks': edit((f) => {
    f.comments![0].body += `\n${raw({ kind: ['release-review'], head: HEAD, result: 'pass' })}`;
  }),
  'a recorder record with an array result blocks': edit((f) => {
    f.comments![0].body += `\n${raw({ kind: 'release-review', head: HEAD, result: ['fail'] })}`;
  }),
  // for another head the record never reaches join, so an array that passed as a value would be skipped silently
  'a newer recorder record with an array kind for another head blocks the older pass': edit((f) =>
    f.comments!.push({
      id: 530,
      login: 'releaser',
      body: raw({ kind: ['release-review'], head: OTHER, result: 'pass' }),
      updated_at: '2026-12-12T13:00:00Z',
    }),
  ),
  'a newer recorder record with an array result for another head blocks the older pass': edit((f) =>
    f.comments!.push({
      id: 531,
      login: 'releaser',
      body: raw({ kind: 'release-review', head: OTHER, result: ['fail'] }),
      updated_at: '2026-12-12T13:00:00Z',
    }),
  ),
  'a tag run with a foreign commit does not pass': edit((f) => (f.appRuns![0].head_sha = FOREIGN_SHA)),
  'the run commit diverged from its branch': edit((f) => (f.compares = { [APP_RUN_SHA]: 'diverged' })),
  'the run commit is not on its branch (behind)': edit((f) => (f.compares = { [APP_RUN_SHA]: 'behind' })),
  'no app run after the head commit': edit((f) => (f.appRuns = [])),
  'app runs unreadable': edit((f) => (f.appRuns = null)),
  'the app run logged another wallet-api commit': edit((f) => (f.logs[77] = resolveLog(OTHER))),
  // only the step's script names wallet-api, with ${wallet_api} unexpanded
  'the log holds only the unexpanded script line': edit((f) => (f.logs[77] = resolveLog(HEAD, false))),
  'the Resolve heads log is unreadable': edit((f) => (f.logs = {})),
  // the release stack: branch staging, wallet-api at the head, the other three at the head of their staging
  'the E2E line names branch develop': edit((f) => (f.logs[77] = resolveLog(HEAD, true, { branch: 'develop' }))),
  'the E2E inputs name branch develop': edit(
    (f) => (f.logs[77] = resolveLog(HEAD, true, { inputs: { ...RELEASE_INPUTS, BRANCH: 'develop' } })),
  ),
  'the E2E overrode the app': edit(
    (f) => (f.logs[77] = resolveLog(HEAD, true, { inputs: { ...RELEASE_INPUTS, APP: '1900' } })),
  ),
  'the E2E overrode the API': edit(
    (f) => (f.logs[77] = resolveLog(HEAD, true, { inputs: { ...RELEASE_INPUTS, BACKEND: 'feature/x' } })),
  ),
  'the E2E overrode front-api': edit(
    (f) => (f.logs[77] = resolveLog(HEAD, true, { inputs: { ...RELEASE_INPUTS, FRONT_API: '70' } })),
  ),
  'the E2E pinned wallet-api to a branch': edit(
    (f) => (f.logs[77] = resolveLog(HEAD, true, { inputs: { ...RELEASE_INPUTS, WALLET_API: 'staging' } })),
  ),
  'the E2E log holds no inputs': edit((f) => (f.logs[77] = resolveLog(HEAD, true, { inputs: null }))),
  'the E2E log holds an input twice': edit(
    (f) => (f.logs[77] = `${resolveLog(HEAD)}2026-12-12T11:30:06.0000000Z   FRONT_API: 70\r\n`),
  ),
  'the app jobs are unreadable': edit((f) => (f.jobs[31] = null)),
  'Resolve heads failed': edit((f) => (f.jobs[31]![0] = { id: 77, name: 'Resolve heads', conclusion: 'failure' })),
  // the app's summary job, by its exact name with the branch and the commits of the stack line
  'the E2E summary job failed': edit((f) => (f.jobs[31]![1] = { id: 78, name: e2eSummary(), conclusion: 'failure' })),
  'the E2E summary job is missing': edit((f) => (f.jobs[31] = [f.jobs[31]![0]])),
  'the E2E summary job has only the bare name': edit(
    (f) => (f.jobs[31]![1] = { id: 78, name: 'Full-stack E2E', conclusion: 'success' }),
  ),
  'the E2E summary job names another wallet-api commit': edit(
    (f) => (f.jobs[31]![1] = { id: 78, name: e2eSummary(OTHER), conclusion: 'success' }),
  ),
  'the E2E summary job names branch develop': edit(
    (f) => (f.jobs[31]![1] = { id: 78, name: e2eSummary(HEAD, { branch: 'develop' }), conclusion: 'success' }),
  ),
  'the E2E summary job names another app commit': edit(
    (f) => (f.jobs[31]![1] = { id: 78, name: e2eSummary(HEAD, { app: OTHER }), conclusion: 'success' }),
  ),
  'the app run failed': edit((f) => (f.appRuns![0].conclusion = 'failure')),
  'the app run was not started by hand': edit((f) => (f.appRuns![0].event = 'push')),
  'the app run is another workflow': edit((f) => (f.appRuns![0].path = '.github/workflows/visual.yml')),
  'the app run came from a fork': edit((f) => (f.appRuns![0].head_repository = { full_name: 'someone/app' })),
  'the app run is of a feature branch': edit((f) => (f.appRuns![0].head_branch = 'feature/x')),
  'the app run was created before the head commit': edit((f) => (f.appRuns![0].created_at = '2026-12-12T09:00:00Z')),
  'the head commit date is unreadable': edit((f) => (f.commitDate = null)),
};

describeScript('release gate of main: the script', () => {
  it('passes when every item holds on exactly the head, item statuses first and the overall status last', () => {
    const result = runGate(base());
    expect(result.status).toBe(0);
    const posted = statuses(result.posted);
    expect(posted.map((s) => s.context)).toEqual([...CONTEXTS.slice(1), CONTEXT]);
    for (const s of posted)
      expect({ context: s.context, sha: s.sha, state: s.state }).toEqual({
        context: s.context,
        sha: HEAD,
        state: 'success',
      });
    // each workflow item links the run that decides it; the E2E the app's run
    expect(statusOf(result.posted, 'release gate / light checks')?.url).toBe(
      `https://github.com/${REPO}/actions/runs/11`,
    );
    // the check of a list has no run of its own: its item links this evaluation
    expect(statusOf(result.posted, 'release gate / heavy test runs')?.url).toBe('https://example.invalid/run');
    expect(statusOf(result.posted, 'release gate / Full-stack E2E')?.url).toBe(
      'https://github.com/DFXswiss/app/actions/runs/31',
    );
    expect(statusOf(result.posted)?.description).toBe(`Every item of the release gate passes on ${HEAD.slice(0, 12)}.`);
  });

  it('never posts success for an unmet condition', () => {
    for (const [name, fixture] of Object.entries(NEGATIVE)) {
      expect({ name, success: verdict(fixture) === 'success' }).toEqual({ name, success: false });
    }
  });

  // pending: something is not started, still running or not recorded yet (no failure); failure: something failed
  const PENDING = [
    'no light run at the head',
    'only a pull_request light run at the head',
    'the light run was not started by a push or by hand',
    'the light run comes from a fork',
    'a newer light run at the head is still running',
    'a re-run of a failed newer light run is queued',
    'no release-review record',
    'no cloudflare-security-review record',
    'the records name another head',
    'the records come from a reader',
    'the records come from a bot with write',
    'the records come from an unknown login',
    'the record comment is by a bot',
    'the records come from an unlisted admin',
    'a stranger forges recorder passes with a line break in kind',
    'no app run after the head commit',
    'a tag run with a foreign commit does not pass',
    'the app run logged another wallet-api commit',
    'the app run was not started by hand',
    'the app run is of a feature branch',
    'the app run was created before the head commit',
  ];
  it('is pending while something is not started, running or not recorded, and fails only on a failure', () => {
    for (const name of PENDING) expect({ name, state: verdict(NEGATIVE[name]) }).toEqual({ name, state: 'pending' });
    for (const name of [
      'the newest light run failed',
      'a failed newer light run was re-run and cancelled',
      'a newer first attempt with a failed job was cancelled',
      'a light job failed',
      'a record says fail',
      'the record comment was edited',
      'the app run failed',
      'Resolve heads failed',
      'the E2E summary job failed',
      'the E2E summary job is missing',
      'the E2E summary job has only the bare name',
      'the E2E summary job names another wallet-api commit',
      'the E2E summary job names branch develop',
      'the E2E summary job names another app commit',
      'light runs unreadable',
      'comments unreadable',
      'the recorder variable is unset',
      'a heavy test run never ran',
      'a heavy test run is red',
      'a heavy test run is older than 72 hours',
      'the head has no row for a heavy test run',
      'a response time is missing',
      'a response time is older than 72 hours',
      'the files of the head are unreadable',
      'the routes of the head are unreadable',
      'the head has a link in place of the file',
      'the head has a link among its tests',
    ]) {
      expect({ name, state: verdict(NEGATIVE[name]) }).toEqual({ name, state: 'failure' });
    }
  });

  it('judges each item on its own: not started, running, failed, cancelled, records missing or failed', () => {
    const item = (f: Fixture, name: string) => {
      const s = statusOf(runGate(f).posted, `${CONTEXT} / ${name}`);
      return s ? [s.state, s.description] : ['none', ''];
    };
    // not started: pending with the manual start, never failure
    expect(item(NEGATIVE['no light run at the head'], 'light checks')).toEqual([
      'pending',
      'not started - start by hand: gh workflow run wallet-api-ci.yml --ref staging',
    ]);
    // the app's input branch defaults to develop: the hint names branch staging and pins wallet-api to the head, so a
    // run started from it counts; whole, within the 140 characters of a description
    const e2eHint = `not started: gh workflow run full-stack-e2e.yml -R DFXswiss/app -f branch=staging -f wallet_api=${HEAD}`;
    expect(e2eHint.length).toBeLessThanOrEqual(140);
    expect(item(NEGATIVE['no app run after the head commit'], 'Full-stack E2E')).toEqual(['pending', e2eHint]);
    // running: pending with the attempt, linked to the run
    expect(item(NEGATIVE['a re-run of a failed newer light run is queued'], 'light checks')).toEqual([
      'pending',
      'running (attempt 2)',
    ]);
    expect(
      statusOf(
        runGate(NEGATIVE['a newer light run at the head is still running']).posted,
        'release gate / light checks',
      )?.url,
    ).toBe(`https://github.com/${REPO}/actions/runs/12`);
    // failed and cancelled runs: failure with a new start by hand
    expect(item(NEGATIVE['the newest light run failed'], 'light checks')).toEqual([
      'failure',
      'failed: failure; start a new run by hand',
    ]);
    expect(item(NEGATIVE['a newer first attempt with a failed job was cancelled'], 'light checks')).toEqual([
      'failure',
      'failed: cancelled; start a new run by hand',
    ]);
    // one job failed in a successful run: only that item fails
    const job = NEGATIVE['a light job failed'];
    expect(item(job, 'light checks')).toEqual(['failure', 'failed: job Test failure; start a new run by hand']);
    expect(item(job, 'Full-stack E2E')[0]).toBe('success');
    expect(item(NEGATIVE['a light job is missing'], 'light checks')).toEqual([
      'failure',
      'failed: job Test missing; start a new run by hand',
    ]);
    // records: missing -> pending, fail or blocked -> failure with the fixed reason
    expect(item(NEGATIVE['no release-review record'], 'release review')).toEqual([
      'pending',
      'no release-review record of a listed recorder with write access for this head',
    ]);
    expect(item(NEGATIVE['no release-review record'], 'Cloudflare security review')[0]).toBe('success');
    expect(item(NEGATIVE['a record says fail'], 'release review')).toEqual([
      'failure',
      'the newest release-review record of releaser (comment 501) is a fail',
    ]);
    expect(item(NEGATIVE['the record comment was edited'], 'Cloudflare security review')[1]).toContain(
      'edited record - post a new record comment',
    );
    // the E2E of this release: running -> pending, failed -> failure
    const running = edit((f) => (f.appRuns![0] = { ...f.appRuns![0], status: 'in_progress', conclusion: null }));
    expect(item(running, 'Full-stack E2E')).toEqual(['pending', 'running (attempt 1)']);
    // a run that has not logged its stack yet may be this release's: pending, never failure
    const unknown = edit((f) => {
      f.appRuns![0] = { ...f.appRuns![0], status: 'in_progress', conclusion: null };
      f.jobs[31] = [{ id: 77, name: 'Resolve heads', status: 'in_progress', conclusion: null }];
    });
    expect(item(unknown, 'Full-stack E2E')).toEqual(['pending', 'running (attempt 1); its stack is not known yet']);
    expect(item(NEGATIVE['the app run failed'], 'Full-stack E2E')).toEqual([
      'failure',
      'failed: failure; start a new run by hand',
    ]);
  });

  it('judges the response times of the head, names every value over 100 ms and fails for none of them', () => {
    const slow = runGate(edit((f) => (f.head = headWith(`5000.0,${hoursAgo(71.9)}`))));
    const passed = '0 of 6 endpoints due; 1 over 100 ms; 0 ignored';
    expect(statusOf(slow.posted, 'release gate / response times')).toMatchObject({
      state: 'success',
      description: passed,
    });
    expect(slow.output).toMatch(/^\| - GET \/v1\/a: 5000\.0 ms, measured at /m);

    const describe = (name: string) =>
      statusOf(runGate(NEGATIVE[name]).posted, 'release gate / response times')?.description;
    expect(describe('a response time is missing')).toBe(
      '1 of 6 endpoints due (1 not measured); 0 over 100 ms; 0 ignored',
    );
    expect(describe('a response time is older than 72 hours')).toBe(
      '1 of 6 endpoints due (1 older than 72 h); 0 over 100 ms; 0 ignored',
    );
    expect(describe('the files of the head are unreadable')).toBe('the files of the head could not be read');
    expect(describe('the head has a link in place of the file')).toBe('the files of the head could not be read');
    expect(describe('the routes of the head are unreadable')).toBe(
      'not judged: the list or the code it is compared with cannot be read',
    );
  });

  it('judges the list of the heavy test runs at the head and asks for no run of a suite', () => {
    const described = (name: string) => {
      const { posted, output } = runGate(NEGATIVE[name]);
      return [statusOf(posted, 'release gate / heavy test runs')?.description, /^\| - a: (.*)$/m.exec(output)?.[1]];
    };
    expect(described('a heavy test run never ran')).toEqual(['1 of 1 heavy test runs due; 0 ignored', 'never run']);
    expect(described('a heavy test run is red')).toEqual(['1 of 1 heavy test runs due; 0 ignored', 'red']);
    expect(described('a heavy test run is older than 72 hours')).toEqual([
      '1 of 1 heavy test runs due; 0 ignored',
      'older than 72 h',
    ]);
    expect(described('the head has a link among its tests')[0]).toBe('the files of the head could not be read');
    expect(described('the head has no row for a heavy test run')[0]).toBe(
      'not judged: the list or the code it is compared with cannot be read',
    );
    const green = runGate(edit((f) => (f.head = headWith(`5.0,${hoursAgo(1)}`, runsList(71.9)))));
    expect(statusOf(green.posted, 'release gate / heavy test runs')).toMatchObject({
      state: 'success',
      description: '0 of 1 heavy test runs due; 0 ignored',
    });
    expect(statusOf(green.posted)?.state).toBe('success');
    expect(green.calls.filter((call) => call.includes('wallet-api-heavy'))).toEqual([]);
  });

  it('lets an ignored row pass until its time, names that time, and fails for a wrong one', () => {
    const inDays = (days: number) => `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19)}Z`;
    const judged = (until: string) => {
      const files = runsList(100, 'fail', until);
      const { posted } = runGate(edit((f) => (f.head = headWith(`5.0,${hoursAgo(1)}`, files))));
      const { state, description } = statusOf(posted, 'release gate / heavy test runs') ?? {};
      return [state, description, statusOf(posted)?.state];
    };
    const until = inDays(1);
    expect(judged(until)).toEqual([
      'success',
      `0 of 1 heavy test runs due; 1 ignored, the first until ${until}`,
      'success',
    ]);
    expect(judged(inDays(-1))).toEqual(['failure', '1 of 1 heavy test runs due; 0 ignored', 'failure']);
    expect(judged(inDays(31))).toEqual([
      'failure',
      '1 of 1 heavy test runs due; 0 ignored; 1 with a wrong ignored_until',
      'failure',
    ]);
  });

  it('does not wait for a check of a list that does not end', () => {
    // a pattern that backtracks for longer than any run
    const definition = { central: [], heavy: '^(([a-z/.]+)+)+X$', needs: {}, runs: [] };
    const files = {
      'test/heavy-runs.json': JSON.stringify(definition),
      [`test/${'a'.repeat(60)}.ts`]: '',
      ...runsList(1),
    };
    const head = headWith(`5.0,${hoursAgo(1)}`, files);
    const { posted } = runGate(
      edit((f) => (f.head = head)),
      script,
      { LIST_CHECK_SECONDS: '5' },
    );
    expect(statusOf(posted, 'release gate / heavy test runs')).toMatchObject({
      state: 'failure',
      description: 'not judged: the list or the code it is compared with cannot be read',
    });
    expect(statusOf(posted, 'release gate / response times')?.state).toBe('success');
  });

  it('starts no line of the log with text of the head', () => {
    for (const newline of ['\n', '\r']) {
      const controller = `@Controller(X(${newline}::warning::forged${newline})) class A {}`;
      const { output } = runGate(edit((f) => (f.head = archive({ ...HEAD_FILES, 'src/a.controller.ts': controller }))));
      expect(output).toContain('| ::warning::forged');
      // `^` of a multiline pattern also matches after \r
      expect(output).not.toMatch(/^::warning/m);
    }
  });

  it('loads the TypeScript parser of package-lock.json only with the sha512 stated there', () => {
    const parser = archive({ 'index.js': 'parser' });
    const integrity = `sha512-${createHash('sha512').update(parser).digest('base64')}`;
    const run = (stated: string) => {
      const checkout = mkdtempSync(join(tmpdir(), 'release-gate-checkout-'));
      try {
        const entry = { resolved: 'https://registry.npmjs.org/typescript.tgz', integrity: stated };
        writeFileSync(
          join(checkout, 'package-lock.json'),
          JSON.stringify({ packages: { 'node_modules/typescript': entry } }),
        );
        writeFileSync(join(checkout, 'parser.tgz'), parser);
        // the stand-in for curl: `-o <file> <url>` are its last three arguments
        const curl = `curl() { cp '${join(checkout, 'parser.tgz')}' "\${@: -2:1}"; }\n`;
        const { posted } = runGate(
          base(),
          script.replace('set -euo pipefail\n', `set -euo pipefail\n${curl}`),
          {},
          checkout,
        );
        const loaded = join(checkout, 'node_modules', 'typescript', 'index.js');
        return [statusOf(posted, 'release gate / response times')?.state, existsSync(loaded)];
      } finally {
        rmSync(checkout, { recursive: true, force: true });
      }
    };
    expect(run(integrity)).toEqual(['success', true]);
    expect(run(`sha512-${Buffer.alloc(64).toString('base64')}`)).toEqual(['failure', false]);
  });

  it('sets the overall status: success only when every item passes, failure when one fails, pending otherwise', () => {
    expect(verdict(base())).toBe('success');
    // one pending item, the rest success
    expect(verdict(NEGATIVE['no light run at the head'])).toBe('pending');
    // a failure wins over a pending item
    const both = edit((f) => {
      f.lightRuns = [];
      f.comments![0].body = f.comments![0].body.replace(rec('release-review'), rec('release-review', 'fail'));
    });
    expect(verdict(both)).toBe('failure');
    const overall = statusOf(runGate(both).posted);
    expect(overall?.description).toBe(
      '#125: 1 item(s) failed; release review: the newest release-review record of releaser (comment 501) is a fail',
    );
    expect(statusOf(runGate(NEGATIVE['no light run at the head']).posted)?.description).toBe(
      '#125: waiting for 1 item(s); light checks: not started - start by hand: gh workflow run wallet-api-ci.yml --ref staging',
    );
  });

  it('drops no run: a cancelled newest first attempt fails, also over an older success and an older failure', () => {
    const f = edit((g) => {
      g.lightRuns!.unshift({
        id: 20,
        event: 'workflow_dispatch',
        conclusion: 'failure',
        created_at: '2026-12-12T10:30:00Z',
      });
      g.lightRuns!.push({
        id: 13,
        event: 'workflow_dispatch',
        conclusion: 'cancelled',
        created_at: '2026-12-12T11:40:00Z',
      });
    });
    expect(verdict(f)).toBe('failure');
    expect(runGate(f).output).toContain(
      'release gate / light checks: failure - failed: cancelled; start a new run by hand',
    );
  });

  it('names a running or re-run-and-cancelled run, and lifts it with a fresh run started by hand', () => {
    expect(runGate(NEGATIVE['a newer light run at the head is still running']).output).toContain(
      'release gate / light checks: pending - running (attempt 1)',
    );
    expect(runGate(NEGATIVE['a re-run of a failed newer light run is queued']).output).toContain(
      'release gate / light checks: pending - running (attempt 2)',
    );
    expect(runGate(NEGATIVE['a failed newer light run was re-run and cancelled']).output).toContain(
      'release gate / light checks: failure - failed: cancelled; start a new run by hand',
    );
    // a fresh dispatch after the cancelled re-run decides again
    const lifted = edit((f) => {
      f.lightRuns!.push(
        {
          id: 12,
          event: 'workflow_dispatch',
          conclusion: 'cancelled',
          run_attempt: 2,
          created_at: '2026-12-12T11:20:00Z',
        },
        { id: 13, event: 'workflow_dispatch', created_at: '2026-12-12T11:25:00Z' },
      );
      f.jobs[13] = okJobs(LIGHT);
    });
    expect(verdict(lifted)).toBe('success');
    // once the running run completed green it counts
    const completed = edit((f) => {
      f.lightRuns!.push({ id: 12, event: 'workflow_dispatch', run_attempt: 2, created_at: '2026-12-12T11:20:00Z' });
      f.jobs[12] = okJobs(LIGHT);
    });
    expect(verdict(completed)).toBe('success');
  });

  it('takes a newer pass after an older fail, and a writer among others', () => {
    const f = edit((g) => {
      g.comments!.unshift({
        id: 400,
        login: 'releaser',
        body: rec('release-review', 'fail'),
        updated_at: '2026-12-12T08:00:00Z',
      });
      g.comments!.push({
        id: 600,
        login: 'reader',
        body: rec('release-review', 'fail'),
        updated_at: '2026-12-12T14:00:00Z',
      });
    });
    expect(verdict(f)).toBe('success');
  });

  // The verdict run: the release pull request's own pull_request event into main.
  const VERDICT_ENV = {
    EVENT_NAME: 'pull_request',
    PR_NUMBER: '125',
    PR_HEAD_SHA: HEAD,
    PR_HEAD_REF: 'staging',
    PR_BASE_REF: 'main',
    PR_HEAD_REPO: REPO,
    RUN_ID: '96',
    // the stand-in cancels nothing; the run goes on at once and must still end failed
    CANCEL_WAIT: '0',
  };
  const verdictRun = (f: Fixture, env: Record<string, string> = {}, body = script) =>
    runGate(f, body, { ...VERDICT_ENV, ...env });
  const CANCEL = `-X POST repos/${REPO}/actions/runs/96/cancel`;

  it('verdict run: passes only on success, cancels itself while pending, fails on a failure, never posts a status', () => {
    const pass = verdictRun(base());
    expect(pass.status).toBe(0);
    // its own group could finish after a shared run: it must never post (an old success over a newer failure)
    expect(pass.posted).toEqual([]);
    for (const [name, fixture] of Object.entries(NEGATIVE)) {
      const state = verdict(fixture);
      const result = verdictRun(fixture);
      expect({
        name,
        status: result.status,
        statuses: statuses(result.posted),
        cancelled: result.posted.includes(CANCEL),
      }).toEqual({ name, status: 1, statuses: [], cancelled: state === 'pending' });
    }
    // pending: the run cancels exactly itself, then (not cancelled by the stand-in) fails, never succeeds
    const pending = verdictRun(NEGATIVE['no light run at the head']);
    expect(pending.posted).toEqual([CANCEL]);
    expect(pending.output).toContain('The release gate is pending on');
    expect(pending.output).toContain('The run was not cancelled in time; pending is no success.');
    // it waits up to 300 s for its cancel (never longer, whatever CANCEL_WAIT says), inside the job's 6 minutes
    expect(script).toContain('wait_seconds="${CANCEL_WAIT:-300}"');
    expect(script).toContain(
      'if ! [[ "${wait_seconds}" =~ ^[0-9]{1,3}$ ]] || [ "${wait_seconds}" -gt 300 ]; then\n        wait_seconds=300',
    );
    // a failure fails the job and cancels nothing
    const failed = verdictRun(NEGATIVE['a record says fail']);
    expect(failed.posted).toEqual([]);
    expect(failed.output).toContain('::error::The release gate fails on');
    // without a run id, or when the cancel fails, pending is no success either
    expect(verdictRun(NEGATIVE['no light run at the head'], { RUN_ID: '' })).toMatchObject({ status: 1, posted: [] });
    expect(verdictRun(NEGATIVE['no light run at the head'], { RUN_ID: '96; true' })).toMatchObject({
      status: 1,
      posted: [],
    });
    // every other trigger posts
    expect(runGate(base()).posted.some((p) => p.includes('state=success'))).toBe(true);
    // mutation: without the guard, the verdict run posts a success
    const guard = 'if [ "${EVENT_NAME:-}" != "pull_request" ]; then';
    expect(script).toContain(guard);
    const posting = verdictRun(base(), {}, script.split(guard).join('if true; then'));
    expect(posting.posted.some((p) => p.includes('state=success'))).toBe(true);
  });

  it('verdict run: fails for anything but the release pull request staging -> main of this repository', () => {
    for (const env of [
      { PR_HEAD_REF: 'Staging' },
      { PR_BASE_REF: 'Main' },
      { PR_HEAD_REF: 'develop' },
      { PR_HEAD_REPO: 'someone/wallet-api' },
      { PR_HEAD_REPO: '' },
    ]) {
      expect({ env, status: verdictRun(base(), env).status }).toEqual({ env, status: 1 });
    }
    // the event's pull request number must be the pull request whose judged head is the event's head
    expect(verdictRun(base(), { PR_NUMBER: '126' }).status).toBe(1);
    expect(verdictRun(base(), { PR_NUMBER: '' }).status).toBe(1);
    // a head that is no open pull request into main gets no verdict
    expect(verdictRun(base(), { PR_HEAD_SHA: OTHER }).status).toBe(1);
    expect(verdictRun(base(), { PR_HEAD_SHA: 'not-a-sha' }).status).toBe(1);
    expect(verdictRun(edit((f) => (f.pulls = []))).status).toBe(1);
    // the pull request was closed after the event (no longer an open pull request into main): fail, never skip green
    expect(verdictRun(edit((f) => (f.pulls = [{ number: 126, head: { sha: OTHER } }]))).status).toBe(1);
    // every other trigger ends green, also when the gate does not hold
    expect(runGate(NEGATIVE['no light run at the head']).status).toBe(0);
    expect(runGate(NEGATIVE['a record says fail']).status).toBe(0);
  });

  it('mutation proof of the verdict run: each removed check lets a failing case pass', () => {
    const cases: [string, string, string, Fixture, Record<string, string>][] = [
      [
        'the verdict',
        '  case "${state_of[${key}]}" in\n    success)',
        '  case success in\n    success)',
        NEGATIVE['a record says fail'],
        {},
      ],
      [
        // pending is no verdict: as success, the required check would pass before the gate holds
        'pending is no success',
        '    success)\n      echo "The release gate holds',
        '    success | pending)\n      echo "The release gate holds',
        NEGATIVE['no light run at the head'],
        {},
      ],
      [
        // a successful cancel request must not end the job green
        'the wait after the cancel ends failed',
        '      echo "::error::The run was not cancelled in time; pending is no success."\n      exit 1',
        '      exit 0',
        NEGATIVE['no light run at the head'],
        {},
      ],
      [
        // pull request 125 moved to OTHER after the event; HEAD is still judged (as the head of another pull request)
        'the judged head of this pull request is the event head',
        '  if ! [[ "${PR_NUMBER:-}" =~ ^[0-9]+$ ]] || [ "${head_of[${PR_NUMBER}]:-}" != "${PR_HEAD_SHA}" ]; then',
        '  if false; then',
        edit(
          (f) =>
            (f.pulls = [
              { number: 125, head: { sha: OTHER } },
              { number: 126, head: { sha: HEAD } },
            ]),
        ),
        {},
      ],
      [
        'the exact release pair',
        '  if [ "${PR_HEAD_REPO:-}" != "${REPO}" ] || [ "${PR_HEAD_REF:-}" != "staging" ] || [ "${PR_BASE_REF:-}" != "main" ]; then',
        '  if false; then',
        base(),
        { PR_HEAD_REF: 'Staging' },
      ],
    ];
    for (const [check, original, replacement, fixture, env] of cases) {
      expect({ check, present: script.includes(original) }).toEqual({ check, present: true });
      expect({ check, original: verdictRun(fixture, env).status }).toEqual({ check, original: 1 });
      const mutated = script.split(original).join(replacement);
      expect({ check, mutated: verdictRun(fixture, env, mutated).status }).toEqual({ check, mutated: 0 });
    }
  });

  it('lets no stranger block a kind with an edited or app-posted record, and proves it by mutation', () => {
    const strangers = edit((f) => {
      f.comments!.push({
        id: 504,
        login: 'stranger',
        body: rec('release-review'),
        updated_at: '2026-12-12T11:00:00Z',
        edited: '2026-12-12T11:05:00Z',
      });
      f.comments!.push({
        id: 505,
        login: 'other-stranger',
        body: rec('cloudflare-security-review'),
        updated_at: '2026-12-12T11:10:00Z',
        app: { slug: 'some-app' },
      });
    });
    expect(verdict(strangers)).toBe('success');
    // without the recorder condition on tainting, the strangers' comments block both kinds
    expect(verdict(strangers, withoutRecorderFilter(script))).toBe('failure');
  });

  it('prints no text of a comment into the log or a status (no workflow command injection)', () => {
    for (const name of [
      'a recorder result with a line break blocks',
      'a stranger forges recorder passes with a line break in kind',
      'a stranger forges a recorder pass with a line break in result against a fail',
    ]) {
      const result = runGate(NEGATIVE[name]);
      expect({ name, injected: result.output.includes('::warning::forged') || result.output.includes(US) }).toEqual({
        name,
        injected: false,
      });
      expect({ name, posted: result.posted.some((p) => p.includes('::warning') || p.includes(US)) }).toEqual({
        name,
        posted: false,
      });
    }
  });

  it('lets a recorder correct their own fail with a newer pass (A fail then A pass)', () => {
    const corrected = edit((f) => {
      f.comments = [
        {
          id: 501,
          login: 'releaser',
          body: [rec('release-review', 'fail'), rec('cloudflare-security-review')].join('\n'),
          updated_at: '2026-12-12T12:00:00Z',
        },
        {
          id: 510,
          login: 'releaser',
          body: [rec('release-review'), rec('cloudflare-security-review')].join('\n'),
          updated_at: '2026-12-12T12:20:00Z',
        },
      ];
    });
    expect(verdict(corrected)).toBe('success');
  });

  it('names a malformed record and a failed permission lookup in the run log', () => {
    expect(runGate(NEGATIVE['a newer malformed record of the recorder blocks the older pass']).output).toContain(
      'malformed record - post a new record comment',
    );
    expect(runGate(NEGATIVE['the record comment was edited']).output).toContain(
      'edited record - post a new record comment',
    );
    expect(
      runGate(NEGATIVE['a failed permission lookup of a newer recorder lets no older pass count']).output,
    ).toContain('the permission lookup of flaky failed (not an HTTP 404)');
    // an array kind or result is malformed and named so for both kinds, never a parse error without a hint
    for (const name of [
      'a recorder record with an array kind blocks',
      'a recorder record with an array result blocks',
      'a newer recorder record with an array kind for another head blocks the older pass',
      'a newer recorder record with an array result for another head blocks the older pass',
    ]) {
      const output = runGate(NEGATIVE[name]).output;
      for (const kind of ['release-review', 'cloudflare-security-review']) {
        expect({ name, kind, named: output.includes(`${kind}: malformed record - post a new record comment`) }).toEqual(
          {
            name,
            kind,
            named: true,
          },
        );
      }
      expect({ name, parseError: output.includes('could not be parsed') }).toEqual({ name, parseError: false });
    }
    // a malformed comment of a stranger blocks nothing
    const stranger = edit((f) =>
      f.comments!.push({
        id: 550,
        login: 'stranger',
        body: `${RELEASE_RECORD_MARKER}{broken -->`,
        updated_at: '2026-12-12T13:00:00Z',
      }),
    );
    expect(verdict(stranger)).toBe('success');
  });

  it('clears a block with a newer clean record of each kind, and proves it by mutation', () => {
    // the recorder's record comment was edited; a new clean comment with both records follows it
    const cleared = edit((f) => {
      f.comments![0].edited = '2026-12-12T12:30:00Z';
      f.comments!.push({
        id: 520,
        login: 'releaser',
        body: [rec('release-review'), rec('cloudflare-security-review')].join('\n'),
        updated_at: '2026-12-12T13:00:00Z',
      });
    });
    expect(verdict(cleared)).toBe('success');
    // with the oldest entry counting instead of the newest, the block holds whatever follows
    const original = 'sort -t "${sep}" -k1,1nr';
    expect(script).toContain(original);
    expect(verdict(cleared, script.split(original).join('sort -t "${sep}" -k1,1n'))).toBe('failure');
  });

  it('accepts the release stack with wallet_api empty or set to exactly the head', () => {
    expect(verdict(base())).toBe('success');
    const pinned = edit(
      (f) => (f.logs[77] = resolveLog(HEAD, true, { inputs: { ...RELEASE_INPUTS, WALLET_API: HEAD } })),
    );
    expect(verdict(pinned)).toBe('success');
  });

  it('takes the recorders only from the repository variable, as a comma list or a JSON array', () => {
    // a JSON array counts like the comma form
    expect(verdict(edit((f) => (f.recorders = '["releaser", "reader"]')))).toBe('success');
    // a recorder file offered on every ref is never read and never counts
    const result = runGate(edit((f) => (f.recorderFile = JSON.stringify({ recorders: ['releaser'] }))));
    expect(result.status).toBe(0);
    expect(result.calls.filter((call) => call.includes('/contents/'))).toEqual([]);
    expect(script).not.toContain('release-recorders.json');
  });

  it('lists the pull requests into main through the API, never from the event', () => {
    const result = runGate(base());
    expect(result.calls).toContain(`gh api --paginate repos/${REPO}/pulls?state=open&base=main&per_page=100`);
    // the event (and its workflow_run.pull_requests, empty for a run of a branch) is not read
    expect(script).not.toContain('GITHUB_EVENT_PATH');
    expect(workflowText).not.toContain('pull_requests');
  });

  it('posts at most 140 printable ASCII characters and never re-posts the same status, by mutation too', () => {
    const description = (posted: string[]) => statusOf(posted)?.description ?? '';
    // a reason longer than 140 characters
    const f = NEGATIVE['a newer malformed record of the recorder blocks the older pass'];
    const firstRun = runGate(f).posted;
    const first = description(firstRun);
    expect(first.length).toBeGreaterThan(100);
    expect(first.length).toBeLessThanOrEqual(140);
    for (const s of statuses(firstRun)) {
      expect(s.description.length).toBeLessThanOrEqual(140);
      expect(/^[ -~]*$/.test(s.description)).toBe(true);
    }
    // the next sweep finds exactly the posted texts and posts nothing
    const unchanged = {
      ...f,
      current: statuses(firstRun).map((s) => ({
        context: s.context,
        state: s.state,
        description: s.description,
        target_url: s.url,
      })),
    };
    expect(runGate(unchanged).posted).toEqual([]);
    // without the cut, the description exceeds GitHub's limit
    const cut = '  description="${description:0:140}"';
    expect(script).toContain(cut);
    expect(
      description(runGate(f, script.split(cut).join('  description="${description}"')).posted).length,
    ).toBeGreaterThan(140);
    // comparing with the text before the cut, every sweep would post again (GitHub caps statuses per SHA)
    const compare = 'if [ "${current}" = "${state}${sep}${description}" ] && ';
    expect(script).toContain(compare);
    const reposting = script.split(compare).join('if [ "${current}" = "${state}${sep}${4}" ] && ');
    expect(statuses(runGate(unchanged, reposting).posted).map((s) => s.context)).toEqual([CONTEXT]);
  });

  it('posts nothing when there is no pull request into main, and nothing unchanged', () => {
    expect(runGate(edit((f) => (f.pulls = []))).posted).toEqual([]);
    const current = statuses(runGate(base()).posted).map((s) => ({
      context: s.context,
      state: s.state,
      description: s.description,
      target_url: s.url,
    }));
    expect(current).toHaveLength(CONTEXTS.length);
    expect(runGate(edit((f) => (f.current = current))).posted).toEqual([]);
    // a changed item posts only that item
    const changed = current.map((c) =>
      c.context === 'release gate / heavy test runs' ? { ...c, state: 'pending' } : c,
    );
    expect(statuses(runGate(edit((f) => (f.current = changed))).posted).map((s) => s.context)).toEqual([
      'release gate / heavy test runs',
    ]);
  });

  it('re-posts an item whose deciding run changed, but not for a new link to this evaluation, by mutation too', () => {
    // a newer re-run of a failed light run is queued: same state and description as before, another run decides
    const f = NEGATIVE['a re-run of a failed newer light run is queued'];
    const posted = statuses(runGate(f).posted);
    const OLD_RUN = `https://github.com/${REPO}/actions/runs/20`;
    const OLD_EVALUATION = 'https://example.invalid/old-run';
    const current = posted.map((s) => ({
      context: s.context,
      state: s.state,
      description: s.description,
      // the light checks linked an older run; the entries that link the evaluation link an older evaluation
      target_url: s.url.startsWith('https://github.com/')
        ? OLD_RUN
        : s.url === 'https://example.invalid/run'
          ? OLD_EVALUATION
          : s.url,
    }));
    const stale = { ...f, current };
    // the light checks link the run that decides now; the overall status and the records keep their old link
    const reposted = statuses(runGate(stale).posted);
    expect(reposted.map((s) => s.context).sort()).toEqual(
      ['release gate / light checks', 'release gate / Full-stack E2E'].sort(),
    );
    for (const s of reposted.filter((p) => p.context !== 'release gate / Full-stack E2E')) {
      expect({ context: s.context, url: s.url }).toEqual({
        context: s.context,
        url: `https://github.com/${REPO}/actions/runs/12`,
      });
    }
    // a "not started" item links this evaluation: a new evaluation link alone posts nothing
    const notStarted = NEGATIVE['no light run at the head'];
    const notStartedCurrent = statuses(runGate(notStarted).posted).map((s) => ({
      context: s.context,
      state: s.state,
      description: s.description,
      target_url: s.url === 'https://example.invalid/run' ? OLD_EVALUATION : s.url,
    }));
    expect(runGate({ ...notStarted, current: notStartedCurrent }).posted).toEqual([]);
    // mutations: without the link comparison the stale run link stays; comparing every link re-posts every sweep
    const linkCheck = ' && { [ "${own_link}" = "no" ] || [ "${current_url}" = "${url}" ]; }';
    expect(script).toContain(linkCheck);
    expect(statuses(runGate(stale, script.split(linkCheck).join('')).posted)).toEqual([]);
    const ownLink = '  if [ -n "${url}" ] && [ "${url}" != "${RUN_URL:-}" ]; then own_link=yes; fi\n';
    expect(script).toContain(ownLink);
    const everyLink = script.split(ownLink).join('  own_link=yes\n');
    expect(statuses(runGate({ ...notStarted, current: notStartedCurrent }, everyLink).posted).length).toBeGreaterThan(
      0,
    );
  });

  // The mutation proof: each check of the script, removed, lets its negative case pass.
  // [check, the replacements that remove it (original -> replacement), its negative case]
  const MUTATIONS: [string, [string, string][], string][] = [
    [
      'the response times',
      [
        [
          '      list_item "${TIMES_ITEM}" \'endpoints\' scripts/response-times/check.js "${dir}/head"\n',
          '      item "${TIMES_ITEM}" success ok\n',
        ],
      ],
      'a response time is older than 72 hours',
    ],
    [
      'the light checks',
      [
        [
          'workflow_items "${LIGHT_WORKFLOW}" "$2" "push workflow_dispatch" "${LIGHT_ITEM}" "${LIGHT_JOBS[@]}"',
          'item "${LIGHT_ITEM}" success ok',
        ],
      ],
      'no light run at the head',
    ],
    [
      'the heavy test runs',
      [
        [
          '    list_item "${RUNS_ITEM}" \'heavy test runs\' scripts/heavy-runs/check.js "${dir}/head"\n',
          '    item "${RUNS_ITEM}" success ok\n',
        ],
      ],
      'a heavy test run is older than 72 hours',
    ],
    [
      'a failed item fails the overall status',
      [['  if [ "${failures}" -gt 0 ]; then', '  if false; then']],
      'comments unreadable',
    ],
    [
      'a pending item keeps the overall status pending',
      [['  elif [ "${pendings}" -gt 0 ]; then', '  elif false; then']],
      'no light run at the head',
    ],
    [
      // any event: a newer green pull_request run would count
      'only runs of the listed events count',
      [['      | select(((.event // "") as $e | $events | split(" ") | index($e)) != null)\n', '']],
      'a newer green pull_request light run does not replace a failed one',
    ],
    ['only runs of this repository count', [[RUNS_END_JQ, ']']], 'the light run comes from a fork'],
    [
      'the conclusion of the newest run',
      [['if [ "${conclusion}" != "success" ]; then', 'if false; then']],
      'the newest light run failed',
    ],
    // only completed runs count: a run in progress (a re-run of a failed one) hides the failure
    [
      'a newer run in progress fails the condition',
      [[RUNS_END_JQ, `${RUNS_END_JQ.slice(0, -1)} | select(.status == "completed")]`]],
      'a re-run of a failed newer light run is queued',
    ],
    [
      'a newer light run in progress fails the condition',
      [[RUNS_END_JQ, `${RUNS_END_JQ.slice(0, -1)} | select(.status == "completed")]`]],
      'a newer light run at the head is still running',
    ],
    // every cancelled or skipped run dropped: re-running a failed run and cancelling it lets the older success count
    [
      'a re-run that ended cancelled fails the condition',
      [[RUNS_END_JQ, `${RUNS_END_JQ.slice(0, -1)} | select(${DROP_ENDED} | not)]`]],
      'a failed newer light run was re-run and cancelled',
    ],
    [
      'a re-run that ended skipped fails the condition',
      [[RUNS_END_JQ, `${RUNS_END_JQ.slice(0, -1)} | select(${DROP_ENDED} | not)]`]],
      'a failed newer light run was re-run and skipped',
    ],
    // the drop of a cancelled or skipped first attempt (the state before this rule): a run cancelled by hand after one
    // of its independent jobs failed would let the older success count
    [
      'a cancelled first attempt is not dropped',
      [[RUNS_END_JQ, `${RUNS_END_JQ.slice(0, -1)} | select((${DROP_ENDED} and (.run_attempt // 1) <= 1) | not)]`]],
      'a newer first attempt with a failed job was cancelled',
    ],
    [
      'each job by name',
      [['    if [ "${job_state}" != "success" ]; then', '    if false; then']],
      'a light job is missing',
    ],
    [
      'each light job by name',
      [['    if [ "${job_state}" != "success" ]; then', '    if false; then']],
      'a light job failed',
    ],
    [
      'the release records',
      [['  records "$1" "$2"\n', '  for name in "${KIND_ITEMS[@]}"; do item "${name}" success ok; done\n']],
      'no release-review record',
    ],
    ['the writer of a record', [['      [ "${rc}" -eq 0 ] || continue\n', '']], 'the records come from a reader'],
    [
      // any 404 in the output: an HTTP 500 whose body names a 404 would read as "no collaborator"
      'only gh exact HTTP 404 means no collaborator',
      [["grep -Fq '(HTTP 404)'", "grep -Fq '404'"]],
      'a failed permission lookup of a newer recorder lets no older pass count',
    ],
    [
      'a failed lookup lets no older record count',
      [['      if [ "${rc}" -eq 2 ]; then', '      if false; then']],
      'a failed permission lookup of a newer recorder lets no older pass count',
    ],
    [
      // only an all-broken comment would be malformed: one broken marker next to valid records would pass
      'every marker occurrence must be an exact record',
      [['any(segments; exact | not)', 'all(segments; exact | not)']],
      'a broken marker next to valid records makes the comment malformed',
    ],
    [
      'the tag outside the exact marker form is malformed',
      [[' or (tags != ([segments] | length))', '']],
      'a bare record tag next to valid records makes the comment malformed',
    ],
    [
      'a malformed record of a recorder taints',
      [[' or malformed)', ')']],
      'a newer malformed record of the recorder blocks the older pass',
    ],
    [
      'the user type of a record',
      [['      [ "${rtype}" = "User" ] || continue\n', '']],
      'the record comment is by a bot',
    ],
    [
      'the recorder list',
      [
        [LISTED_JQ, ''],
        [RECORDER_SH, ''],
      ],
      'the records come from an unlisted admin',
    ],
    [
      'no list lets no record count',
      [
        [
          '  if [ -z "${recorders}" ]; then\n' +
            '    for kind_item in "${KIND_ITEMS[@]}"; do item "${kind_item}" failure "${recorders_problem}"; done\n' +
            '    return 0\n  fi\n',
          '',
        ],
        ['  [ -n "${recorders}" ] && grep -Fxq -- "${1,,}" <<< "${recorders}"', '  true'],
        [LISTED_JQ, ''],
      ],
      'an empty recorder list',
    ],
    [
      // without the kind list, a record of an unknown kind next to valid records would not make the comment malformed
      'only the two kinds are records',
      [[KIND_JQ, '      | select((.kind | type) == "string")\n']],
      'a recorder record of an unknown kind blocks',
    ],
    [
      // without the result list, a result with a line break would split into a forged pass line
      'only pass and fail are results',
      [[RESULT_JQ, '      | select((.result | type) == "string")\n']],
      'a recorder result with a line break blocks',
    ],
    [
      // jq's index with an array argument matches subsequences: ["release-review"] would pass as a kind, and for
      // another head it never reaches join, so the comment would count as clean instead of blocking
      'a kind is a string compared with ==, never a subsequence',
      [
        [
          KIND_JQ,
          '      | select((.kind as $k | ["release-review", "cloudflare-security-review"] | index($k)) != null)\n',
        ],
      ],
      'a newer recorder record with an array kind for another head blocks the older pass',
    ],
    [
      'a result is a string compared with ==, never a subsequence',
      [[RESULT_JQ, '      | select((.result as $r | ["pass", "fail"] | index($r)) != null)\n']],
      'a newer recorder record with an array result for another head blocks the older pass',
    ],
    [
      'the head is 40 hex digits',
      [
        [
          '      | select((.head | type) == "string" and (.head | test("^[0-9a-f]{40}$")));',
          '      | select((.head | type) == "string");',
        ],
      ],
      'a recorder record with a head that is no SHA blocks',
    ],
    [
      // no text of a stranger may reach the shell: without the jq filter and the kind list, a stranger's kind with a
      // line break and a unit separator forges entries of a recorder
      'no stranger text reaches the shell',
      [
        [LISTED_JQ, ''],
        [KIND_JQ, '      | select((.kind | type) == "string")\n'],
      ],
      'a stranger forges recorder passes with a line break in kind',
    ],
    [
      'one malformed entry invalidates the list',
      [['      recorders=""\n      return 0\n    fi\n    recorders+=', '      continue\n    fi\n    recorders+=']],
      'a recorder list with one malformed entry',
    ],
    [
      'an empty entry invalidates the list',
      [['    if [[ "${raw}" =~ (^|,)[[:space:]]*(,|$) ]]; then', '    if false; then']],
      'a recorder list with an empty entry',
    ],
    [
      'an edited comment taints and its records do not count',
      [
        ['or (.updated_at != .created_at) ', ''],
        ['and .updated_at == .created_at ', ''],
      ],
      'the record comment was edited',
    ],
    [
      'an App-posted comment taints and its records do not count',
      [
        [' or (.performed_via_github_app != null)', ''],
        [' and .performed_via_github_app == null', ''],
      ],
      'the record comment was posted through an app',
    ],
    [
      'a blocked entry of a recorder blocks both kinds',
      [['    if [ -n "${blocked_note}" ]; then', '    if false; then']],
      'an edited record of another recorder blocks its kind',
    ],
    [
      // skip tainted comments: A's own edited fail would vanish, and B's newer pass would pass
      'skip tainted comments',
      [['printf \'%s\\n%s\' "${lines}" "${blocked_entries}"', 'printf \'%s\\n%s\' "${lines}" ""']],
      'A fail, B pass, A edits own fail',
    ],
    [
      // drop A's fail: with the fail check off, the older clean fail next to B's newer pass would not count
      'a fail is never dropped',
      [['    if [ -n "${fail_note}" ]; then', '    if false; then']],
      'A fail then B pass',
    ],
    [
      // only the newest record overall: another recorder's newer pass would override a fail
      'each recorder keeps their own newest record',
      [['      [ -z "${newest_of[${login,,}]+set}" ] || continue\n', '      [ "${#newest_of[@]}" -eq 0 ] || break\n']],
      'A fail then B pass',
    ],
    [
      'any comment of a recorder taints, also one without a record',
      [
        [
          '      | select((.created_at == null) or',
          '      | select((.body // "") | contains($marker)) | select((.created_at == null) or',
        ],
      ],
      'a newer fail edited out blocks the older pass',
    ],
    [
      'the result of a record',
      [['        pass) any_pass="${rid}" ;;', '        pass | fail) any_pass="${rid}" ;;']],
      'a record says fail',
    ],
    [
      // another recorder's pass overrides: without the fail check, B's pass passes over A's fail
      "another recorder's pass never overrides a fail",
      [['    if [ -n "${fail_note}" ]; then', '    if false; then']],
      'A fail then B pass',
    ],
    [
      'the newest entry decides',
      [['sort -t "${sep}" -k1,1nr', 'sort -t "${sep}" -k1,1n']],
      'a newer record withdraws the pass',
    ],
    ['the head of a record', [['select(.head == $head)', 'select(true)']], 'the records name another head'],
    [
      'the full-stack E2E',
      [['  e2e_item "$2"\n', '  item "${E2E_ITEM}" success ok\n']],
      'no app run after the head commit',
    ],
    [
      // without the proof that the run's commit is on the branch it names, a tag run would count
      "the E2E run's commit is on its branch",
      [
        [
          '      jq -r \'.status // ""\' 2> /dev/null) || continue',
          '      jq -r \'.status // ""\' 2> /dev/null) || true',
        ],
        ['    case "${on_branch}" in identical | ahead) ;; *) continue ;; esac\n', ''],
      ],
      'a tag run with a foreign commit does not pass',
    ],
    [
      'the branch staging in the log',
      [['"Branch staging: app', '"Branch [a-z]+: app']],
      'the E2E line names branch develop',
    ],
    [
      'the inputs of the release stack',
      [[' && release_inputs "${log}" "${sha}"; then', '; then']],
      'the E2E overrode front-api',
    ],
    [
      'the head in the log',
      [['wallet-api ${sha}, front-api', 'wallet-api [0-9a-f]{40}, front-api']],
      'the app run logged another wallet-api commit',
    ],
    [
      'the e2e run after the head commit',
      [['      | select((.created_at | fromdateiso8601) >= ($made | fromdateiso8601))]', '      ]']],
      'the app run was created before the head commit',
    ],
    [
      'the e2e run from the app repository',
      [['      | select(.repository.full_name == $repo and .head_repository.full_name == $repo)\n', '']],
      'the app run came from a fork',
    ],
    [
      'the e2e run from a long-lived branch',
      [['      | select(.head_branch == "develop" or .head_branch == "staging" or .head_branch == "main")\n', '']],
      'the app run is of a feature branch',
    ],
    [
      'the e2e run was started by hand',
      [['      | select(.event == "workflow_dispatch")\n', '']],
      'the app run was not started by hand',
    ],
    ['the e2e run succeeded', [['[ "${rconclusion}" = "success" ] && ', '']], 'the app run failed'],
    [
      'the e2e workflow file',
      [['      | select(((.path // "") | split("@")[0]) == $path)\n', '']],
      'the app run is another workflow',
    ],
    ['Resolve heads succeeded', [[' && [ "${jconclusion:-}" = "success" ]', '']], 'Resolve heads failed'],
    ['the summary job succeeded', [[' && [ "${sconclusion}" = "success" ]', '']], 'the E2E summary job failed'],
    [
      // a prefix match would take the summary job of any stack
      'the exact name of the summary job',
      [['[.[] | select(.name == $name)] | first', '[.[] | select(.name | startswith("Full-stack E2E"))] | first']],
      'the E2E summary job names another wallet-api commit',
    ],
  ];

  it('mutation proof: each removed check lets its negative case pass', () => {
    for (const [check, replacements, negative] of MUTATIONS) {
      let mutated = script;
      for (const [original, replacement] of replacements) {
        expect({ check, original, present: script.includes(original) }).toEqual({ check, original, present: true });
        mutated = mutated.split(original).join(replacement);
      }
      // pending or failure, never success
      expect({ check, original: verdict(NEGATIVE[negative]) === 'success' }).toEqual({ check, original: false });
      expect({ check, mutated: verdict(NEGATIVE[negative], mutated) }).toEqual({ check, mutated: 'success' });
    }
  });
});
