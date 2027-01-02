// The CI workflow table docs/ci-workflows.md matches the workflow files one to one (test/ci-workflows.fixtures.ts
// names every rule, the live settings and the recorded times). The first tests check the real
// repository; the others prove each rule with a table or a workflow that breaks it.
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import {
  BRANCHES,
  checkEntry,
  checkTable,
  DEFAULT_BRANCH,
  DEPLOY_JOBS,
  digestOf,
  DISABLED,
  Doc,
  DYNAMIC,
  DynamicEntry,
  expectedLabels,
  HEADER,
  isCanceller,
  isManualOnly,
  matches,
  overLimits,
  parseCell,
  partsOf,
  parseTable,
  Reading,
  Readings,
  startsIn,
  timeCell,
  totalCell,
  totalOf,
  WorkflowEntry,
  WORKFLOWS,
} from './ci-workflows.fixtures';

const ROOT = join(__dirname, '..');
const DIR = join(ROOT, '.github', 'workflows');

function repoFiles(): Record<string, Doc> {
  const files: Record<string, Doc> = {};
  for (const name of readdirSync(DIR).sort()) {
    if (/\.ya?ml$/.test(name)) files[name] = parse(readFileSync(join(DIR, name), 'utf8'));
  }
  return files;
}

const has = (errors: string[], part: string) => {
  if (!errors.some((e) => e.includes(part))) throw new Error(`"${part}" not in ${JSON.stringify(errors)}`);
};

describe('docs/ci-workflows.md', () => {
  it('matches every workflow file of the repository', () => {
    const md = readFileSync(join(ROOT, 'docs', 'ci-workflows.md'), 'utf8');
    const files = repoFiles();
    expect(Object.keys(files).length).toBeGreaterThan(0);
    expect(checkTable(md, files)).toEqual([]);
    for (const file of DISABLED) expect(Object.keys(files)).toContain(file);
    for (const [file, { digest }] of Object.entries(WORKFLOWS)) expect(`${file} ${digest}`).toMatch(/ [0-9a-f]{16}$/);
    expect(BRANCHES).toEqual(['main', 'staging', 'develop']);
    expect(DEFAULT_BRANCH).toBe('develop');
  });

  it('names every run and total over a limit of the A38 method', () => {
    expect(overLimits()).toEqual([
      'wallet-api-ci.yml PR: 3.9 min, at most 3',
      'wallet-api-ci.yml develop: 3.7 min, at most 3',
    ]);
    expect(DYNAMIC).toEqual({});
  });

  it('counts every job of a deploying workflow that only checks', () => {
    const files = repoFiles();
    const checks = Object.entries(DEPLOY_JOBS).map(([file, deploying]) => [
      file,
      Object.keys(files[file]?.jobs ?? {}).filter((job) => !deploying.includes(job)),
    ]);
    expect(Object.fromEntries(checks)).toEqual({
      'breez-lnurl-image.yml': ['check', 'key'],
      'wallet-api-dev.yml': [],
      'wallet-api-stg.yml': [],
      'wallet-api-prd.yml': [],
    });
  });

  it('shows no automatic start for the real manual-only, disabled and skip-only workflows', () => {
    for (const [file, doc] of Object.entries(repoFiles())) {
      if (!isManualOnly(doc) && !DISABLED.has(file) && !isCanceller(doc)) continue;
      for (const branch of BRANCHES) expect(`${file} ${branch} ${WORKFLOWS[file][branch]}`).toBe(`${file} ${branch} —`);
    }
  });
});

// A small repository: a push and release workflow with the gate's dispatch, a gate, a manual one, two cancellers, a
// disabled deploy, a workflow whose only job is skipped on its trigger, and a GitHub-managed workflow.
const RELEASE_INTO_MAIN =
  "github.event.pull_request.user.login == 'github-actions[bot]' && github.event.pull_request.head.ref == 'staging' && github.event.pull_request.base.ref == 'main'";
const CANCELLER: Doc = { on: { push: null, pull_request: { types: ['closed'] } }, jobs: { cancel: { if: false } } };
const FILES: Record<string, Doc> = {
  'build.yml': {
    on: {
      push: { branches: ['develop', 'main'] },
      pull_request: { branches: ['main', 'staging'] },
      workflow_dispatch: { inputs: { head: { type: 'string' } } },
    },
    jobs: { a: { if: `github.event_name != 'pull_request' || (${RELEASE_INTO_MAIN})` } },
  },
  'gate.yml': {
    on: { issue_comment: { types: ['created'] }, schedule: [{ cron: '1 * * * *' }], workflow_dispatch: null },
    jobs: { a: { if: "github.event_name == 'schedule' || contains(github.event.comment.body, 'First review with ')" } },
  },
  'hand.yaml': { on: { workflow_dispatch: { inputs: { x: { type: 'string' } } } }, jobs: { a: {} } },
  'cancel-a.yml': CANCELLER,
  'cancel-b.yml': CANCELLER,
  'prd.yml': { on: { push: { branches: ['main'] } }, jobs: { d: {} } },
  'idle.yml': { on: { push: { branches: ['develop'] } }, jobs: { a: { if: "github.event_name == 'schedule'" } } },
  'ship.yml': { on: { push: { branches: ['develop'] } }, jobs: { check: {}, publish: {} } },
};
const NO = { main: '—', staging: '—', develop: '—' };
const CELLS: Record<string, Record<'main' | 'staging' | 'develop', string>> = {
  'build.yml': { main: 'push + release PR', staging: '—', develop: 'push + PR after Review 1' },
  'gate.yml': { main: '—', staging: '—', develop: 'PR after Review 1 + schedule' },
  'hand.yaml': NO,
  'cancel-a.yml': NO,
  'cancel-b.yml': NO,
  'prd.yml': NO,
  'idle.yml': NO,
  'ship.yml': { main: '—', staging: '—', develop: 'push' },
};
const DISABLED_FILES = new Set(['prd.yml']);
const DYN: Record<string, DynamicEntry> = {
  'dynamic/q': { name: 'Q (GitHub-managed)', main: '—', staging: '—', develop: 'PR' },
};
const TIMES: Readings = {
  'build.yml': { PR: { checks: 2.5, runs: 9 }, develop: { checks: 1, runs: 2 }, main: { checks: 1, runs: 1 } },
  'gate.yml': { develop: { checks: 0.3, runs: null } },
  'ship.yml': { develop: { checks: 0.4, deployment: 6, runs: 3 } },
  'dynamic/q': { PR: { checks: 0.1, runs: 1 } },
};
const ENTRIES: Record<string, WorkflowEntry> = Object.fromEntries(
  Object.entries(CELLS).map(([f, c]) => [f, { ...c, digest: digestOf(FILES[f]) }]),
);
const OPTS = {
  readings: TIMES,
  deployJobs: { 'ship.yml': ['publish'] } as Record<string, readonly string[]>,
  dynamic: DYN,
  workflows: ENTRIES,
  disabled: DISABLED_FILES,
};
const ROW: Record<string, string> = {
  build: '| [Build](../.github/workflows/build.yml) | 2.5 min | 1.0 min | – | 1.0 min |',
  gate: '| [Gate](../.github/workflows/gate.yml) | not measured | 0.3 min | – | – |',
  ship: '| [Ship](../.github/workflows/ship.yml) | – | 0.4 min (6.0 min) | – | – |',
  dyn: '| Q (GitHub-managed) | 0.1 min | – | – | – |',
};
const TOTAL_ROW = '| Total | ≥ 2.6 min | 1.7 min | – | 1.0 min |';
const IDLE = 'Starts nothing by itself: `hand.yaml`, `cancel-a.yml`, `cancel-b.yml`, `prd.yml`, `idle.yml`.';
const md = (rows = Object.values(ROW), total = TOTAL_ROW, idle = IDLE) =>
  [`| ${HEADER.join(' | ')} |`, '| --- | --- | --- | --- | --- |', ...rows, total, '', idle, ''].join('\n');
const others = (name: string) =>
  Object.entries(ROW)
    .filter(([k]) => k !== name)
    .map(([, r]) => r);
const replaced = (name: string, from: string, to: string) => md([ROW[name].replace(from, to), ...others(name)]);
const check = (text: string, files = FILES, opts = OPTS) => checkTable(text, files, opts);
const entry = (file: string, cells: Record<string, string>, doc = FILES[file]) =>
  checkEntry(file, doc, { ...NO, ...cells, digest: digestOf(doc) } as WorkflowEntry, DISABLED_FILES);

describe('checkTable', () => {
  it('passes a correct table, also without the closing pipe', () => {
    expect(check(md())).toEqual([]);
    expect(check(replaced('dyn', '0.1 min | – | – | – |', '0.1 min | – | – | –'))).toEqual([]);
  });

  it('fails a workflow file that nothing names', () => {
    has(check(md(others('build'))), 'nothing names build.yml');
    has(check(md(undefined, undefined, IDLE.replace(', `cancel-b.yml`', ''))), 'nothing names cancel-b.yml');
    has(check(md(undefined, undefined, '')), 'nothing names idle.yml');
    has(check(md(others('dyn'))), 'nothing names dynamic/q');
  });

  it('keeps a workflow that starts nothing by itself in the line below the table, and every other one in a row', () => {
    const line = (from: string, to: string) => check(md(undefined, undefined, IDLE.replace(from, to)));
    const hand = '| [Hand](../.github/workflows/hand.yaml) | – | – | – | – |';
    const inRow = check(md([...Object.values(ROW), hand], undefined, IDLE.replace('`hand.yaml`, ', '')));
    has(inRow, 'hand.yaml starts nothing by itself and belongs to the line below the table');
    expect(inRow).toHaveLength(1);
    const inLine = check(md(others('build'), undefined, IDLE.replace('`hand.yaml`', '`hand.yaml`, `build.yml`')));
    has(inLine, 'build.yml starts by itself and needs a row');
    has(line('`hand.yaml`', '`hand.yaml`, `build.yml`'), 'build.yml is named twice');
    has(line('`hand.yaml`', '`hand.yaml`, `gone.yml`'), 'gone.yml is no file');
    has(line('`hand.yaml`', '`hand.yaml`, `hand.yaml`'), 'hand.yaml is named twice');
    for (const [from, to] of [
      ['Starts nothing by itself', 'By hand'],
      ['`hand.yaml`', 'hand.yaml'],
      ['.yml`.', '.yml` and more.'],
    ]) {
      has(line(from, to), 'the file holds only the table and the line');
    }
    has(check(`${IDLE}\n${md(undefined, undefined, '')}`), 'the file holds only the table and the line');
  });

  it('fails an extra row: a link to no workflow file, or a row that links nothing and is no GitHub-managed workflow', () => {
    has(check(md([...Object.values(ROW), ROW.build.replace(/build\.yml/g, 'gone.yml')])), 'gone.yml is no file');
    has(check(replaced('build', '../.github/workflows/build.yml', 'build.yml')), 'link build.yml is not');
    has(check(replaced('build', '.github/workflows/build.yml', '.github/workflows/build.json')), 'is not');
    has(check(replaced('dyn', 'Q (GitHub-managed)', 'Old')), '"Old" links no workflow file');
    has(check(md([...Object.values(ROW), '| Notes | – | – | – | – |'])), '"Notes" links no workflow file');
  });

  it('fails any text beside the link in the workflow cell', () => {
    const only = 'must be only [name](link)';
    has(check(replaced('build', '(../.github/workflows/build.yml)', '(../.github/workflows/build.yml) manual')), only);
    has(check(replaced('build', '[Build]', 'Runs by hand too [Build]')), only);
    has(check(replaced('build', '[Build]', '[Build, by hand]')), only);
    has(check(replaced('build', '[Build]', '[Build](x) [Build]')), only);
    const two = '(../.github/workflows/build.yml), [Gate](../.github/workflows/gate.yml)';
    has(check(replaced('build', '(../.github/workflows/build.yml)', two)), only);
    expect(check(replaced('build', '[Build]', '[Build 2]'))).toEqual([]);
  });

  it('fails a file in two rows', () => {
    has(check(md([...Object.values(ROW), ROW.build])), 'build.yml is named twice');
    has(check(md([...Object.values(ROW), ROW.dyn])), 'dynamic/q is named twice');
  });

  it('fails a swapped, missing or changed time', () => {
    const errors = check(replaced('build', '2.5 min | 1.0 min', '1.0 min | 2.5 min'));
    has(errors, 'PR of build.yml must be: 2.5 min');
    has(errors, 'develop of build.yml must be: 1.0 min');
    has(check(replaced('build', '1.0 min | – |', '1.0 min | 1.0 min |')), 'staging of build.yml must be: –');
    has(check(replaced('build', '2.5 min', '–')), 'PR of build.yml must be: 2.5 min');
    has(check(replaced('build', '2.5 min', '2.5')), 'PR of build.yml must be: 2.5 min');
    has(check(replaced('gate', 'not measured', '–')), 'PR of gate.yml must be: not measured');
    has(check(replaced('gate', 'not measured', '0.2 min')), 'PR of gate.yml must be: not measured');
    has(check(replaced('dyn', '0.1 min', '–')), 'PR of dynamic/q must be: 0.1 min');
  });

  it('keeps the time of a deployment in brackets and that of its checks without them', () => {
    has(check(replaced('ship', ' (6.0 min)', '')), 'develop of ship.yml must be: 0.4 min (6.0 min)');
    has(check(replaced('ship', '(6.0 min)', '6.0 min')), 'develop of ship.yml must be: 0.4 min (6.0 min)');
    has(check(replaced('build', '2.5 min', '(2.5 min)')), 'PR of build.yml must be: 2.5 min');
    // not measured: each part says so, and a deployment alone has no other part
    const both = { ...OPTS, readings: { ...TIMES, 'ship.yml': {} } };
    has(check(md(), FILES, both), 'develop of ship.yml must be: not measured (not measured)');
    has(check(md(), FILES, both), 'Total of develop must be: ≥ 1.3 min');
    const alone = { ...both, deployJobs: { 'ship.yml': ['check', 'publish'] } };
    has(check(md(), FILES, alone), 'develop of ship.yml must be: (not measured)');
    has(check(md(), FILES, alone), 'Total of develop must be: 1.3 min');
    const withTime = (file: string, develop: Reading, deployJobs = OPTS.deployJobs) =>
      check(md(), FILES, { ...OPTS, deployJobs, readings: { ...TIMES, [file]: { develop } } });
    has(withTime('gate.yml', { deployment: 1, runs: 1 }), 'gate.yml develop: brackets without a deployment job');
    has(withTime('gate.yml', { deployment: 1, runs: 1 }), 'gate.yml develop: the time of its checks is missing');
    has(withTime('ship.yml', { deployment: 1, runs: 1 }), 'ship.yml develop: the time of its checks is missing');
    // runs that end before the deployment: the cell says that its time is not measured
    const checksOnly = { ...OPTS, readings: { ...TIMES, 'ship.yml': { develop: { checks: 0.4, runs: 1 } } } };
    expect(check(replaced('ship', '(6.0 min)', '(not measured)'), FILES, checksOnly)).toEqual([]);
    has(check(replaced('ship', ' (6.0 min)', ''), FILES, checksOnly), 'must be: 0.4 min (not measured)');
    const all = { 'ship.yml': ['check', 'publish'] };
    has(withTime('ship.yml', { runs: 1 }, all), 'ship.yml develop: the time of its deployment is missing');
    has(withTime('ship.yml', { checks: 1, deployment: 1, runs: 1 }, all), 'every job carries out the deployment');
    has(withTime('ship.yml', { deployment: 1, runs: 1 }, { 'ship.yml': ['gone'] }), 'ship.yml: no job gone');
  });

  it('fails a wrong, missing or misplaced total', () => {
    has(check(md(undefined, TOTAL_ROW.replace('2.6', '2.5'))), 'Total of PR must be: ≥ 2.6 min');
    has(check(md(undefined, TOTAL_ROW.replace('≥ ', ''))), 'Total of PR must be: ≥ 2.6 min');
    has(check(md(undefined, TOTAL_ROW.replace('1.7', '7.7'))), 'Total of develop must be: 1.7 min');
    has(check(md(undefined, TOTAL_ROW.replace('–', '0.0 min'))), 'Total of staging must be: –');
    has(check(md(undefined, '')), 'the last row must be Total');
    has(check(md([TOTAL_ROW, ...Object.values(ROW)], '')), 'the last row must be Total');
  });

  it('fails a workflow file without a WORKFLOWS entry, and an entry or a DISABLED name without a file', () => {
    const rest = Object.fromEntries(Object.entries(ENTRIES).filter(([f]) => f !== 'hand.yaml'));
    has(check(md(), FILES, { ...OPTS, workflows: rest }), 'WORKFLOWS has no entry for hand.yaml');
    const extra = { ...ENTRIES, 'gone.yml': { ...NO, digest: '' } };
    has(check(md(), FILES, { ...OPTS, workflows: extra }), 'WORKFLOWS entry gone.yml has no file');
    has(check(md(), FILES, { ...OPTS, disabled: new Set(['prd.yml', 'gone.yml']) }), 'DISABLED entry gone.yml');
  });

  it('fails stale startup logic: a changed trigger, branch, path, cron, input or job condition', () => {
    const drift = (doc: Doc) => check(md(), { ...FILES, 'build.yml': doc });
    const build = FILES['build.yml'];
    has(drift({ ...build, on: { ...build.on, push: { branches: ['develop'] } } }), 'build.yml: triggers or job');
    has(drift({ ...build, on: { ...build.on, push: { branches: ['develop', 'main'], paths: ['a'] } } }), 'digest');
    has(drift({ ...build, on: { ...build.on, schedule: [{ cron: '1 * * * *' }] } }), 'digest');
    has(drift({ ...build, on: { ...build.on, workflow_dispatch: null } }), 'digest');
    has(drift({ ...build, on: { ...build.on, pull_request: { branches: ['main'], types: ['closed'] } } }), 'digest');
    has(drift({ ...build, jobs: { a: { if: "github.ref == 'refs/heads/main'" } } }), 'digest');
    has(drift({ ...build, jobs: { a: build.jobs!.a, b: {} } }), 'digest');
    has(check(md(), { ...FILES, 'cancel-b.yml': { ...CANCELLER, jobs: { cancel: { if: true } } } }), 'cancel-b.yml');
  });

  it('fails stale cells even when the digest was updated', () => {
    const build = FILES['build.yml'];
    const developOnly: Doc = { ...build, on: { ...build.on, push: { branches: ['develop'] } } };
    has(entry('build.yml', CELLS['build.yml'], developOnly), 'build.yml main: the YAML gives "release PR"');
    const anyPr: Doc = { ...build, jobs: { a: {} } };
    has(entry('build.yml', CELLS['build.yml'], anyPr), 'build.yml main: the YAML gives "push + PR"');
    has(entry('build.yml', CELLS['build.yml'], anyPr), 'build.yml staging: the YAML gives "PR"');
    const noGate: Doc = { ...build, on: { ...build.on, workflow_dispatch: null } };
    has(entry('build.yml', CELLS['build.yml'], noGate), 'build.yml develop: the YAML gives "push"');
  });

  it('fails a manual-only, disabled, skip-only or skipped-by-condition workflow marked as automatic', () => {
    has(entry('hand.yaml', { develop: 'push' }), 'hand.yaml develop: the YAML gives "—"');
    has(entry('prd.yml', { main: 'push' }), 'prd.yml main: the YAML gives "—"');
    has(entry('cancel-a.yml', { staging: 'push + PR' }), 'cancel-a.yml staging: the YAML gives "—"');
    has(entry('idle.yml', { develop: 'push' }), 'idle.yml develop: the YAML gives "—"');
    has(entry('hand.yaml', { main: 'manual' }), 'unknown label "manual"');
    has(entry('prd.yml', { main: 'disabled' }), 'unknown label "disabled"');
  });

  it('fails branch cells that contradict the YAML', () => {
    expect(entry('build.yml', CELLS['build.yml'])).toEqual([]);
    expect(entry('gate.yml', CELLS['gate.yml'])).toEqual([]);
    has(entry('build.yml', { ...CELLS['build.yml'], main: 'push + PR' }), 'build.yml main: the YAML gives');
    has(entry('build.yml', { ...CELLS['build.yml'], develop: 'push' }), 'build.yml develop');
    has(entry('build.yml', { ...CELLS['build.yml'], staging: 'release PR' }), 'build.yml staging: the YAML gives "—"');
    has(entry('gate.yml', { ...CELLS['gate.yml'], develop: 'schedule + comment' }), 'gate.yml develop');
    has(entry('gate.yml', { ...CELLS['gate.yml'], main: 'schedule' }), 'gate.yml main');
    has(entry('build.yml', { ...CELLS['build.yml'], main: 'push + push' }), 'a label repeats');
    has(entry('build.yml', { ...CELLS['build.yml'], main: 'release PR + push' }), 'labels out of order');
  });

  it('fails an invalid time, and one where nothing runs by itself', () => {
    const withTimes = (readings: Readings) => check(md(), FILES, { ...OPTS, readings: { ...TIMES, ...readings } });
    has(withTimes({ 'gone.yml': { PR: { checks: 1, runs: 1 } } }), 'a time of gone.yml, which is no workflow');
    has(withTimes({ 'cancel-a.yml': { PR: { checks: 1, runs: 1 } } }), 'a time of cancel-a.yml in PR, where nothing');
    has(withTimes({ 'build.yml': { staging: { checks: 1, runs: 1 } } }), 'a time of build.yml in staging');
    for (const checks of [0, -1, NaN, Infinity]) {
      has(withTimes({ 'gate.yml': { develop: { checks, runs: 1 } } }), `gate.yml develop: invalid time ${checks}`);
    }
    // 2.55 would be shown as 2.5 and count as 2.6 in the total
    has(withTimes({ 'build.yml': { PR: { checks: 2.55, runs: 9 } } }), 'build.yml PR: 2.55 has more than one decimal');
    has(
      withTimes({ 'ship.yml': { develop: { checks: 0.4, deployment: 6.04, runs: 3 } } }),
      'ship.yml develop: 6.04 has more than one decimal',
    );
    for (const runs of [0, 1.5]) {
      has(withTimes({ 'gate.yml': { develop: { checks: 1, runs } } }), `invalid number of runs ${runs}`);
    }
  });

  it('fails a heading, prose, a wrong header or a row with another number of cells', () => {
    has(check(`# CI workflows\n\n${md()}`), 'the file holds only the table');
    has(check(`${md()}\nSome prose.\n`), 'the file holds only the table');
    has(check(md().replace('| staging | main |', '| main | staging |')), 'table header');
    has(check(md().replace('| main |', '| main | n |')), 'table header');
    has(check(''), 'table header');
    has(check(replaced('build', '2.5 min |', '2.5 min | 2 |')), '6 cells, expected 5');
  });

  it('fails a table that GitHub does not render as one: no or a wrong separator, a second one, a blank line', () => {
    const separator = '| --- | --- | --- | --- | --- |';
    const missing = 'line 2: a separator of 5 cells must follow the header';
    has(check(md().replace(`${separator}\n`, '')), missing);
    has(check(md().replace(separator, '| --- | --- | --- | --- |')), missing);
    has(check(md([...Object.values(ROW), separator])), '"---" links no workflow file');
    has(check(md().replace(TOTAL_ROW, `\n${TOTAL_ROW}`)), 'a gap splits the table');
    has(check(md().replace(separator, `\n${separator}`)), 'a gap splits the table');
  });
});

describe('expectedLabels', () => {
  it('reads pushes, pull requests by target, release conditions and default-branch events', () => {
    const doc: Doc = {
      on: {
        push: { 'branches-ignore': ['main'] },
        pull_request: null,
        issue_comment: null,
        workflow_run: { workflows: ['Wallet API CI'] },
      },
      jobs: { a: {} },
    };
    expect(expectedLabels('x.yml', doc, 'main')).toEqual(['PR']);
    expect(expectedLabels('x.yml', doc, 'staging')).toEqual(['push', 'PR']);
    expect(expectedLabels('x.yml', doc, 'develop')).toEqual(['push', 'PR', 'comment', 'CI run']);
    expect(expectedLabels('x.yml', { on: 'push' }, 'main')).toEqual([]);
    expect(expectedLabels('x.yml', { on: 'push', jobs: { a: {} } }, 'main')).toEqual(['push']);
    expect(expectedLabels('x.yml', { on: { push: { branches: ['**'] } }, jobs: { a: {} } }, 'main')).toEqual(['push']);
    expect(expectedLabels('x.yml', { on: { push: { branches: ['rel/*'] } }, jobs: { a: {} } }, 'main')).toEqual([]);
    expect(expectedLabels('x.yml', { on: ['workflow_dispatch'], jobs: { a: {} } }, 'develop')).toEqual([]);
    expect(expectedLabels('prd.yml', FILES['prd.yml'], 'main', DISABLED_FILES)).toEqual([]);
    expect(expectedLabels('prd.yml', FILES['prd.yml'], 'main', new Set())).toEqual(['push']);
    expect(expectedLabels('c.yml', CANCELLER, 'develop')).toEqual([]);
    expect(expectedLabels('x.yml', {}, 'develop')).toEqual([]);
  });

  it('reads branch filters as GitHub does: globs, negated patterns, ignores and tags-only pushes', () => {
    expect(matches(null, 'main')).toBe(true);
    expect(matches({ types: ['closed'] }, 'main')).toBe(true);
    expect(matches({ branches: ['**', '!main'] }, 'main')).toBe(false);
    expect(matches({ branches: ['**', '!main'] }, 'develop')).toBe(true);
    expect(matches({ branches: ['!main', 'main'] }, 'main')).toBe(true);
    expect(matches({ branches: ['rel/*'] }, 'rel/a')).toBe(true);
    expect(matches({ branches: ['rel/*'] }, 'rel/a/b')).toBe(false);
    expect(matches({ branches: ['rel/**'] }, 'rel/a/b')).toBe(true);
    expect(matches({ 'branches-ignore': ['main'] }, 'main')).toBe(false);
    expect(matches({ tags: ['v*'] }, 'main')).toBe(false);
    expect(matches({ 'tags-ignore': ['v*'] }, 'develop')).toBe(false);
    expect(matches({ branches: ['main'], tags: ['v*'] }, 'main')).toBe(true);
    const tagsOnly: Doc = { on: { push: { tags: ['v*'] } }, jobs: { a: {} } };
    for (const branch of BRANCHES) expect(expectedLabels('t.yml', tagsOnly, branch)).toEqual([]);
    const negated: Doc = { on: { push: { branches: ['**', '!main'] } }, jobs: { a: {} } };
    expect(expectedLabels('n.yml', negated, 'main')).toEqual([]);
    expect(expectedLabels('n.yml', negated, 'staging')).toEqual(['push']);
    const digest = { digest: digestOf(tagsOnly) };
    has(checkEntry('t.yml', tagsOnly, { ...NO, main: 'push', ...digest }, new Set()), 't.yml main: the YAML gives "—"');
  });

  it('follows job conditions: release pull requests, skipped events, comment and completion filters', () => {
    const release: Doc = {
      on: { pull_request: { branches: ['staging', 'main'] } },
      jobs: { a: { if: RELEASE_INTO_MAIN } },
    };
    expect(expectedLabels('r.yml', release, 'main')).toEqual(['release PR']);
    expect(expectedLabels('r.yml', release, 'staging')).toEqual([]);
    const comments: Doc = {
      on: { issue_comment: null, schedule: [{ cron: '1 * * * *' }] },
      jobs: { a: { if: "contains(github.event.comment.body, 'never posted')" } },
    };
    expect(expectedLabels('c.yml', comments, 'develop')).toEqual([]);
    const runs: Doc = {
      on: { workflow_run: { workflows: ['x'] } },
      jobs: { a: { if: "github.event.workflow_run.conclusion == 'never'" } },
    };
    expect(expectedLabels('w.yml', runs, 'develop')).toEqual([]);
  });

  it('gives the real workflows their canonical cells', () => {
    const files = repoFiles();
    expect(expectedLabels('wallet-api-ci.yml', files['wallet-api-ci.yml'], 'develop')).toEqual([
      'push',
      'PR after Review 1',
    ]);
    expect(expectedLabels('release-gate-main.yml', files['release-gate-main.yml'], 'staging')).toEqual([]);
    expect(expectedLabels('release-gate-main.yml', files['release-gate-main.yml'], 'main')).toEqual(['release PR']);
    expect(expectedLabels('release-gate-main.yml', files['release-gate-main.yml'], 'develop')).toEqual([]);
    expect(expectedLabels('release-pr-status.yml', files['release-pr-status.yml'], 'develop')).toEqual([
      'schedule',
      'CI run',
    ]);
  });
});

describe('helpers', () => {
  it('parseCell reads labels or —', () => {
    expect(parseCell('—').labels).toEqual([]);
    expect(parseCell('push + PR').labels).toEqual(['push', 'PR']);
    expect(parseCell('push, PR').error).toMatch(/unknown label "push, PR"/);
    expect(parseCell('').error).toMatch(/unknown label ""/);
  });

  it('startsIn reads the column of every start', () => {
    const entry = { main: '—', staging: 'release PR', develop: 'PR after Review 1 + schedule' };
    expect(startsIn(entry, 'PR')).toBe(true);
    expect(startsIn(entry, 'develop')).toBe(true);
    expect(startsIn(entry, 'staging')).toBe(true);
    expect(startsIn(entry, 'main')).toBe(false);
    expect(startsIn({ ...entry, develop: 'push' }, 'PR')).toBe(false);
    expect(startsIn({ ...entry, develop: 'PR' }, 'develop')).toBe(false);
    expect(startsIn({ ...entry, develop: '—' }, 'develop')).toBe(false);
  });

  it('timeCell, totalOf and overLimits leave a deployment out of the limits', () => {
    expect(partsOf('wallet-api-dev.yml', repoFiles())).toEqual({ deploys: true, checks: false });
    expect(partsOf('breez-lnurl-image.yml', repoFiles())).toEqual({ deploys: true, checks: true });
    expect(partsOf('wallet-api-ci.yml', repoFiles())).toEqual({ deploys: false, checks: true });
    expect(timeCell(undefined, { deploys: false, checks: true })).toBe('not measured');
    expect(timeCell({ deployment: 5.8, runs: 1 }, { deploys: true, checks: false })).toBe('(5.8 min)');
    expect([totalCell(null, false), totalCell(null, true)]).toEqual(['–', 'not measured']);
    expect([totalCell(2, false), totalCell(2, true)]).toEqual(['2.0 min', '≥ 2.0 min']);
    expect(totalOf('develop', TIMES)).toBe(1.7);
    expect(totalOf('staging', TIMES)).toBeNull();
    expect(overLimits(TIMES)).toEqual([]);
    const many = Object.fromEntries(
      ['a', 'b', 'c', 'd'].map((file) => [file, { main: { checks: 3, deployment: 9, runs: 1 } }]),
    );
    expect(overLimits(many)).toEqual(['Total main: 12.0 min, at most 10']);
    expect(overLimits({ a: { PR: { checks: 3.1, runs: 1 } } })).toEqual(['a PR: 3.1 min, at most 3']);
  });

  it('digestOf covers on and every job condition, and nothing else', () => {
    const doc: Doc = { name: 'x', on: { push: { branches: ['a'] } }, jobs: { j: { if: 'x', steps: [1] } } };
    expect(digestOf(doc)).toMatch(/^[0-9a-f]{16}$/);
    expect(digestOf(doc)).toBe(digestOf({ ...doc, name: 'y', jobs: { j: { if: 'x', steps: [2] } } }));
    expect(digestOf({ on: { b: 1, a: 2 } })).toBe(digestOf({ on: { a: 2, b: 1 } }));
    expect(digestOf(doc)).not.toBe(digestOf({ ...doc, jobs: { j: {} } }));
    expect(digestOf({ on: 'push' })).not.toBe(digestOf({ on: ['push'] }));
    expect(digestOf({})).toBe(digestOf({ on: null, jobs: {} }));
  });

  it('isManualOnly and isCanceller read the YAML', () => {
    expect(isManualOnly(FILES['hand.yaml'])).toBe(true);
    expect(isManualOnly({ on: 'workflow_dispatch' })).toBe(true);
    expect(isManualOnly({ on: ['workflow_dispatch', 'push'] })).toBe(false);
    expect(isManualOnly({})).toBe(false);
    expect(isCanceller(CANCELLER)).toBe(true);
    expect(isCanceller({ jobs: { a: { if: 'false' } } })).toBe(true);
    expect(isCanceller({ jobs: {} })).toBe(false);
    expect(isCanceller({})).toBe(false);
    expect(isCanceller(FILES['idle.yml'])).toBe(false);
  });

  it('parseTable returns the rows of the table', () => {
    const { rows, idle, errors } = parseTable(md());
    expect(errors).toEqual([]);
    expect(idle).toEqual(['hand.yaml', 'cancel-a.yml', 'cancel-b.yml', 'prd.yml', 'idle.yml']);
    expect(rows.length).toBe(5);
    expect(rows[0].cells[4]).toBe('1.0 min');
  });
});
