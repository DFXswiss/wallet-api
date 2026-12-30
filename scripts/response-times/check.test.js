'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MAX_AGE_HOURS, judge, main, report } = require('./check');
const { DEFAULT_MAX_MS } = require('./maximum');

const NOW = Date.parse('2026-01-31T12:00:00.000Z');
const HEADER = 'endpoint,duration_ms,measured_at,ignored_until,max_ms,max_reason';
// The maximum of a row at the default, which needs no reason, and values at it and over it.
const DEFAULT = `${DEFAULT_MAX_MS},`;
const [AT, OVER] = [DEFAULT_MAX_MS, DEFAULT_MAX_MS + 0.1].map((ms) => ms.toFixed(1));
const ago = (ms) => new Date(NOW - ms).toISOString();
const LIMIT = MAX_AGE_HOURS * 3_600_000;
const csv = (...rows) => `${[HEADER, ...rows.map((row) => `${row},,${DEFAULT}`)].join('\n')}\n`;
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

test('names what is wrong with the form of the whole list, also when no endpoint is judged', () => {
  const whole = csv(`GET /a,18.0,${ago(0)}`);
  const first = `the first line is not ${HEADER}`;
  for (const [text, problem] of [
    ['', 'the file or its first line is empty'],
    [`\n${whole}`, 'the file or its first line is empty'],
    [whole.replace(',max_ms,max_reason', ''), first],
    [whole.replace('\n', '\r\n'), first],
    [whole.slice(0, -1), 'the last line has no line break'],
    [HEADER, 'the last line has no line break'],
  ]) {
    const result = judge(text, [], NOW, () => 0);
    assert.equal(result.form, problem, text);
    const lines = report({ ...result, central: [] }).split('\n');
    assert.equal(lines[0], '0 of 0 touched endpoints due; 0 over its maximum; 0 ignored; the list is unreadable');
    assert.ok(lines.includes(`- ${problem}`));
  }
  assert.equal(judge(whole, [], NOW).form, undefined);
  assert.ok(!report(judge(whole, [], NOW)).includes('nreadable'));
});

test('ignores the row of an endpoint the code no longer has', () => {
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(0)}`, 'GET /gone,0,0')), []);
});

test('names every value over the maximum of its endpoint, also an old one, and is not red for it', () => {
  const text = csv(`GET /a,${AT},${ago(0)}`, `GET /b,${OVER},${ago(0)}`, `GET /c,5000.0,${ago(LIMIT + 1)}`);
  const result = judge(text, ['GET /a', 'GET /b', 'GET /c'], NOW);
  const lines = report(result).split('\n');

  assert.equal(lines[0], '1 of 3 endpoints due (1 older than 72 h); 2 over its maximum; 0 ignored');
  assert.ok(lines.includes(`- GET /b: ${OVER} ms, its maximum is ${DEFAULT_MAX_MS} ms, measured at ${ago(0)}`));
  assert.ok(lines.includes(`- GET /c: 5000.0 ms, its maximum is ${DEFAULT_MAX_MS} ms, measured at ${ago(LIMIT + 1)}`));
  assert.ok(lines.includes('- GET /c: older than 72 h'));
  assert.ok(!lines.some((line) => line.startsWith('- GET /a')));
});

test('judges the same value against the maximum of its own row', () => {
  const higher = DEFAULT_MAX_MS * 10;
  const text = list(
    `GET /a,${OVER},${ago(0)},,${DEFAULT}`,
    `GET /b,${OVER},${ago(0)},,${higher},long poll: waits on purpose`,
    `GET /c,20.0,${ago(0)},,10,`,
    `GET /d,20.0,${ago(0)},,20,`,
  );
  const result = judge(text, ['GET /a', 'GET /b', 'GET /c', 'GET /d'], NOW);
  assert.deepEqual(
    result.over.map(({ endpoint, max }) => [endpoint, max]),
    [
      ['GET /a', DEFAULT_MAX_MS],
      ['GET /c', 10],
    ],
  );
  assert.deepEqual([result.due, result.maxima], [[], []]);
});

test('names every row without a maximum and every one above the default without a reason, also untouched ones', () => {
  const above = DEFAULT_MAX_MS + 1;
  const problemOf = (cells) => judge(list(`GET /a,18.0,${ago(0)},,${cells}`), [], NOW).maxima[0]?.problem;
  for (const cells of [DEFAULT, '1,', `${DEFAULT_MAX_MS},a file`, `${above},a file`]) {
    assert.equal(problemOf(cells), undefined, cells);
  }
  assert.equal(problemOf(','), 'max_ms is missing');
  for (const max of ['0', '-1', '1.5', '1e3', '010', 'x', ' 5']) {
    assert.equal(problemOf(`${max},a file`), `max_ms is no positive whole number: ${max}`);
  }
  for (const reason of ['', ' ']) {
    assert.equal(problemOf(`${above},${reason}`), `max_ms ${above} is above ${DEFAULT_MAX_MS} without a reason`);
  }
  assert.equal(problemOf(`${above},"a file"`), 'max_reason holds a quote');

  const text = list(`GET /a,18.0,${ago(0)},,,`, `GET /b,18.0,${ago(0)},,${above},`, `GET /c,18.0,${ago(0)}`);
  const lines = report(judge(text, ['GET /b'], NOW)).split('\n');
  assert.equal(
    lines[0],
    '0 of 1 endpoints due; 0 over its maximum; 0 ignored; 2 without a maximum or its reason; 1 unreadable by the number of cells',
  );
  assert.ok(lines.includes('- GET /a: max_ms is missing'));
  assert.ok(lines.includes('- GET /c: 3 cells'));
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
  assert.equal(lines[0], '0 of 1 touched endpoints due; 0 over its maximum; 0 ignored');
  assert.ok(lines.includes('- src/config/x.ts'));
});

const DAY = 86_400_000;
const ahead = (ms) => `${new Date(NOW + ms).toISOString().slice(0, 19)}Z`;
const list = (...rows) => `${[HEADER, ...rows].join('\n')}\n`;

test('an ignored row holds nothing back, whatever its value, and the report names it with its value and time', () => {
  const [soon, late] = [ahead(1000), ahead(30 * DAY)];
  const text = list(
    `GET /a,5000.0,${ago(LIMIT + 1)},${late},${DEFAULT}`,
    `GET /b,0,0,${soon},${DEFAULT}`,
    `GET /c,5.0,${ago(0)},,${DEFAULT}`,
  );
  const endpoints = ['GET /a', 'GET /b', 'GET /c'];
  for (const before of [undefined, () => NOW - 1]) {
    const result = judge(text, endpoints, NOW, before);
    assert.deepEqual(result.due, []);
    const lines = report(result).split('\n');
    assert.equal(lines[0], `0 of 3 endpoints due; 1 over its maximum; 2 ignored, the first until ${soon}`);
    assert.ok(lines.includes(`- GET /a: 5000.0 ms, measured at ${ago(LIMIT + 1)}, ignored until ${late}`));
    assert.ok(lines.includes(`- GET /b: not measured, ignored until ${soon}`));
  }

  // From its time on the row counts like every other one; a row nobody can read is never ignored.
  assert.deepEqual(dueOf(list(`GET /a,0,0,${ago(0).replace('.000', '')},${DEFAULT}`)), ['GET /a value']);
  const never = `GET /a,0,0,${soon},${DEFAULT}`;
  for (const rows of [[`GET /a,x,0,${soon},${DEFAULT}`], [never, never]]) {
    const [message] = report(judge(list(...rows), ['GET /a'], NOW)).split('\n');
    assert.equal(message, '1 of 1 endpoints due (1 unreadable); 0 over its maximum; 0 ignored');
  }
});

test('names a wrong time, also in a current row the change does not touch, and ignores nothing for it', () => {
  for (const [until, problem] of [
    [ahead(30 * DAY + 1000), 'is more than 30 days ahead'],
    ['soon', 'is no time like 2027-01-10T00:00:00Z'],
  ]) {
    const text = list(`GET /a,18.0,${ago(0)},${until},${DEFAULT}`, `GET /b,0,0,${until},${DEFAULT}`);
    const lines = report(judge(text, ['GET /b'], NOW)).split('\n');
    assert.equal(
      lines[0],
      '1 of 1 endpoints due (1 not measured); 0 over its maximum; 0 ignored; 2 with a wrong ignored_until',
    );
    assert.ok(lines.includes(`- GET /a: ignored_until ${problem}: ${until}`));
  }
});

test('is red for a list and a row that lack a column', () => {
  const start = `GET /a,18.0,${ago(0)}`;
  for (const [header, row] of [
    ['endpoint,duration_ms,measured_at,ignored_until', `${start},`],
    ['endpoint,duration_ms,measured_at,max_ms,max_reason', `${start},${DEFAULT}`],
  ]) {
    assert.deepEqual(dueOf(`${header}\n${row}\n`), ['GET /a unreadable'], header);
    assert.deepEqual(dueOf(list(row)), ['GET /a unreadable'], row);
  }
});

test('keeps the message within 140 characters with every reason of a release', () => {
  const due = ['row', 'value', 'unreadable', 'future', 'old'].flatMap((reason) =>
    Array(999).fill({ endpoint: 'GET /a', reason }),
  );
  const all = { endpoints: Array(9999), due, over: due, maxima: [], broken: [], rows: new Map() };
  const [message] = report({ ...all, ignored: new Map(), wrong: [] }).split('\n');
  assert.ok(message.length <= 140, message);

  // With ignored rows and wrong times as well it leaves out the reasons, which the list below names.
  const until = ahead(DAY);
  const names = Array.from({ length: 999 }, (_, index) => `GET /${index}`);
  const ignoring = {
    ...all,
    central: [],
    rows: new Map(names.map((name) => [name, [[name, '0', '0', until, `${DEFAULT_MAX_MS}`, '']]])),
    ignored: new Map(names.map((name) => [name, until])),
    wrong: [],
  };
  const [short] = report(ignoring).split('\n');
  assert.equal(
    short,
    `4995 of 9999 touched endpoints due; 4995 over its maximum; 999 ignored, the first until ${until}`,
  );

  // With wrong times and rows without a maximum as well it leaves out the first time, too.
  const problems = names.map((name) => ({ name, problem: 'x' }));
  const [shortest] = report({ ...ignoring, wrong: problems, maxima: problems }).split('\n');
  assert.equal(
    shortest,
    '4995 of 9999 touched endpoints due; 4995 over its maximum; 999 ignored; 999 with a wrong ignored_until; 999 without a maximum or its reason',
  );
  assert.ok(shortest.length <= 140, shortest);

  // With rows of another number of cells as well it counts all rows with wrong cells together.
  const broken = names.map((name) => [name]);
  const [together] = report({ ...ignoring, wrong: problems, maxima: problems, broken }).split('\n');
  assert.equal(
    together,
    '4995 of 9999 touched endpoints due; 4995 over its maximum; 999 ignored; 999 with a wrong ignored_until; 1998 with wrong cells',
  );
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
    assert.match(missing.text, /^6 of 6 endpoints due \(6 unreadable\); .*; the list is unreadable\n/);
    assert.ok(missing.text.includes('\n- the file is missing\n'), missing.text);
    const names = run('--root', root, '--due').text.split('\n');
    assert.equal(names.length, 6);

    const value = `18.0,${ago(0)}`;
    write('docs/response-times.csv', csv(...names.map((name) => `${name},${value}`)));
    assert.equal(run('--root', root).code, 0);
    assert.deepEqual(run('--root', root, '--due'), { code: 0, text: '' });
    write('docs/response-times.csv', list(...names.map((name) => `${name},${value},soon,${DEFAULT}`)));
    assert.equal(run('--root', root).code, 1);

    // A maximum: missing, malformed, above the default without and with its reason, and a value over its maximum.
    const above = DEFAULT_MAX_MS + 1;
    for (const [cells, code] of [
      [`${value},,,`, 1],
      [`${value},,x,`, 1],
      [`${value},,${above},`, 1],
      [`${value},,${above},a whole file`, 0],
      [`${above}.0,${ago(0)},,${DEFAULT}`, 0],
    ]) {
      const [first, ...others] = names;
      const rest = others.map((name) => `${name},${value},,${DEFAULT}`);
      write('docs/response-times.csv', list(`${first},${cells}`, ...rest));
      assert.equal(run('--root', root).code, code, cells);
    }

    // An entry beside the list renews its row.
    write('docs/response-times.csv', csv(...names.map((name) => `${name},18.0,${ago(LIMIT + 1)}`)));
    const entry = names.slice(1).map((name) => `0000000a,${ago(0)},18.0,,${name}\n`);
    write('docs/response-times/20260131T120000Z-0000000a.csv', entry.join(''));
    assert.deepEqual(run('--root', root, '--due'), { code: 0, text: names[0] });

    // The form is judged on the CSV file itself, also when entries hold every row.
    const [file, other] = ['docs/response-times.csv', 'docs/response-times/20260131T120001Z-0000000b.csv'];
    write(other, `0000000b,${ago(0)},18.0,,${names[0]}\n`);
    assert.equal(run('--root', root).code, 0);
    for (const [text, problem] of [
      [HEADER, 'the last line has no line break'],
      [csv(`${names[0]},${value}`).slice(0, -1), 'the last line has no line break'],
      ['', 'the file or its first line is empty'],
      [null, 'the file is missing'],
    ]) {
      if (text === null) fs.rmSync(path.join(root, file));
      else write(file, text);
      const lines = [];
      const code = main([], { log: (line) => lines.push(line), now: NOW, tree: root });
      for (const result of [run('--root', root), { code, text: lines.join('\n') }]) {
        assert.equal(result.code, 1, result.text);
        assert.match(result.text, /^6 of 6 endpoints due \(6 unreadable\); .*; the list is unreadable\n/);
        assert.ok(result.text.includes(`\n- ${problem}\n`), result.text);
      }
    }
    fs.rmSync(path.join(root, other));

    // A row with too few or too many cells is unreadable, without an entry (the first name) and with one (the second).
    for (const name of names.slice(0, 2)) {
      for (const [cells, count] of [
        [`${DEFAULT_MAX_MS}`, 5],
        [`${DEFAULT_MAX_MS},one,two`, 7],
      ]) {
        const rows = names.map((other) => `${other},${value},,${other === name ? cells : DEFAULT}`);
        write('docs/response-times.csv', list(...rows));
        const { code, text } = run('--root', root);
        assert.equal(code, 1, text);
        assert.match(text, /^1 of 6 endpoints due \(1 unreadable\);.*; 1 unreadable by the number of cells\n/);
        assert.ok(text.includes(`\n- ${name}: ${count} cells\n`), text);
        assert.ok(!text.includes('max_ms is missing'), text);
      }
    }

    // The former form, with three or four cells: read below --root alone, and judged with the default maximum. The entry
    // of the second name renews its row there too.
    const [first, second, third, ...others] = names;
    const slow = (DEFAULT_MAX_MS * 2).toFixed(1);
    const former = (...rows) => `endpoint,duration_ms,measured_at,ignored_until\n${rows.join('\n')}\n`;
    const until = ahead(DAY);
    const rows = [
      `${first},${slow},${ago(0)},`,
      `${second},18.0,${ago(LIMIT + 1)},`,
      `${third},0,0,${until}`,
      ...others.map((name) => `${name},300.0,${ago(0)}`),
    ];
    write('docs/response-times/20260131T120000Z-0000000a.csv', entry[0]);
    write('docs/response-times.csv', former(...rows));
    const { code, text } = run('--root', root);
    assert.equal(code, 0, text);
    const [message, , note] = text.split('\n');
    assert.equal(message, `0 of 6 endpoints due; 1 over its maximum; 1 ignored, the first until ${until}`);
    assert.equal(
      note,
      `The list has the former form without max_ms: every row is judged with the default of ${DEFAULT_MAX_MS} ms.`,
    );
    assert.ok(text.includes(`\n- ${first}: ${slow} ms, its maximum is ${DEFAULT_MAX_MS} ms, `), text);
    assert.ok(!text.includes('300.0 ms'), text);

    // The repository's own list must have the columns of the maximum.
    const own = [];
    assert.equal(main([], { log: (line) => own.push(line), now: NOW, tree: root }), 1);
    assert.match(own.join('\n'), /^6 of 6 endpoints due \(6 unreadable\); /);
    assert.ok(!own.join('\n').includes('former form'));

    // Another number of cells is unreadable in the former form as well, also that of the current one.
    for (const cells of ['', `,${ago(0)},,${DEFAULT}`]) {
      write('docs/response-times.csv', former(`${first},18.0${cells}`, ...rows.slice(1)));
      const broken = run('--root', root);
      assert.equal(broken.code, 1, broken.text);
      assert.match(broken.text, /^1 of 6 endpoints due.*; 1 unreadable by the number of cells\n/);
    }
    // And so is a list with three columns.
    write('docs/response-times.csv', former(...rows).replace(',ignored_until', ''));
    assert.match(run('--root', root).text, /^6 of 6 endpoints due \(6 unreadable\); /);

    for (const args of [['--root'], ['--base'], ['--base', '', '--root', root], ['--all'], ['--due', 'x']])
      assert.equal(run(...args).code, 2, args.join(' '));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
