'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MAX_AGE_HOURS, judge, main, report } = require('./check');

const NOW = Date.parse('2026-01-31T12:00:00.000Z');
const HEADER = 'endpoint,duration_ms,measured_at';
const ago = (ms) => new Date(NOW - ms).toISOString();
const LIMIT = MAX_AGE_HOURS * 3_600_000;
const csv = (...rows) => `${[HEADER, ...rows].join('\n')}\n`;
const dueOf = (text, endpoints = ['GET /a']) =>
  judge(text, endpoints, NOW).due.map((entry) => `${entry.endpoint} ${entry.reason}`);

test('passes a value of up to 72 hours, to the millisecond', () => {
  assert.equal(MAX_AGE_HOURS, 72);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(0)}`)), []);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(LIMIT)}`)), []);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(LIMIT + 1)}`)), ['GET /a old']);
});

test('is red for a missing row, a missing value and a time in the future', () => {
  assert.deepEqual(dueOf(csv()), ['GET /a row']);
  assert.deepEqual(dueOf(csv('GET /a,0,0')), ['GET /a value']);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(-1)}`)), ['GET /a future']);
});

test('is red for a row nobody can read', () => {
  for (const row of [
    `GET /a,,${ago(0)}`,
    'GET /a,18.0,',
    'GET /a,,',
    'GET /a,18.0,0',
    `GET /a,0,${ago(0)}`,
    `GET /a,18,${ago(0)}`,
    `GET /a,-1.0,${ago(0)}`,
    'GET /a,18.0,2026-01-31',
    'GET /a,18.0,2026-01-32T00:00:00.000Z',
    `GET /a,18.0,${ago(0)},x`,
    'GET /a',
    `GET /a,18.0,${ago(0)}\nGET /a,18.0,${ago(0)}`,
    `GET /a,18.0,${ago(0)}\r`,
  ]) {
    assert.deepEqual(dueOf(csv(row)), ['GET /a unreadable'], row);
  }
});

test('is red for every endpoint when the file has another header or is cut', () => {
  const whole = csv(`GET /a,18.0,${ago(0)}`, `GET /b,18.0,${ago(0)}`);
  for (const text of ['', whole.replace(HEADER, 'endpoint,ms'), whole.slice(0, -1)]) {
    assert.deepEqual(dueOf(text, ['GET /a', 'GET /b']), ['GET /a unreadable', 'GET /b unreadable'], text);
  }
});

test('ignores the row of an endpoint the code no longer has', () => {
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(0)}`, 'GET /gone,0,0')), []);
});

test('names every value over 100 ms, also an old one, and is not red for it', () => {
  const text = csv(`GET /a,100.0,${ago(0)}`, `GET /b,100.1,${ago(0)}`, `GET /c,5000.0,${ago(LIMIT + 1)}`);
  const result = judge(text, ['GET /a', 'GET /b', 'GET /c'], NOW);
  const lines = report(result).split('\n');

  assert.equal(lines[0], '1 of 3 endpoints due (1 older than 72 h); 2 over 100 ms');
  assert.ok(lines.includes(`- GET /b: 100.1 ms, measured at ${ago(0)}`));
  assert.ok(lines.includes(`- GET /c: 5000.0 ms, measured at ${ago(LIMIT + 1)}`));
  assert.ok(lines.includes('- GET /c: older than 72 h'));
  assert.ok(!lines.some((line) => line.startsWith('- GET /a')));
});

test('judges a change by what it touches: every such value is newer than the one of the base', () => {
  const before = (endpoint) => (endpoint === 'GET /a' ? NOW - 1000 : 0);
  const due = (row) => judge(csv(row), ['GET /a'], NOW, before).due.map((entry) => entry.reason);
  assert.deepEqual(due(`GET /a,18.0,${ago(999)}`), []);
  assert.deepEqual(due(`GET /a,18.0,${ago(1000)}`), ['same']);
  assert.deepEqual(due('GET /a,0,0'), ['value']);

  // Whatever its age, and another row does not matter.
  const old = judge(csv(`GET /b,18.0,${ago(LIMIT + 1)}`, 'GET /a,0,0'), ['GET /b'], NOW, before);
  assert.deepEqual(old.due, []);

  const lines = report({ ...old, central: ['src/config/x.ts'] }).split('\n');
  assert.equal(lines[0], '0 of 1 touched endpoints due; 0 over 100 ms');
  assert.ok(lines.includes('- src/config/x.ts'));
});

test('keeps the message within 140 characters with every reason of a release', () => {
  const due = ['row', 'value', 'unreadable', 'future', 'old'].flatMap((reason) =>
    Array(999).fill({ endpoint: 'GET /a', reason }),
  );
  const [message] = report({ endpoints: Array(9999), due, over: due }).split('\n');
  assert.ok(message.length <= 140, message);
});

test('reads the file and the routes below --root, and says so when it cannot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const run = (...args) => {
    const lines = [];
    const code = main(args, { log: (line) => lines.push(line), now: NOW });
    return { code, text: lines.join('\n') };
  };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  try {
    assert.equal(run('--root', root).code, 2);

    write('src/app-setup.ts', `app.setGlobalPrefix('v1'); SwaggerModule.setup('v1/docs', app, document);`);
    write('src/a.controller.ts', `@Controller('a') class A { @Get() a() {} }`);
    const missing = run('--root', root);
    assert.equal(missing.code, 1);
    assert.match(missing.text, /^6 of 6 endpoints due \(6 without a row\); 0 over 100 ms\n/);
    const names = run('--root', root, '--due').text.split('\n');
    assert.equal(names.length, 6);

    const value = `18.0,${ago(0)}`;
    write('docs/response-times.csv', csv(...names.map((name) => `${name},${value}`)));
    assert.equal(run('--root', root).code, 0);
    assert.deepEqual(run('--root', root, '--due'), { code: 0, text: '' });

    for (const args of [['--root'], ['--base'], ['--base', '', '--root', root], ['--all'], ['--due', 'x']])
      assert.equal(run(...args).code, 2, args.join(' '));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
