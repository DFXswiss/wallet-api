'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main, namePattern } = require('./measure');
const { DEFAULT_MAX_MS } = require('./maximum');
const { HEADER, formatCsv, readRows } = require('./update');

// The last three columns of a row at the default maximum.
const DEFAULT = `${DEFAULT_MAX_MS},,`;
const ENDPOINTS = ['GET /a', 'GET /a/{id}', 'POST /a'];
const TIME = '2026-01-31T08:58:08.537Z';
const OLD = '2026-01-30T08:58:08.537Z';

// Runs measure.js with a stand-in for the test runs: `runs` gives per endpoint its records and the exit code.
async function measure(args, runs) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const file = path.join(directory, 'response-times.csv');
  const lines = [];
  const asked = [];
  const rows = [`GET /a,1.0,${OLD}`, 'POST /a,0,0', 'GET /a/{id},0,0'].map((row) => `${row},${DEFAULT}`);
  fs.writeFileSync(file, `${[HEADER, ...rows].join('\n')}\n`);
  try {
    const run = async (endpoint, recordFile) => {
      asked.push(endpoint);
      const [status, ...records] = runs[endpoint];
      fs.writeFileSync(recordFile, records.map((record) => `response-time ${record}\n`).join(''));
      return status;
    };
    const code = await main(args, { file, endpoints: ENDPOINTS, log: (line) => lines.push(line), run });
    return { asked, code, csv: formatCsv(readRows(file)).split('\n').slice(1, -1), output: lines.join('\n') };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('selects the cases of exactly the named endpoint', () => {
  const pattern = new RegExp(namePattern('GET /v1/a/{id}'));
  assert.match('every endpoint GET /v1/a/:id (one) reaches nothing', pattern);
  assert.doesNotMatch('every endpoint GET /v1/a/:id/more (one) reaches nothing', pattern);
  assert.doesNotMatch('every endpoint GET /v1/a (one) reaches nothing', pattern);
  assert.match('every endpoint GET /v1/files/* (all) reaches nothing', new RegExp(namePattern('GET /v1/files/*')));
});

test('gives every endpoint a run of its own, which renews its row only, and prints the record', async () => {
  const result = await measure(['GET /a/{id}', 'POST /a'], {
    'GET /a/{id}': [0, `${TIME} 5.04ms 200 GET /a/{id}`, `${TIME} 9.0ms 200 GET /a`],
    'POST /a': [0, `${TIME} 7.0ms 201 POST /a`, `${TIME} 9.0ms 200 GET /a/{id}`],
  });

  assert.equal(result.code, 0);
  assert.deepEqual(result.asked, ['GET /a/{id}', 'POST /a']);
  assert.deepEqual(result.csv, [
    `GET /a,1.0,${OLD},${DEFAULT}`,
    `POST /a,7.0,${TIME},${DEFAULT}`,
    `GET /a/{id},5.0,${TIME},${DEFAULT}`,
  ]);
  assert.match(result.output, /^response-time \S+ 5\.04ms 200 GET \/a\/\{id\}$/m);
});

test('keeps the old time after a refused request or a failed test, names the endpoint and fails', async () => {
  const result = await measure(['GET /a', 'POST /a', 'GET /a/{id}'], {
    'GET /a': [0, `${TIME} 5.0ms 404 GET /a`],
    'POST /a': [1, `${TIME} 7.0ms 201 POST /a`],
    'GET /a/{id}': [0, `${TIME} 6.0ms 200 GET /a/{id}`],
  });

  assert.equal(result.code, 1);
  assert.deepEqual(result.csv, [
    `GET /a,1.0,${OLD},${DEFAULT}`,
    `POST /a,0,0,${DEFAULT}`,
    `GET /a/{id},6.0,${TIME},${DEFAULT}`,
  ]);
  assert.match(result.output, /the test of POST \/a ended with 1: nothing is entered/);
  assert.match(result.output, /not measured, .*:\nGET \/a\nPOST \/a$/);
});

test('refuses a name the service does not have', async () => {
  await assert.rejects(measure(['GET /b'], {}), /no endpoint of this service: GET \/b/);
});
