// The CI workflow table docs/ci-workflows.md matches the workflow files one to one (test/ci-workflows.fixtures.ts
// names every rule, the live settings, the samples and the measurement method). The first tests check the real
// repository; the others prove each rule with a table or a workflow that breaks it.
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import {
  BRANCHES,
  checkEntry,
  checkSamples,
  checkTable,
  DEFAULT_BRANCH,
  digestOf,
  DISABLED,
  Doc,
  DYNAMIC,
  DynamicEntry,
  expectedLabels,
  formatMean,
  HEADER,
  isCanceller,
  isManualOnly,
  matches,
  meanOf,
  MEASUREMENTS,
  parseCell,
  parseTable,
  Sample,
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

  it('keeps the sample sizes of the recorded measurement (cutoff 2026-12-17T22:14:17Z)', () => {
    const sizes = Object.fromEntries(Object.entries(MEASUREMENTS).map(([file, samples]) => [file, samples.length]));
    expect(sizes).toEqual({
      'auto-release-pr.yaml': 20,
      'breez-lnurl-image.yml': 0,
      'cancel-heavy-wallet-api-heavy.yml': 0,
      'cancel-light-wallet-api-ci.yml': 0,
      'ensure-branches.yml': 6,
      'release-gate-main.yml': 0,
      'release-pr-author.yml': 20,
      'release-pr-status.yml': 20,
      'release-source-branch.yml': 20,
      'wallet-api-ci.yml': 20,
      'wallet-api-dev.yml': 20,
      'wallet-api-heavy.yml': 6,
      'wallet-api-prd.yml': 4,
      'wallet-api-stg.yml': 10,
    });
    expect(DYNAMIC).toEqual({});
    for (const [file, samples] of Object.entries(MEASUREMENTS)) expect(checkSamples(file, samples)).toEqual([]);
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
};
const DISABLED_FILES = new Set(['prd.yml']);
const DYN: Record<string, DynamicEntry> = {
  'dynamic/q': { name: 'Q (GitHub-managed)', main: '—', staging: '—', develop: 'PR' },
};
const MEASURED: Record<string, readonly Sample[]> = {
  'build.yml': [
    [1, 'push', 59],
    [2, 'push', 60],
  ],
  'gate.yml': [[3, 'issue_comment', 2]],
  'hand.yaml': [[4, 'workflow_dispatch', 1]],
  'prd.yml': [[5, 'push', 3600]],
  'idle.yml': [],
  'dynamic/q': [[6, 'pull_request', 1]],
};
const ENTRIES: Record<string, WorkflowEntry> = Object.fromEntries(
  Object.entries(CELLS).map(([f, c]) => [f, { ...c, digest: digestOf(FILES[f]) }]),
);
const OPTS = { measurements: MEASURED, dynamic: DYN, workflows: ENTRIES, disabled: DISABLED_FILES };
const ROW: Record<string, string> = {
  build: '| [Build](../.github/workflows/build.yml) | push + release PR | — | push + PR after Review 1 | 01:00 |',
  gate: '| [Gate](../.github/workflows/gate.yml) | — | — | PR after Review 1 + schedule | 00:02 |',
  hand: '| [Hand](../.github/workflows/hand.yaml) | — | — | — | 00:01 |',
  cancel: '| Cancel: [a](../.github/workflows/cancel-a.yml), [b](../.github/workflows/cancel-b.yml) | — | — | — | — |',
  prd: '| [PRD](../.github/workflows/prd.yml) | — | — | — | 60:00 |',
  idle: '| [Idle](../.github/workflows/idle.yml) | — | — | — | — |',
  dyn: '| Q (GitHub-managed) | — | — | PR | 00:01 |',
};
const md = (rows = Object.values(ROW)) =>
  [`| ${HEADER.join(' | ')} |`, '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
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
    expect(check(replaced('dyn', '00:01 |', '00:01'))).toEqual([]);
  });

  it('fails a workflow file in no row, also one of a combined row', () => {
    has(check(md(others('build'))), 'missing row for build.yml');
    has(check(replaced('cancel', ', [b](../.github/workflows/cancel-b.yml)', '')), 'missing row for cancel-b.yml');
    has(check(md(others('dyn'))), 'missing row for dynamic/q');
  });

  it('fails an extra row: a link to no workflow file, or a row that links nothing and is no GitHub-managed workflow', () => {
    has(check(md([...Object.values(ROW), ROW.build.replace(/build\.yml/g, 'gone.yml')])), 'gone.yml is no file');
    has(check(replaced('build', '../.github/workflows/build.yml', 'build.yml')), 'link build.yml is not');
    has(check(replaced('build', '.github/workflows/build.yml', '.github/workflows/build.json')), 'is not');
    has(check(replaced('dyn', 'Q (GitHub-managed)', 'Old')), '"Old" links no workflow file');
    has(check(md([...Object.values(ROW), '| Notes | — | — | — | — |'])), '"Notes" links no workflow file');
  });

  it('fails any text beside the link in the workflow cell', () => {
    const only = 'must be only [name](link)';
    has(check(replaced('build', '(../.github/workflows/build.yml)', '(../.github/workflows/build.yml) manual')), only);
    has(check(replaced('build', '[Build]', 'Runs by hand too [Build]')), only);
    has(check(replaced('build', '[Build]', '[Build, by hand]')), only);
    has(check(replaced('build', '[Build]', '[Build](x) [Build]')), only);
    has(check(replaced('cancel', 'Cancel: ', '')), only);
    has(check(replaced('cancel', 'Cancel: ', 'Cancel by hand: ')), only);
    has(check(replaced('cancel', 'Cancel: ', 'Manual: ')), only);
    has(check(replaced('cancel', 'Cancel: ', 'Disabled: ')), only);
    has(check(replaced('cancel', 'Cancel: ', 'By hand Cancel: ')), only);
    has(check(replaced('cancel', 'Cancel: ', 'Cancel ')), only);
    has(check(replaced('cancel', 'Cancel: ', 'Cancel:')), only);
    has(check(replaced('cancel', 'Cancel: ', 'cancel: ')), only);
    has(check(replaced('cancel', 'Cancel: ', 'CANCEL: ')), only);
    has(check(replaced('cancel', ', [b]', ' [b]')), only);
    has(check(replaced('cancel', ', [b]', ',[b]')), only);
    const dynamic = { ...DYN, 'dq.yml': { name: 'DQ (GitHub-managed)', ...NO } };
    const withDynamic = replaced('cancel', 'cancel-b.yml)', 'cancel-b.yml), [DQ](../.github/workflows/dq.yml)');
    has(check(withDynamic, FILES, { ...OPTS, dynamic }), 'dq.yml is in the Cancel row but is no canceller');
    const noCancellers =
      '| Cancel: [Hand](../.github/workflows/hand.yaml), [Idle](../.github/workflows/idle.yml) | — | — | — | — |';
    const notCanceller = 'is in the Cancel row but is no canceller';
    const errors = check(md([noCancellers, ...others('hand').filter((r) => r !== ROW.idle)]));
    has(errors, `hand.yaml ${notCanceller}`);
    has(errors, `idle.yml ${notCanceller}`);
    const mixed = check(replaced('cancel', 'cancel-b.yml)', 'cancel-b.yml), [Hand](../.github/workflows/hand.yaml)'));
    has(mixed, `hand.yaml ${notCanceller}`);
    expect(mixed.some((e) => e.includes(`cancel-a.yml ${notCanceller}`))).toBe(false);
    has(check(replaced('cancel', ', [b]', ' and [b]')), only);
    has(check(replaced('cancel', '-b.yml)', '-b.yml) too')), only);
    const single = '| Cancel: [a](../.github/workflows/cancel-a.yml) | — | — | — | — |';
    has(check(md([single, '| [b](../.github/workflows/cancel-b.yml) | — | — | — | — |', ...others('cancel')])), only);
    expect(check(replaced('build', '[Build]', '[Build 2]'))).toEqual([]);
  });

  it('fails a file in two rows', () => {
    has(check(md([...Object.values(ROW), ROW.build])), 'build.yml is in two rows');
    has(check(md([...Object.values(ROW), ROW.dyn])), 'dynamic/q is in two rows');
    has(check(md([...Object.values(ROW), ROW.cancel.replace('cancel-a', 'cancel-b')])), 'cancel-b.yml is in two rows');
  });

  it('fails a swapped, missing or changed branch cell', () => {
    const swapped =
      '| [Build](../.github/workflows/build.yml) | push + PR after Review 1 | — | push + release PR | 01:00 |';
    const errors = check(md([swapped, ...others('build')]));
    has(errors, 'main of build.yml must be: push + release PR');
    has(errors, 'develop of build.yml must be: push + PR after Review 1');
    has(check(replaced('build', '| push + release PR | — |', '| push + release PR | push |')), 'staging of build.yml');
    has(check(replaced('build', '| push + PR after Review 1 |', '| — |')), 'develop of build.yml must be');
    has(check(replaced('build', '| push + release PR |', '| push |')), 'main of build.yml must be');
    has(check(replaced('dyn', '| PR |', '| — |')), 'develop of dynamic/q must be: PR');
    const workflows = { ...ENTRIES, 'cancel-b.yml': { ...ENTRIES['cancel-b.yml'], main: 'push' } };
    has(check(md(), FILES, { ...OPTS, workflows }), 'main of cancel-b.yml must be: push');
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

  it('shows — for a canceller and for a workflow without a sample, else the measured mean', () => {
    has(
      check(replaced('cancel', '| — | — | — | — |', '| — | — | — | 00:01 |')),
      'cancel-a.yml has only skipped jobs: —',
    );
    has(check(md([ROW.idle.replace(/— \|$/, '00:01 |'), ...others('idle')])), 'idle.yml must show — as measured');
    has(check(replaced('build', '01:00', '—')), 'build.yml must show 01:00 as measured, not —');
    has(check(replaced('build', '01:00', '00:59')), 'must show 01:00 as measured');
    has(check(replaced('build', '01:00', '1:00')), 'must show 01:00 as measured');
    has(check(replaced('build', '01:00', '01:00 (2)')), 'must show 01:00 as measured');
    const measurements = { ...MEASURED, 'cancel-a.yml': [[7, 'push', 1]] as Sample[] };
    has(check(md(), FILES, { ...OPTS, measurements }), 'cancel-a.yml, whose jobs only skip');
  });

  it('fails a missing, unknown or invalid measurement', () => {
    const rest = Object.fromEntries(Object.entries(MEASURED).filter(([f]) => f !== 'build.yml'));
    has(check(md(), FILES, { ...OPTS, measurements: rest }), 'no measurement for build.yml');
    const noIdle = Object.fromEntries(Object.entries(MEASURED).filter(([f]) => f !== 'idle.yml'));
    has(check(md(), FILES, { ...OPTS, measurements: noIdle }), 'no measurement for idle.yml');
    const extra = { ...MEASURED, 'gone.yml': [[8, 'push', 1]] as Sample[] };
    has(check(md(), FILES, { ...OPTS, measurements: extra }), 'measurement for gone.yml, which is no workflow');
    const bad: [Sample[], string][] = [
      [[[9, 'push', 0]], 'invalid active seconds of run 9'],
      [[[9, 'push', 1.5]], 'invalid active seconds of run 9'],
      [[[9, 'push', -1]], 'invalid active seconds of run 9'],
      [[[0, 'push', 1]], 'invalid run id 0'],
      [[[9, 'Push!', 1]], 'invalid event of run 9'],
      [
        [
          [9, 'push', 1],
          [9, 'push', 1],
        ],
        'run 9 counted twice',
      ],
      [Array.from({ length: 21 }, (_, i) => [i + 1, 'push', 1] as Sample), '21 samples, at most 20'],
    ];
    for (const [samples, message] of bad) {
      has(check(md(), FILES, { ...OPTS, measurements: { ...MEASURED, 'hand.yaml': samples } }), message);
    }
  });

  it('fails a heading, prose, a wrong header or a row with another number of cells', () => {
    has(check(`# CI workflows\n\n${md()}`), 'the file holds only the table');
    has(check(`${md()}\nSome prose.\n`), 'the file holds only the table');
    has(check(md().replace('| main | staging |', '| staging | main |')), 'table header');
    has(check(md().replace('| Ø mm:ss |', '| Ø mm:ss | n |')), 'table header');
    has(check(''), 'table header');
    has(check(replaced('build', '01:00 |', '01:00 | 2 |')), '6 cells, expected 5');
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

  it('formatMean rounds to the nearest second, half up, as mm:ss', () => {
    expect(formatMean(3.45)).toBe('00:03');
    expect(formatMean(4.5)).toBe('00:05');
    expect(formatMean(59.5)).toBe('01:00');
    expect(formatMean(179.5)).toBe('03:00');
    expect(formatMean(6000)).toBe('100:00');
  });

  it('meanOf is the arithmetic mean of the samples, null without one', () => {
    expect(meanOf(MEASURED['build.yml'])).toBe(59.5);
    expect(meanOf([])).toBeNull();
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
    const { rows, errors } = parseTable(md());
    expect(errors).toEqual([]);
    expect(rows.length).toBe(7);
    expect(rows[0].cells[4]).toBe('01:00');
  });
});
