'use strict';

/*
 * Measures the due endpoints, and only those, each in a run of its own, and enters their times into
 * docs/response-times.csv.
 *
 *   node scripts/response-times/measure.js [endpoint ...]    e.g. measure.js 'GET /v1/wallet/health'
 *   node scripts/response-times/measure.js --base <commit>   what the change since <commit> touches and has not renewed
 *
 * Without an argument it measures what check.js names as due. One run is the cases of one endpoint in
 * test/architecture/endpoints-offline.spec.ts, which starts the whole service and never reaches Production. It has a
 * database of its own on the server ARCHITECTURE_TEST_DATABASE_URL names (its role may create databases and roles), made for the
 * run and dropped after it, and renews one row.
 *
 * The service records each request itself (src/common/request-time.ts); update.js enters the record. A measurement in
 * another VM is entered the same way: the records are part of the output, so the log is a source for update.js. An
 * endpoint whose cases all end refused keeps its old value and is named at the end: its value comes from the log of
 * staging or Production. The endpoints of refused.js refuse on purpose: their refusal is what is measured.
 */

const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { judgeChange, judgeRoot } = require('./check');
const { listEndpoints } = require('./routes');
const { FILE, ROOT, main: update, parseCsv, parseRecords } = require('./update');

// The name of a case starts with its route as Express registers it: `GET /v1/wallet/history/:id (label) reaches ...`.
function namePattern(endpoint) {
  const route = endpoint.replace(/\{(\w+)\}/g, ':$1').replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return ` ${route} \\(`;
}

// Gives `work` the URL of a new database on the server of `url` and drops the database afterwards.
async function withDatabase(url, work) {
  if (!url) throw new Error('ARCHITECTURE_TEST_DATABASE_URL must name a Postgres server for the databases of the runs');
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const name = `response_times_${randomBytes(8).toString('hex')}`;
    await client.query(`CREATE DATABASE ${name}`);
    try {
      const own = new URL(url);
      own.pathname = `/${name}`;
      return await work(own.href);
    } finally {
      await client.query(`DROP DATABASE ${name} WITH (FORCE)`);
    }
  } finally {
    await client.end();
  }
}

// Runs the cases of one endpoint, which leave their records in `recordFile`; gives the exit code of the test.
function runCases(endpoint, recordFile) {
  const jest = path.join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js');
  const args = [jest, '-c', 'jest.architecture.config.js', 'endpoints-offline', '-t', namePattern(endpoint)];
  return withDatabase(process.env.ARCHITECTURE_TEST_DATABASE_URL, (databaseUrl) => {
    const env = { ...process.env, ARCHITECTURE_TEST_DATABASE_URL: databaseUrl, RESPONSE_TIMES_FILE: recordFile };
    return spawnSync(process.execPath, args, { cwd: ROOT, env, stdio: 'inherit' }).status;
  });
}

// One run: whether it renewed the row of `endpoint`. A run whose test fails enters nothing.
async function measureOne(endpoint, { file, endpoints, log, run }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    const recordFile = path.join(directory, 'records.log');
    fs.writeFileSync(recordFile, '');
    const status = await run(endpoint, recordFile);
    if (status !== 0) {
      log(`the test of ${endpoint} ended with ${status}: nothing is entered`);
      return false;
    }
    // The setup of the test sends requests of its own: only what was asked for is entered.
    const lines = fs.readFileSync(recordFile, 'utf8').split('\n');
    const own = lines.filter((line) => parseRecords(line).some((record) => record.endpoint === endpoint));
    own.forEach((line) => log(line));
    fs.writeFileSync(recordFile, `${own.join('\n')}\n`);

    const time = () => (fs.existsSync(file) ? parseCsv(fs.readFileSync(file, 'utf8')) : new Map()).get(endpoint);
    const before = time()?.measuredAt ?? '';
    update([recordFile], { file, endpoints, log });
    return time().measuredAt !== before;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main(args, { file = FILE, endpoints = listEndpoints(ROOT), log = console.log, run = runCases } = {}) {
  const isChange = args[0] === '--base' && args.length === 2;
  const unknown = isChange ? [] : args.filter((name) => !endpoints.includes(name));
  if (unknown.length) throw new Error(`no endpoint of this service: ${unknown.join(', ')}`);
  const due = () => (isChange ? judgeChange(ROOT, args[1]) : judgeRoot(ROOT)).due.map((entry) => entry.endpoint);
  const wanted = args.length && !isChange ? args : due();
  if (!wanted.length) {
    log('nothing is due');
    return 0;
  }

  const left = [];
  for (const endpoint of wanted) {
    if (!(await measureOne(endpoint, { file, endpoints, log, run }))) left.push(endpoint);
  }
  if (left.length)
    log(`not measured, take them from the log of staging or Production (update.js):\n${left.join('\n')}`);
  return left.length ? 1 : 0;
}

module.exports = { main, namePattern };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    },
  );
}
