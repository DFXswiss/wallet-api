'use strict';

/*
 * Measures the due endpoints, and only those, and enters their times into docs/response-times.csv.
 *
 *   node scripts/response-times/measure.js [endpoint ...]   e.g. measure.js 'GET /v1/wallet/health'
 *
 * Without a name it measures what check.js names as due. It runs the cases of these endpoints in
 * test/architecture/endpoints-offline.spec.ts, which starts the whole service against the throw-away Postgres database
 * ARCHITECTURE_TEST_DATABASE_URL names (it wipes that database) and never reaches Production. The service records each
 * request itself (src/common/request-time.ts); update.js enters the records, so an endpoint whose case ends refused
 * keeps its old value. Such an endpoint is named at the end: its value comes from the log of Production (update.js).
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { judgeRoot } = require('./check');
const { listEndpoints } = require('./routes');
const { FILE, ROOT, main: update, parseCsv, parseRecords } = require('./update');

// The name of a case starts with its route as Express registers it: `GET /v1/wallet/history/:id (label) reaches ...`.
function namePattern(endpoints) {
  const routes = endpoints.map((endpoint) =>
    endpoint.replace(/\{(\w+)\}/g, ':$1').replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`),
  );
  return ` (?:${routes.join('|')}) \\(`;
}

function runCases(pattern, recordFile) {
  const jest = path.join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js');
  const args = [jest, '-c', 'jest.architecture.config.js', 'endpoints-offline', '-t', pattern];
  const env = { ...process.env, RESPONSE_TIMES_FILE: recordFile };
  return spawnSync(process.execPath, args, { cwd: ROOT, env, stdio: 'inherit' }).status;
}

function main(args, { file = FILE, endpoints = listEndpoints(ROOT), log = console.log, run = runCases } = {}) {
  const unknown = args.filter((name) => !endpoints.includes(name));
  if (unknown.length) throw new Error(`no endpoint of this service: ${unknown.join(', ')}`);
  const wanted = args.length ? args : judgeRoot(ROOT).due.map((entry) => entry.endpoint);
  if (!wanted.length) {
    log('nothing is due');
    return 0;
  }

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    const recordFile = path.join(directory, 'records.log');
    fs.writeFileSync(recordFile, '');
    const status = run(namePattern(wanted), recordFile);
    if (status) log(`the test ended with ${status}; what it measured counts, a refused request does not`);

    // The setup of the test sends requests of its own: only what was asked for is entered.
    const lines = fs.readFileSync(recordFile, 'utf8').split('\n');
    const isWanted = (line) => parseRecords(line).some((record) => wanted.includes(record.endpoint));
    fs.writeFileSync(recordFile, `${lines.filter(isWanted).join('\n')}\n`);

    const timesOf = () => (fs.existsSync(file) ? parseCsv(fs.readFileSync(file, 'utf8')) : new Map());
    const before = timesOf();
    update([recordFile], { file, endpoints, log });
    const after = timesOf();
    const left = wanted.filter((name) => after.get(name).measuredAt === (before.get(name)?.measuredAt ?? ''));
    if (left.length) log(`not measured, take them from the log of Production (update.js):\n${left.join('\n')}`);
    return left.length ? 1 : 0;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { main, namePattern };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
