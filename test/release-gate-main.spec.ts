import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';
import {
  commentContext,
  dispatchContext,
  evaluate,
  interpolate,
  pullRequestContext,
  RELEASE_GATE_GROUP,
  RELEASE_GATE_JOB_IF,
  RELEASE_RECORD_MARKER,
  REPO,
  REQUIRED_CHECK_NAMES,
  scheduleContext,
  workflowRunContext,
} from './workflow-ci-rule.fixtures';

// The release gate of main (A38 stage 3, CONTRIBUTING.md "Test and review protocol"): release-gate-main.yml runs
// scripts/release-gate-main.sh, which posts the status "Release gate (main)" on the head of every open pull request into
// main. This test pins the workflow, evaluates its condition, and runs the script against recorded GitHub answers
// through a stand-in `gh` (needs bash and jq, as the GitHub runner has them). Each condition of the gate has a negative
// case, and each check of the script a mutation: with the check removed, its negative case passes, so this test fails
// for every removed check.

type Mapping = Record<string, unknown>;

const root = join(__dirname, '..');
const workflowFile = join(root, '.github', 'workflows', 'release-gate-main.yml');
const scriptFile = join(root, 'scripts', 'release-gate-main.sh');
const readYaml = (file: string) => parse(readFileSync(file, 'utf8')) as Mapping;
const script = readFileSync(scriptFile, 'utf8');
const workflowText = readFileSync(workflowFile, 'utf8');

const CONTEXT = 'Release gate (main)';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** The names of a bash array of the script, such as HEAVY_JOBS=('A' 'B'). */
function scriptArray(name: string): string[] {
  const match = new RegExp(`^${name}=\\(([^)]*)\\)$`, 'm').exec(script);
  if (!match) throw new Error(`no array ${name}`);
  return [...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

function jobNames(file: string): string[] {
  const jobs = readYaml(join(root, '.github', 'workflows', file)).jobs as Record<string, Mapping>;
  return Object.values(jobs).map((job) => String(job.name));
}

describe('release gate of main: the workflow', () => {
  const workflow = readYaml(workflowFile);
  const job = (workflow.jobs as Record<string, Mapping>).gate;
  const steps = job.steps as Mapping[];

  it('runs from the default branch on the completions, record comments, a sweep and by hand', () => {
    expect(workflow.name).toBe('Release gate (main)');
    expect(workflow.on).toEqual({
      // the verdict run of the release pull request into main
      pull_request: { branches: ['staging', 'main'], types: ['opened', 'synchronize', 'reopened'] },
      workflow_run: {
        workflows: ['Wallet API heavy suites', 'Wallet API CI', 'Release source branch'],
        types: ['completed'],
      },
      issue_comment: { types: ['created', 'edited', 'deleted'] },
      schedule: [{ cron: '*/10 * * * *' }],
      workflow_dispatch: null,
    });
    // the followed workflows exist under these names
    for (const [file, name] of [
      ['wallet-api-heavy.yml', 'Wallet API heavy suites'],
      ['wallet-api-ci.yml', 'Wallet API CI'],
      ['release-source-branch.yml', 'Release source branch'],
    ]) {
      expect({ file, name: readYaml(join(root, '.github', 'workflows', file)).name }).toEqual({ file, name });
    }
  });

  it('reads, posts statuses and writes nothing else', () => {
    expect(workflow.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
      statuses: 'write',
    });
    expect(workflow.concurrency).toEqual({ group: RELEASE_GATE_GROUP, 'cancel-in-progress': false });
    expect(job.if).toBe(RELEASE_GATE_JOB_IF);
    expect(job['timeout-minutes']).toBe(3);
    expect(job.name).toBe('Judge pull requests into main');
  });

  it('checks out only the default branch, without credentials, and runs the script of that branch', () => {
    expect(steps).toHaveLength(2);
    expect(String(steps[0].uses)).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    // the default branch also on pull_request, where the checkout's default would be the pull request's merge commit
    expect(steps[0].with).toEqual({
      ref: '${{ github.event.repository.default_branch }}',
      'persist-credentials': false,
    });
    expect(steps[1].run).toBe('bash scripts/release-gate-main.sh');
    expect(Object.keys(steps[1].env as Mapping).sort()).toEqual([
      'EVENT_NAME',
      'GH_TOKEN',
      'PR_BASE_REF',
      'PR_HEAD_REF',
      'PR_HEAD_REPO',
      'PR_HEAD_SHA',
      'RELEASE_RECORDERS',
      'REPO',
      'RUN_URL',
    ]);
    expect((steps[1].env as Mapping).PR_HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}');
    expect((steps[1].env as Mapping).EVENT_NAME).toBe('${{ github.event_name }}');
    // who may record: only the repository variable, which only an admin can change
    expect((steps[1].env as Mapping).RELEASE_RECORDERS).toBe('${{ vars.A38_RELEASE_RECORDERS }}');
    expect(existsSync(join(root, '.github', 'release-recorders.json'))).toBe(false);
  });

  it('starts nothing: no workflow, no heavy suite, no re-run', () => {
    const start =
      /\bgh\s+workflow\s+run\b|\bgh\s+run\s+rerun\b|\/dispatches\b|\/rerun|\bnpm\b|\bnpx\b|wallet-api-heavy\.ya?ml\s+--ref/;
    expect(start.test(script)).toBe(false);
    // what the workflow runs (its comments name the manual start of the heavy suites for people)
    expect(steps.some((step) => start.test(String(step.run ?? '')))).toBe(false);
  });

  it('requires every heavy job and every light check by name', () => {
    expect(scriptArray('HEAVY_JOBS')).toEqual(jobNames('wallet-api-heavy.yml'));
    expect(scriptArray('LIGHT_JOBS')).toEqual(jobNames('wallet-api-ci.yml'));
    expect(scriptArray('LIGHT_JOBS')).toEqual(REQUIRED_CHECK_NAMES);
    expect(scriptArray('KINDS')).toEqual(['release-review', 'cloudflare-security-review']);
    expect(script).toContain("E2E_WORKFLOW='full-stack-e2e.yml'");
    expect(script).toContain("CONTEXT='Release gate (main)'");
    expect(script).toContain(`MARKER='${RELEASE_RECORD_MARKER}'`);
  });
});

describe('release gate of main: when its job runs', () => {
  const run = (context: Record<string, unknown>) => Boolean(evaluate(RELEASE_GATE_JOB_IF, context));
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
    ['a record of a user on a pull request', commentContext({ body: `text\n${record}` })],
  ];
  const idle: [string, Record<string, unknown>][] = [
    // a start on another ref would run that ref's workflow file; the default branch's definition refuses it
    ['a manual start on a feature branch', dispatchOn('feature/x')],
    ['a manual start on staging', dispatchOn('staging')],
    ['an edit of a comment without a record', edited('looks better', 'looks good')],
    ['a cancelled run', workflowRunContext({ event: 'workflow_dispatch', conclusion: 'cancelled', branch: 'staging' })],
    ['a skipped signal', workflowRunContext({ event: 'pull_request', conclusion: 'skipped', branch: 'staging' })],
    ['a run of a feature branch', workflowRunContext({ event: 'workflow_dispatch', conclusion: 'success' })],
    ['a run of develop', workflowRunContext({ event: 'push', conclusion: 'success', branch: 'develop' })],
    ['a comment without a record', commentContext({ body: 'looks good' })],
    ['a record of a bot', commentContext({ body: record, userType: 'Bot', login: 'github-actions[bot]' })],
    ['a record on an issue', commentContext({ body: record, onPullRequest: false })],
  ];

  it('runs for the sweep, a manual start, a finished run on staging and a record comment of a user', () => {
    for (const [name, context] of busy) {
      expect({ name, run: run(context), group: group(context) }).toEqual({
        name,
        run: true,
        group: 'release-gate-main',
      });
    }
  });

  // a pull_request event (with a run id for an idle group)
  const prEvent = (pr: Parameters<typeof pullRequestContext>[0]) => {
    const context = pullRequestContext(pr);
    (context.github as Mapping).run_id = 95;
    return context;
  };

  it('runs the verdict run for the release pull request into main, in a group of that pull request', () => {
    // any author: a person's pull request from staging gets a real verdict as well
    for (const author of ['github-actions[bot]', 'someone']) {
      const context = prEvent({ number: 125, head: 'staging', base: 'main', author });
      expect({ author, run: run(context), group: group(context) }).toEqual({
        author,
        run: true,
        group: 'release-gate-main-pr-125',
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
      expect({ name, run: run(context), group: group(context) }).toEqual({
        name,
        run: false,
        group: 'release-gate-main-idle-95',
      });
    }
  });

  it('takes no runner and joins no shared group for anything else', () => {
    for (const [name, context] of idle) {
      const github = context.github as Mapping;
      expect({ name, run: run(context), group: group(context) }).toEqual({
        name,
        run: false,
        group: `release-gate-main-idle-${String(github.run_id)}`,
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
  // the app's full-stack E2E runs, and the raw log of a job
  '  repos/DFXswiss/app/actions/workflows/full-stack-e2e.yml/runs*) answer app-runs.json ;;',
  '  repos/DFXswiss/app/actions/jobs/*/logs) id="${path%/logs}"; answer "log-${id##*/}.txt" ;;',
  '  repos/*/pulls*) answer pulls.json ;;',
  '  repos/*/actions/workflows/wallet-api-ci.yml/runs*) answer light-runs.json ;;',
  '  repos/*/actions/workflows/wallet-api-heavy.yml/runs*) answer heavy-runs.json ;;',
  '  repos/*/actions/runs/*/jobs*) id="${path#*/actions/runs/}"; answer "jobs-${id%%/*}.json" ;;',
  '  repos/*/commits/*/status*) answer status.json ;;',
  '  repos/*/commits/*) answer commit.json ;;',
  '  repos/*/issues/*/comments*) answer comments.json ;;',
  '  repos/*/collaborators/*/permission) login="${path#*/collaborators/}"; answer "permission-${login%/permission}.json" ;;',
  '  *) echo "unexpected api $*" >&2; exit 2 ;;',
  'esac',
].join('\n');

interface Run {
  id: number;
  conclusion?: string;
  status?: string;
  event?: string;
  created_at?: string;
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
  heavyRuns: Run[] | null;
  jobs: Record<number, Mapping[] | null>;
  comments: Comment[] | null;
  permissions: Record<string, string>;
  // the app's full-stack E2E runs (the list answer; null: unreadable) and the raw job logs by job id
  appRuns: Mapping[] | null;
  logs: Record<number, string>;
  commitDate: string | null;
  current: Mapping[];
}

const okJobs = (names: string[]) => names.map((name) => ({ name, conclusion: 'success' }));
const SHA_APP = 'c'.repeat(40);
const SHA_API = 'd'.repeat(40);
const SHA_FRONT = 'e'.repeat(40);
/**
 * A log of "Resolve heads" as GitHub returns it: a timestamp on every line, CRLF line ends, and the step's script with
 * its unexpanded echo line before the line it prints.
 */
function resolveLog(walletApi: string, printed = true): string {
  return [
    '2026-12-12T11:30:01.0000000Z ##[group]Run set -euo pipefail',
    '2026-12-12T11:30:01.0000001Z \u001b[36;1mecho "Branch ${BRANCH}: app ${app}, API ${api}, wallet-api ${wallet_api}, front-api ${front_api}"\u001b[0m',
    ...(printed
      ? [
          `2026-12-12T11:30:05.1234567Z Branch staging: app ${SHA_APP}, API ${SHA_API}, wallet-api ${walletApi}, front-api ${SHA_FRONT}`,
        ]
      : []),
    '2026-12-12T11:30:05.2000000Z ##[endgroup]',
    '',
  ].join('\r\n');
}
const LIGHT = ['Format', 'Lint', 'Build', 'Test'];
const HEAVY = ['Architecture', 'Sync tests', 'Spark tests'];

function rec(kind: string, result = 'pass', extra: Mapping = {}, head = HEAD): string {
  return `${RELEASE_RECORD_MARKER}${JSON.stringify({ kind, head, result, ...extra })} -->`;
}

function base(): Fixture {
  return {
    // logins compare without letter case; the comma form with spaces
    recorders: ' Releaser , reader',
    recorderFile: null,
    pulls: [{ number: 125, head: { sha: HEAD } }],
    lightRuns: [{ id: 11, event: 'pull_request', created_at: '2026-12-12T11:00:00Z' }],
    heavyRuns: [{ id: 21, event: 'workflow_dispatch', created_at: '2026-12-12T11:10:00Z' }],
    jobs: {
      11: okJobs(LIGHT),
      21: okJobs(HEAVY),
      31: [
        { id: 77, name: 'Resolve heads', conclusion: 'success' },
        { id: 78, name: 'Full-stack E2E', conclusion: 'success' },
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
    permissions: { releaser: 'write', reader: 'read', 'github-actions[bot]': 'write', unlisted: 'admin' },
    appRuns: [
      {
        id: 31,
        repository: { full_name: 'DFXswiss/app' },
        head_repository: { full_name: 'DFXswiss/app' },
        head_branch: 'staging',
        path: '.github/workflows/full-stack-e2e.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'success',
        created_at: '2026-12-12T11:30:00Z',
      },
    ],
    logs: { 77: resolveLog(HEAD) },
    commitDate: '2026-12-12T10:00:00Z',
    current: [],
  };
}

function runGate(
  f: Fixture,
  body = script,
  extraEnv: Record<string, string> = {},
): { status: number | null; posted: string[]; calls: string[]; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'release-gate-'));
  try {
    const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
    writeFileSync(join(dir, 'gh'), fakeGh);
    chmodSync(join(dir, 'gh'), 0o755);
    write('pulls.json', f.pulls);
    const runs = (list: Run[]) => ({
      workflow_runs: list.map((r) => ({ status: 'completed', conclusion: 'success', ...r })),
    });
    if (f.lightRuns) write('light-runs.json', runs(f.lightRuns));
    if (f.heavyRuns) write('heavy-runs.json', runs(f.heavyRuns));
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
    if (f.appRuns) write('app-runs.json', { workflow_runs: f.appRuns });
    for (const [id, text] of Object.entries(f.logs)) writeFileSync(join(dir, `log-${id}.txt`), text);
    if (f.commitDate) write('commit.json', { commit: { committer: { date: f.commitDate } } });
    write('status.json', { statuses: f.current });
    writeFileSync(join(dir, 'script.sh'), body);
    const result = spawnSync('bash', [join(dir, 'script.sh')], {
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

/** The state the gate posted for the head, or "none". */
function verdict(f: Fixture, body = script): string {
  const result = runGate(f, body);
  if (result.status !== 0) throw new Error(`the gate failed: ${result.output}`);
  const line = result.posted.find((p) => p.includes(`repos/${REPO}/statuses/${HEAD}`));
  if (!line) return 'none';
  expect(line).toContain(`context=${CONTEXT}`);
  return /state=(\w+)/.exec(line)?.[1] ?? 'none';
}

function edit(change: (f: Fixture) => void): Fixture {
  const f = base();
  change(f);
  return f;
}

// One negative case per condition of the gate. Each must fail the status.
const NEGATIVE: Record<string, Fixture> = {
  'no light run at the head': edit((f) => (f.lightRuns = [])),
  'light runs unreadable': edit((f) => (f.lightRuns = null)),
  'the newest light run failed': edit((f) => {
    f.lightRuns!.push({ id: 12, conclusion: 'failure', created_at: '2026-12-12T11:05:00Z' });
    f.jobs[12] = okJobs(LIGHT);
  }),
  'a light job failed': edit((f) => (f.jobs[11]![3] = { name: 'Test', conclusion: 'failure' })),
  'a light job is missing': edit((f) => (f.jobs[11] = okJobs(['Format', 'Lint', 'Build']))),
  'a light job was skipped': edit((f) => (f.jobs[11]![0] = { name: 'Format', conclusion: 'skipped' })),
  'no heavy run at the head': edit((f) => (f.heavyRuns = [])),
  'heavy runs unreadable': edit((f) => (f.heavyRuns = null)),
  'heavy jobs unreadable': edit((f) => (f.jobs[21] = null)),
  // the jobs of the failed run are recorded as passed, so only the run's conclusion fails it
  'the newest heavy run failed': edit((f) => {
    f.heavyRuns!.push({
      id: 22,
      event: 'workflow_dispatch',
      conclusion: 'failure',
      created_at: '2026-12-12T11:20:00Z',
    });
    f.jobs[22] = okJobs(HEAVY);
  }),
  'the heavy run was not started by hand': edit((f) => (f.heavyRuns![0].event = 'workflow_call')),
  'a heavy job is missing': edit((f) => (f.jobs[21] = okJobs(['Architecture', 'Sync tests']))),
  'a heavy job failed': edit((f) => (f.jobs[21]![2] = { name: 'Spark tests', conclusion: 'failure' })),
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
  'no app run after the head commit': edit((f) => (f.appRuns = [])),
  'app runs unreadable': edit((f) => (f.appRuns = null)),
  'the app run logged another wallet-api commit': edit((f) => (f.logs[77] = resolveLog(OTHER))),
  // only the step's script names wallet-api, with ${wallet_api} unexpanded
  'the log holds only the unexpanded script line': edit((f) => (f.logs[77] = resolveLog(HEAD, false))),
  'the Resolve heads log is unreadable': edit((f) => (f.logs = {})),
  'the app jobs are unreadable': edit((f) => (f.jobs[31] = null)),
  'Resolve heads failed': edit((f) => (f.jobs[31]![0] = { id: 77, name: 'Resolve heads', conclusion: 'failure' })),
  'the app run failed': edit((f) => (f.appRuns![0].conclusion = 'failure')),
  'the app run was not started by hand': edit((f) => (f.appRuns![0].event = 'push')),
  'the app run is another workflow': edit((f) => (f.appRuns![0].path = '.github/workflows/visual.yml')),
  'the app run came from a fork': edit((f) => (f.appRuns![0].head_repository = { full_name: 'someone/app' })),
  'the app run is of a feature branch': edit((f) => (f.appRuns![0].head_branch = 'feature/x')),
  'the app run was created before the head commit': edit((f) => (f.appRuns![0].created_at = '2026-12-12T09:00:00Z')),
  'the head commit date is unreadable': edit((f) => (f.commitDate = null)),
};

describeScript('release gate of main: the script', () => {
  it('passes when every condition holds on exactly the head', () => {
    const result = runGate(base());
    expect(result.status).toBe(0);
    expect(result.posted).toHaveLength(1);
    expect(result.posted[0]).toContain(`repos/${REPO}/statuses/${HEAD}`);
    expect(result.posted[0]).toContain('state=success');
    expect(result.posted[0]).toContain(`context=${CONTEXT}`);
  });

  it('fails the status for every unmet condition', () => {
    for (const [name, fixture] of Object.entries(NEGATIVE)) {
      expect({ name, state: verdict(fixture) }).toEqual({ name, state: 'failure' });
    }
  });

  it('ignores a cancelled newest run and an older failed one', () => {
    const f = edit((g) => {
      g.heavyRuns!.unshift({
        id: 20,
        event: 'workflow_dispatch',
        conclusion: 'failure',
        created_at: '2026-12-12T10:30:00Z',
      });
      g.heavyRuns!.push({
        id: 23,
        event: 'workflow_dispatch',
        conclusion: 'cancelled',
        created_at: '2026-12-12T11:40:00Z',
      });
    });
    expect(verdict(f)).toBe('success');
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
    PR_HEAD_SHA: HEAD,
    PR_HEAD_REF: 'staging',
    PR_BASE_REF: 'main',
    PR_HEAD_REPO: REPO,
  };
  const verdictRun = (f: Fixture, env: Record<string, string> = {}, body = script) =>
    runGate(f, body, { ...VERDICT_ENV, ...env });

  it('verdict run: the job passes only when stage 3 holds for the head, and posts the status either way', () => {
    const pass = verdictRun(base());
    expect(pass.status).toBe(0);
    expect(pass.posted.some((p) => p.includes('state=success'))).toBe(true);
    for (const [name, fixture] of Object.entries(NEGATIVE)) {
      const result = verdictRun(fixture);
      expect({
        name,
        status: result.status,
        failurePosted: result.posted.some((p) => p.includes('state=failure')),
      }).toEqual({ name, status: 1, failurePosted: true });
    }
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
    // a head that is no open pull request into main gets no verdict
    expect(verdictRun(base(), { PR_HEAD_SHA: OTHER }).status).toBe(1);
    expect(verdictRun(base(), { PR_HEAD_SHA: 'not-a-sha' }).status).toBe(1);
    expect(verdictRun(edit((f) => (f.pulls = []))).status).toBe(1);
    // every other trigger ends green, also when stage 3 does not hold
    expect(runGate(NEGATIVE['no heavy run at the head']).status).toBe(0);
  });

  it('mutation proof of the verdict run: each removed check lets a failing case pass', () => {
    const cases: [string, string, string, Fixture, Record<string, string>][] = [
      [
        'the verdict',
        '  if [ "${state_of[${PR_HEAD_SHA}]}" != "success" ]; then',
        '  if false; then',
        NEGATIVE['no heavy run at the head'],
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
    const original = ' && [ "${tainted}" != "false" ] && recorder "${login}"; then';
    expect(script).toContain(original);
    const mutated = script.split(original).join(' && [ "${tainted}" != "false" ]; then');
    expect(verdict(strangers, mutated)).toBe('failure');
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

  it('posts nothing when there is no pull request into main, and nothing unchanged', () => {
    expect(runGate(edit((f) => (f.pulls = []))).posted).toEqual([]);
    const description = `Light checks, heavy suites, full-stack E2E and both release records pass on ${HEAD.slice(0, 12)}.`;
    expect(runGate(edit((f) => (f.current = [{ context: CONTEXT, state: 'success', description }]))).posted).toEqual(
      [],
    );
  });

  // The mutation proof: each check of the script, removed, lets its negative case pass.
  // [check, the replacements that remove it (original -> replacement), its negative case]
  const MUTATIONS: [string, [string, string][], string][] = [
    [
      'the light checks',
      [['workflow_green "light checks" "${LIGHT_WORKFLOW}" "$2" no "${LIGHT_JOBS[@]}"', 'met=$((met + 1))']],
      'no light run at the head',
    ],
    [
      'the heavy suites',
      [['workflow_green "heavy suites" "${HEAVY_WORKFLOW}" "$2" yes "${HEAVY_JOBS[@]}"', 'met=$((met + 1))']],
      'no heavy run at the head',
    ],
    [
      'the manual start of the heavy suites',
      [['if [ "${manual}" = "yes" ] && [ "${event}" != "workflow_dispatch" ]; then', 'if false; then']],
      'the heavy run was not started by hand',
    ],
    [
      'the conclusion of the newest run',
      [['if [ "${conclusion}" != "success" ]; then', 'if false; then']],
      'the newest heavy run failed',
    ],
    ['each job by name', [['length > 0 and all(.conclusion == "success")', 'true']], 'a heavy job is missing'],
    [
      'the release records',
      [['for kind in "${KINDS[@]}"; do', 'met=$((met + 2)); for kind in; do']],
      'no release-review record',
    ],
    ['the writer of a record', [['      writer "${login}" || continue\n', '']], 'the records come from a reader'],
    [
      'the user type of a record',
      [['      [ "${rtype}" = "User" ] || continue\n', '']],
      'the record comment is by a bot',
    ],
    ['the recorder list', [['      recorder "${login}" || continue\n', '']], 'the records come from an unlisted admin'],
    [
      'no list lets no record count',
      [
        ['  if [ -z "${recorders}" ]; then\n    reason "${recorders_problem}"\n    return 0\n  fi\n', ''],
        ['  [ -n "${recorders}" ] && grep -Fxq -- "${1,,}" <<< "${recorders}"', '  true'],
      ],
      'an empty recorder list',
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
      'an edited record taints its kind',
      [['($c.updated_at != $c.created_at)', 'false']],
      'the record comment was edited',
    ],
    [
      'a record through an app taints its kind',
      [['($c.performed_via_github_app != null)', 'false']],
      'the record comment was posted through an app',
    ],
    [
      'a tainted record of a recorder blocks its kind',
      [['    if [ -n "${tainted_id}" ]; then', '    if false; then']],
      'an edited record of another recorder blocks its kind',
    ],
    ['the result of a record', [['if [ "${result}" != "pass" ]; then', 'if false; then']], 'a record says fail'],
    [
      'the newest record decides',
      [['| sort_by(.created, .id) | reverse |', '| sort_by(.created, .id) |']],
      'a newer record withdraws the pass',
    ],
    [
      'the head of a record',
      [['select(type == "object" and .head == $head)', 'select(type == "object")']],
      'the records name another head',
    ],
    ['the full-stack E2E', [['  e2e_green "$2"\n', '  met=$((met + 1))\n']], 'no app run after the head commit'],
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
      'the e2e run succeeded and was started by hand',
      [
        [
          'select(.event == "workflow_dispatch" and .status == "completed" and .conclusion == "success")',
          'select(true)',
        ],
      ],
      'the app run failed',
    ],
    [
      'the e2e workflow file',
      [['      | select(((.path // "") | split("@")[0]) == $path)\n', '']],
      'the app run is another workflow',
    ],
    [
      'Resolve heads succeeded',
      [['select(.name == "Resolve heads" and .conclusion == "success")', 'select(.name == "Resolve heads")']],
      'Resolve heads failed',
    ],
    [
      'the count of met conditions',
      [['if [ "${#reasons[@]}" -gt 0 ] || [ "${met}" -ne "${CONDITIONS}" ]; then', 'if [ "${met}" -lt 0 ]; then']],
      'comments unreadable',
    ],
  ];

  it('mutation proof: each removed check lets its negative case pass', () => {
    for (const [check, replacements, negative] of MUTATIONS) {
      let mutated = script;
      for (const [original, replacement] of replacements) {
        expect({ check, original, present: script.includes(original) }).toEqual({ check, original, present: true });
        mutated = mutated.split(original).join(replacement);
      }
      expect({ check, original: verdict(NEGATIVE[negative]) }).toEqual({ check, original: 'failure' });
      expect({ check, mutated: verdict(NEGATIVE[negative], mutated) }).toEqual({ check, mutated: 'success' });
    }
  });
});
