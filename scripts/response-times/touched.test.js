'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main } = require('./check');
const { listEndpoints } = require('./routes');
const { codeByEndpoint } = require('./touched');
const { ROOT } = require('./update');

const HEADER = 'endpoint,duration_ms,measured_at\n';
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
  'docs/response-times.csv': `${HEADER}GET /v1/a/one,0,0\nGET /v1/a/two,5.0,2026-01-01T00:00:00.000Z\n`,
};

// The endpoints that are due after `edits` (file -> [from, to]) on a branch, and the report.
function change(edits, isCommitted = true) {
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

test('a measurement of the branch counts after it took a newer one of the base in', () => {
  const row = (day, duration = '5.0') =>
    `endpoint,duration_ms,measured_at\nGET /v1/a/one,${duration},2026-01-${day}T00:00:00.000Z\n`;
  for (const [mine, kept, code] of [
    ['10', '20', 0],
    ['10', '05', 1],
    [undefined, '20', 1],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: root });
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    const commit = () => git('add', '.') && git('commit', '-q', '--allow-empty', '-m', 'state');
    const CSV = 'docs/response-times.csv';
    try {
      git('init', '-q', '-b', 'base');
      for (const [file, text] of Object.entries(FILES)) write(file, text);
      write(CSV, row('01'));
      commit();
      git('checkout', '-q', '-b', 'change');
      write('src/a/a.controller.ts', FILES['src/a/a.controller.ts'].replace('limit(1)', 'limit(2)'));
      if (mine) write(CSV, row(mine, '150.0'));
      commit();
      git('checkout', '-q', 'base');
      write(CSV, row('20'));
      commit();
      git('checkout', '-q', 'change');
      git('merge', '-q', '--no-commit', '-s', 'ours', 'base');
      write(CSV, row(kept));
      commit();
      const lines = [];
      const log = (line) => lines.push(line);
      assert.equal(main(['--root', root, '--base', 'base'], { log }), code, `${mine} ${kept}`);
      // The slow measurement of the branch is named, whatever row stands.
      assert.equal(lines.join('\n').includes('- GET /v1/a/one: 150.0 ms'), Boolean(mine));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a new endpoint is touched', () => {
  const added = change({ 'src/a/a.controller.ts': [`@Get('two')`, `@Get('new') three() {}\n@Get('two')`] });
  assert.deepEqual(added.due, ['GET /v1/a/new']);
  assert.match(added.text, /GET \/v1\/a\/new: without a row/);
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
  assert.match(red.text, /^1 of 1 touched endpoints due \(1 not renewed\); 0 over 100 ms; 0 ignored\n/);

  const row = ['5.0,2026-01-01T00:00:00.000Z', '6.0,2026-01-01T00:00:00.001Z'];
  assert.equal(change({ 'src/a/a.service.ts': service, 'docs/response-times.csv': row }).code, 0);
});

test('finds the handler of every endpoint of this service but the documentation', () => {
  const found = codeByEndpoint(ROOT);
  const without = listEndpoints(ROOT).filter((endpoint) => !found.has(endpoint));
  assert.ok(
    without.every((endpoint) => endpoint.startsWith('GET /v1/wallet/docs')),
    without.join(', '),
  );
});
