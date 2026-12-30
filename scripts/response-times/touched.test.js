'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main } = require('./check');
const { listEndpoints } = require('./routes');
const { DEFAULT_MAX_MS } = require('./maximum');
const { codeByEndpoint, mergedTree } = require('./touched');
const { ROOT } = require('./update');

const HEADER = 'endpoint,duration_ms,measured_at,ignored_until,max_ms,max_reason\n';
const DEFAULT = `,${DEFAULT_MAX_MS},`;
const SLOW = (DEFAULT_MAX_MS * 2).toFixed(1);
const FILES = {
  'src/app-setup.ts': `app.setGlobalPrefix('v1'); SwaggerModule.setup('v1/docs', app, document);`,
  'src/a/a.controller.ts': `
    import { AService } from './a.service';
    import { limit } from '../common/limit';
    @Controller('a') export class A {
      constructor(private readonly service: AService) {}
      @Get('one') one() { return this.service.one(limit(1)); }
      @Get('two') two() { return this.service.two(); }
    }`,
  'src/a/a.service.ts': `
    import { deep } from './deep';
    export class AService {
      one(n: number) { return n; }
      two() { return deep(); }
      other() { return 3; }
    }`,
  'src/a/deep.ts': 'export function deep() { return 2; }',
  'src/common/limit.ts': 'export const limit = (n: number) => n;',
  'package-lock.json': '{}',
  'docs/response-times.csv': `${HEADER}GET /v1/a/one,0,0,${DEFAULT}\nGET /v1/a/two,5.0,2026-01-01T00:00:00.000Z,${DEFAULT}\n`,
};

// The endpoints that are due after `edits` (file -> [from, to]) on a branch, and the report. `added` are new files;
// one with null is removed.
function change(edits, isCommitted = true, added = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: root });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const run = (...args) => {
    const lines = [];
    const code = main(['--root', root, '--base', 'base', ...args], { log: (line) => lines.push(line) });
    return { code, text: lines.join('\n') };
  };
  try {
    for (const [file, text] of Object.entries(FILES)) write(file, text);
    git('init', '-q', '-b', 'base');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'change');
    for (const [file, [from, to]] of Object.entries(edits)) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      assert.ok(text.includes(from), from);
      write(file, text.replace(from, to));
    }
    for (const [file, text] of Object.entries(added)) {
      if (text === null) fs.rmSync(path.join(root, file));
      else write(file, text);
    }
    if (Object.keys(added).length) git('add', '.');
    if (isCommitted) git('commit', '-q', '-a', '--allow-empty', '-m', 'change');
    return { ...run(), due: run('--due').text.split('\n').filter(Boolean) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a change of a handler, or of what it calls itself, touches its endpoint only', () => {
  assert.deepEqual(change({ 'src/a/a.controller.ts': ['limit(1)', 'limit(2)'] }).due, ['GET /v1/a/one']);
  assert.deepEqual(change({ 'src/a/a.service.ts': ['return n;', 'return n + 1;'] }).due, ['GET /v1/a/one']);
  assert.deepEqual(change({ 'src/a/a.service.ts': ['return deep();', 'return deep() + 1;'] }, false).due, [
    'GET /v1/a/two',
  ]);
});

const HANDLER = 'src/a/a.controller.ts';
const CALLED = 'src/a/a.service.ts';

// The check after a branch that changed the handler of GET /v1/a/one and measured it on the day `mine` took the base in,
// which has the endpoint measured on day 20. The merge keeps the row of the day `kept`. `ours` is a further change of
// the branch, `theirs` one of the base, `resolved` what the merge makes of it by hand, and `after` a change of the branch
// behind it (file -> [from, to]). With `isLinear` the branch takes nothing in and only enters that row.
// `future` is the duration of a second measurement of the branch, dated on day 30, and `now` the clock of the check.
function takeIn({
  mine,
  duration = SLOW,
  kept,
  ours = {},
  theirs = {},
  resolved = {},
  after = {},
  isCommitted = true,
  isLinear = false,
  now = undefined,
  future = undefined,
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const edit = (edits) => {
    for (const [file, [from, to]] of Object.entries(edits)) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      assert.ok(text.includes(from), from);
      write(file, text.replace(from, to));
    }
  };
  const commit = () => git('add', '.') && git('commit', '-q', '--allow-empty', '-m', 'state');
  const measure = (day, duration = '5.0') =>
    write('docs/response-times.csv', `${HEADER}GET /v1/a/one,${duration},2026-01-${day}T00:00:00.000Z,${DEFAULT}\n`);
  try {
    git('init', '-q', '-b', 'base');
    for (const [file, text] of Object.entries(FILES)) write(file, text);
    measure('01');
    commit();
    git('checkout', '-q', '-b', 'change');
    edit({ [HANDLER]: ['limit(1)', 'limit(2)'] });
    edit(ours);
    if (mine) measure(mine, duration);
    commit();
    if (future) {
      measure('30', future);
      commit();
    }
    git('checkout', '-q', 'base');
    edit(theirs);
    measure('20');
    commit();
    git('checkout', '-q', 'change');
    const merge = () => git('merge', '-q', '--no-commit', 'base');
    // Exit code 1: both have another row, and both may have changed the same line.
    if (mine && !isLinear) assert.throws(merge, { status: 1 });
    else if (!isLinear) merge();
    for (const [file, text] of Object.entries(resolved)) write(file, text);
    measure(kept);
    commit();
    edit(after);
    if (isCommitted) commit();
    const lines = [];
    const code = main(['--root', root, '--base', 'base'], { log: (line) => lines.push(line), now });
    // The slow measurement of the branch is named, whatever row stands.
    assert.equal(lines.join('\n').includes(`- GET /v1/a/one: ${SLOW} ms`), Boolean(mine) && duration === SLOW);
    return code;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a measurement of the branch counts after it took a newer one of the base in', () => {
  assert.equal(takeIn({ mine: '10', kept: '20' }), 0);
  assert.equal(takeIn({ kept: '20' }), 1);
  // What the base changed of the same endpoint is no own change.
  assert.equal(takeIn({ mine: '10', kept: '20', theirs: { [CALLED]: ['return n;', 'return n + 1;'] } }), 0);
});

test('it counts only when the merge kept the row of the base', () => {
  // The own older row, one between the two and one older than both.
  for (const kept of ['10', '05']) assert.equal(takeIn({ mine: '10', kept }), 1, kept);
  assert.equal(takeIn({ mine: '10', duration: '6.0', kept: '15' }), 1);
  // The row of the base put back in the place of the own newer one.
  assert.equal(takeIn({ mine: '10', kept: '01', isLinear: true }), 1);
});

test('a measurement in an entry counts like one in the list, also after a newer entry of the base came in', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  const commit = (files) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    git('add', '.');
    git('commit', '-q', '-m', 'state');
  };
  const entry = (day, duration = '5.0') => ({
    [`docs/response-times/202601${day}T000000Z-000000${day}.csv`]: `000000${day},2026-01-${day}T00:00:00.000Z,${duration},,GET /v1/a/one\n`,
  });
  const handler = (limit) => ({ [HANDLER]: FILES[HANDLER].replace('limit(1)', `limit(${limit})`) });
  const check = () => {
    const lines = [];
    const code = main(['--root', root, '--base', 'base'], { log: (line) => lines.push(line) });
    return { code, text: lines.join('\n') };
  };

  git('init', '-q', '-b', 'base');
  commit({ ...FILES, ...entry('05') });
  git('checkout', '-q', '-b', 'change');
  commit(handler(2));
  assert.match(check().text, /- GET \/v1\/a\/one: not renewed/);
  commit(entry('10', SLOW));
  assert.equal(check().code, 0);
  assert.ok(check().text.includes(`- GET /v1/a/one: ${SLOW} ms, its maximum is ${DEFAULT_MAX_MS} ms`));

  // One nobody can read stops the check only while it is there.
  const broken = 'docs/response-times/20260111T000000Z-00000011.csv';
  commit({ [broken]: 'x\n' });
  assert.match(check().text, /^not judged: [^]*20260111T000000Z-00000011\.csv is no entry/);
  git('rm', '-q', broken);
  git('commit', '-q', '-m', 'state');
  assert.equal(check().code, 0);

  git('checkout', '-q', 'base');
  commit(entry('20'));
  git('checkout', '-q', 'change');
  git('merge', '-q', '--no-edit', 'base');
  assert.equal(check().code, 0);
  assert.ok(check().text.includes(`- GET /v1/a/one: ${SLOW} ms, its maximum is ${DEFAULT_MAX_MS} ms`));
  commit(handler(3));
  assert.equal(check().code, 1);

  // The entry of the base alone renews nothing.
  git('checkout', '-q', '-b', 'other', 'base');
  commit(handler(2));
  assert.equal(check().code, 1);
});

test('a measurement of the future neither hides a slow one nor takes the place of the one that renewed the row', () => {
  const now = Date.parse('2026-01-25T00:00:00Z');
  assert.equal(takeIn({ mine: '10', future: '4.0', kept: '20', now }), 0);
  assert.equal(takeIn({ mine: '10', duration: '6.0', future: SLOW, kept: '20', now }), 0);
});

test('a history that is cut after the first commit of the branch is not judged', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const [whole, cut] = ['whole', 'cut'].map((name) => path.join(directory, name));
  const env = { ...process.env, GIT_COMMITTER_DATE: '2026-01-10T00:00:00Z' };
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { env, stdio: 'pipe' });
  const commit = () => git('-C', whole, 'add', '.') && git('-C', whole, 'commit', '-q', '--allow-empty', '-m', 'state');
  const judged = () => {
    const lines = [];
    const now = Date.parse('2026-01-25T00:00:00Z');
    const code = main(['--root', cut, '--base', 'origin/base'], { log: (line) => lines.push(line), now });
    return { code, text: lines.join('\n') };
  };
  const measure = (day) => {
    const file = path.join(whole, 'docs/response-times.csv');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${HEADER}GET /v1/a/one,5.0,2026-01-${day}T00:00:00.000Z,${DEFAULT}\n`);
  };
  try {
    git('init', '-q', '-b', 'base', whole);
    for (const [file, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(whole, file)), { recursive: true });
      fs.writeFileSync(path.join(whole, file), text);
    }
    // The clone holds two commits of the base, and the first of them hides its parent.
    commit();
    commit();
    measure('01');
    commit();
    git('-C', whole, 'checkout', '-q', '-b', 'change');
    measure('10');
    commit();
    git('clone', '-q', '--depth=2', '--no-single-branch', `file://${whole}`, cut);
    const { code, text } = judged();
    assert.equal(code, 2);
    assert.match(text, /git fetch --unshallow/);
    git('-C', cut, 'fetch', '-q', '--unshallow');
    assert.equal(judged().code, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a measurement nobody can read does not count', () => {
  for (const duration of ['0', 'x', '']) assert.equal(takeIn({ mine: '10', duration, kept: '20' }), 1, duration);
});

test('it counts only while the branch changes the endpoint no more', () => {
  for (const isCommitted of [true, false]) {
    for (const after of [{ [HANDLER]: ['limit(2)', 'limit(3)'] }, { [CALLED]: ['return n;', 'return n + 1;'] }]) {
      assert.equal(takeIn({ mine: '10', kept: '20', after, isCommitted }), 1);
    }
    const note = { [CALLED]: ['return n;', '// a note\nreturn n;'] };
    assert.equal(takeIn({ mine: '10', kept: '20', after: note, isCommitted }), 0);
  }
  // What a conflict was resolved to by hand is an own change as well.
  const resolved = { [HANDLER]: FILES[HANDLER].replace('limit(1)', 'limit(3)') };
  const theirs = { [HANDLER]: ['limit(1)', 'limit(1) + 1'] };
  assert.equal(takeIn({ mine: '10', kept: '20', theirs, resolved }), 1);
});

test('a new endpoint is touched', () => {
  const added = change({ 'src/a/a.controller.ts': [`@Get('two')`, `@Get('new') three() {}\n@Get('two')`] });
  assert.deepEqual(added.due, ['GET /v1/a/new']);
  assert.match(added.text, /GET \/v1\/a\/new: without a row/);
});

test('a merge git cannot make is an error, one with a conflict is none', () => {
  const failing = (status, stdout) => () => {
    throw Object.assign(new Error(`exit code ${status}`), { status, stdout });
  };
  const tree = 'a'.repeat(40);
  assert.equal(mergedTree(failing(1, `${tree}\nCONFLICT\n`), 'ours', 'theirs'), tree);
  assert.throws(() => mergedTree(failing(128, `${tree}\n`), 'ours', 'theirs'), /exit code 128/);
  assert.throws(() => mergedTree(failing(1, 'no tree\n'), 'ours', 'theirs'), /exit code 1/);
});

test('further steps, other functions, comments and layout touch nothing', () => {
  for (const edits of [
    { 'src/a/deep.ts': ['return 2', 'return 4'] },
    { 'src/a/a.service.ts': ['return 3', 'return 4'] },
    { 'src/a/a.service.ts': ['return n;', '// a note\n\n  return n;'] },
  ]) {
    assert.deepEqual(change(edits), { code: 0, text: change({}).text, due: [] });
  }
});

test('names a changed shared file as a note and is not red for it', () => {
  const { code, text, due } = change({
    'src/common/limit.ts': ['=> n', '=> n + 1'],
    'package-lock.json': ['{}', '{ }'],
  });
  assert.equal(code, 0);
  assert.deepEqual(due, []);
  assert.match(text, /- package-lock\.json\n- src\/common\/limit\.ts\n/);
});

test('is red until the change renews the time of what it touches', () => {
  const service = ['return deep();', 'return deep() + 1;'];
  const red = change({ 'src/a/a.service.ts': service });
  assert.equal(red.code, 1);
  assert.match(red.text, /^1 of 1 touched endpoints due \(1 not renewed\); 0 over its maximum; 0 ignored\n/);

  const row = ['5.0,2026-01-01T00:00:00.000Z', '6.0,2026-01-01T00:00:00.001Z'];
  assert.equal(change({ 'src/a/a.service.ts': service, 'docs/response-times.csv': row }).code, 0);
});

test('is red for a row with too few or too many cells that the change does not touch, with and without an entry', () => {
  const time = '2026-01-01T00:00:00.000Z';
  const entry = {
    'docs/response-times/20260102T000001Z-0000000a.csv': '0000000a,2026-01-02T00:00:00.000Z,6.0,,GET /v1/a/two\n',
  };
  for (const added of [{}, entry]) {
    for (const [cells, count] of [
      [`,${DEFAULT_MAX_MS}`, 5],
      [`,${DEFAULT_MAX_MS},one,two`, 7],
    ]) {
      const row = [`${time},${DEFAULT}`, `${time},${cells}`];
      const { code, text, due } = change({ 'docs/response-times.csv': row }, true, added);
      assert.equal(code, 1, text);
      assert.deepEqual(due, []);
      assert.match(text, /^0 of 0 touched endpoints due; .*; 1 unreadable by the number of cells\n/);
      assert.ok(text.includes(`\n- GET /v1/a/two: ${count} cells\n`), text);
      assert.ok(!text.includes('max_ms is missing'), text);
    }
  }
});

test('is red for a list of another form also when the change touches no endpoint', () => {
  const csv = 'docs/response-times.csv';
  const current = FILES[csv];
  const former = current.replace(',max_ms,max_reason', '').replaceAll(`,${DEFAULT}`, ',');
  const entry = {
    'docs/response-times/20260102T000001Z-0000000a.csv': '0000000a,2026-01-02T00:00:00.000Z,6.0,,GET /v1/a/two\n',
  };
  for (const added of [{}, entry]) {
    for (const [text, problem] of [
      [former, `the first line is not ${HEADER.trim()}`],
      ['', 'the file or its first line is empty'],
      [current.slice(0, -1), 'the last line has no line break'],
      [HEADER.trim(), 'the last line has no line break'],
      [null, 'the file is missing'],
    ]) {
      const { code, text: found, due } = change({}, true, { ...added, [csv]: text });
      assert.equal(code, 1, found);
      assert.deepEqual(due, []);
      assert.match(found, /^0 of 0 touched endpoints due; .*; the list is unreadable\n/);
      assert.ok(found.includes(`\n- ${problem}\n`), found);
    }
    const right = change({}, true, added);
    assert.equal(right.code, 0, right.text);
    assert.match(right.text, /^0 of 0 touched endpoints due; 0 over its maximum; 0 ignored\n/);
  }
});

test('a base without the columns of the maximum is read, and to add them renews nothing', () => {
  const service = ['return deep();', 'return deep() + 1;'];
  const current = FILES['docs/response-times.csv'];
  const old = current.replace(',max_ms,max_reason', '').replaceAll(`,${DEFAULT}`, ',');
  const judge = (row) => {
    try {
      FILES['docs/response-times.csv'] = old;
      return change({ [CALLED]: service, 'docs/response-times.csv': [old, row(current)] });
    } finally {
      FILES['docs/response-times.csv'] = current;
    }
  };
  assert.deepEqual(judge((text) => text).due, ['GET /v1/a/two']);
  assert.equal(judge((text) => text.replace('5.0,2026-01-01', '5.0,2026-01-02')).code, 0);
});

test('finds the handler of every endpoint of this service but the documentation', () => {
  const found = codeByEndpoint(ROOT);
  const without = listEndpoints(ROOT).filter((endpoint) => !found.has(endpoint));
  assert.ok(
    without.every((endpoint) => endpoint.startsWith('GET /v1/wallet/docs')),
    without.join(', '),
  );
});
