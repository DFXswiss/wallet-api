'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { describe, test } = require('node:test');
const { REPORT } = require('./heavy-runs/run');
const { lineOf } = require('./measuring-time');
const { DEFAULT_MAX_MS } = require('./response-times/maximum');
const { FILE, HEADER, parseRecords } = require('./response-times/update');

const ROOT = path.join(__dirname, '..');
const { lists, setup } = JSON.parse(fs.readFileSync(path.join(ROOT, '.agent', 'measuring.json'), 'utf8'));
const TIME = '2026-01-01T00:00:00.001Z';
const EARLIER = '2026-01-01T00:00:00.000Z';

describe('.agent/measuring.json', () => {
  test('names the two lists and scripts of this repository', () => {
    assert.deepEqual(Object.keys(lists), ['test-results', 'response-times']);
    assert.equal(path.join(ROOT, lists['response-times'].file), FILE);
    const commands = [setup, ...Object.values(lists).flatMap(({ run, enter }) => [run, enter])];
    const files = commands.map((command) => command.split(' ')[1]);
    for (const file of [...files, ...Object.values(lists).map((list) => list.file)]) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), file);
    }
  });

  test('reads the report of a heavy run and its result', () => {
    const { line, fail } = lists['test-results'];
    const report = (result) => `${REPORT}${JSON.stringify({ result })}`;

    assert.match(report('pass'), new RegExp(`^(?:${line})`));
    assert.doesNotMatch(report('pass'), new RegExp(fail));
    assert.match(report('fail'), new RegExp(fail));
  });

  test('reads the duration of a record and its maximum, and has the default for a platform that reads one number', () => {
    const { line, milliseconds, maximum, over } = lists['response-times'];
    for (const name of ['GET /v1/a', 'GET /v1/a opened']) {
      const record = `response-time ${TIME} 12.040ms 200 ${name} max_ms=2500`;

      assert.match(record, new RegExp(`^(?:${line})`));
      assert.equal(new RegExp(milliseconds).exec(record)[1], '12.040');
      assert.equal(new RegExp(maximum).exec(record)[1], '2500');
      // update.js, which enters the line, reads the record as it is without the maximum.
      const [read, ...others] = parseRecords(record);
      assert.deepEqual([read, ...others], parseRecords(record.replace(' max_ms=2500', '')));
      assert.equal(read.endpoint, 'GET /v1/a');
    }
    assert.equal(over, DEFAULT_MAX_MS);
  });
});

describe('measuring-time.js', () => {
  const record = (ms, rest, time = TIME) => `response-time ${time} ${ms}ms ${rest}`;

  test('finds the record the row was renewed from and no other', () => {
    const own = record('2.000', '200 GET /v1/a');
    const lines = [record('1.000', '200 GET /v1/a', EARLIER), own, record('9.000', '200 GET /v1/a/b'), 'text'];

    assert.equal(lineOf(lines.join('\n'), 'GET /v1/a', TIME), own);
  });

  test('passes over refused requests and the end of a stream of the same millisecond', () => {
    const opened = record('3.000', '200 GET /v1/wallet/events opened');
    const others = [record('8.000', '200 GET /v1/wallet/events stream'), record('7.000', '401 GET /v1/wallet/events')];

    assert.equal(lineOf([...others, opened].join('\n'), 'GET /v1/wallet/events', TIME), opened);
  });

  test('takes the slower of two values of one millisecond, as the row does', () => {
    const slower = record('5.000', '200 GET /v1/a');

    assert.equal(lineOf([record('4.000', '200 GET /v1/a'), slower].join('\n'), 'GET /v1/a', TIME), slower);
  });

  test('takes the refusal of an endpoint that refuses on purpose', () => {
    const refusal = record('1.000', '403 GET /v1/wallet/ens/name');

    assert.equal(lineOf(refusal, 'GET /v1/wallet/ens/name', TIME), refusal);
  });

  test('finds nothing for a row that was not renewed', () => {
    assert.equal(lineOf(record('1.000', '200 GET /v1/a'), 'GET /v1/a', EARLIER), undefined);
    assert.equal(lineOf(record('1.000', '200 GET /v1/a'), 'GET /v1/a', undefined), undefined);
  });

  // Runs the command with a stand-in for measure.js that prints `lines` and renews the row, whose maximum is `max`, at
  // `renewedAt`.
  function measured(lines, renewedAt, max = DEFAULT_MAX_MS) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'measuring-time-'));
    try {
      const file = path.join(directory, 'response-times.csv');
      const script = path.join(directory, 'measure.js');
      const row = `${HEADER}\nGET /v1/a,2.0,${renewedAt},,${max},\n`;
      fs.writeFileSync(file, `${HEADER}\nGET /v1/a,1.0,${EARLIER},,${max},\n`);
      fs.writeFileSync(
        script,
        `console.log(${JSON.stringify(lines.join('\n'))});
         console.log(process.argv[2], process.env.ENVIRONMENT);
         console.error('of the server');
         require('node:fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(row)});`,
      );
      const code = `require('./measuring-time').main('GET /v1/a', JSON.parse(process.argv[1]))`;
      const options = { cwd: __dirname, encoding: 'utf8' };
      return spawnSync(process.execPath, ['-e', code, JSON.stringify({ script, file })], options);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  test('prints the record alone, with the maximum of its row, and everything else on the standard error', () => {
    const own = record('2.000', '200 GET /v1/a');
    const { status, stdout, stderr } = measured([record('9.000', '401 GET /v1/a'), own], TIME);

    assert.equal(status, 0);
    assert.equal(stdout, `${own} max_ms=${DEFAULT_MAX_MS}\n`);
    assert.equal(measured([own], TIME, 100).stdout, `${own} max_ms=100\n`);
    for (const line of ['9.000ms 401', 'GET /v1/a loc', 'of the server']) assert.ok(stderr.includes(line), line);
  });

  test('prints nothing when the row was not renewed', () => {
    assert.equal(measured([record('2.000', '200 GET /v1/a')], EARLIER).stdout, '');
  });

  test('runs measure.js and reads the list by default, and prints nothing for an endpoint without a row', () => {
    const script = path.join(__dirname, 'measuring-time.js');
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, 'GET /v1/none'], { encoding: 'utf8' });

    assert.equal(status, 0);
    assert.equal(stdout, '');
    assert.equal(stderr, 'no endpoint of this service: GET /v1/none\n');
  });
});
