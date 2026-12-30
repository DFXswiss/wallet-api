'use strict';

/*
 * Measures one endpoint for the nightly measuring run (.agent/measuring.json) and prints the record its row was renewed
 * from as the only line of the standard output, with the maximum of the row behind it (`max_ms=500`), which update.js
 * passes over; the rest goes to the standard error. measure.js prints every record of
 * the endpoint, also those that are no value of it (a refused request, the end of a stream), so the record is found as
 * update.js finds it. An endpoint that was not measured prints nothing.
 *
 *   node scripts/measuring-time.js '<endpoint>'
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { FILE, ROOT, isCounted, parseRecords, readRows } = require('./response-times/update');

const MEASURE = path.join(__dirname, 'response-times', 'measure.js');

// The line of `output` whose record gave the row its value: of two of the same millisecond the slower one.
function lineOf(output, endpoint, measuredAt) {
  const found = output.split('\n').flatMap((line) =>
    parseRecords(line)
      .filter((record) => record.endpoint === endpoint && record.measuredAt === measuredAt && isCounted(record))
      .map((record) => ({ line, ms: record.ms })),
  );
  return found.sort((a, b) => b.ms - a.ms)[0]?.line;
}

function measure(endpoint, script) {
  const env = {
    ...process.env,
    ENVIRONMENT: 'loc',
    WALLET_SESSION_SECRET: 'measuring-run-test-secret-of-32-characters',
    ARCHITECTURE_TEST_DATABASE_URL: 'postgres://postgres:wallet@127.0.0.1:55432/postgres',
  };
  const stdio = ['ignore', 'pipe', 'inherit'];
  const { stdout } = spawnSync(process.execPath, [script, endpoint], { cwd: ROOT, encoding: 'utf8', env, stdio });
  process.stderr.write(stdout);
  return stdout;
}

function main(endpoint, { script = MEASURE, file = FILE } = {}) {
  const output = measure(endpoint, script);
  const row = readRows(file).get(endpoint);
  const line = lineOf(output, endpoint, row?.measuredAt);
  if (line) console.log(`${line} max_ms=${row.max}`);
}

module.exports = { lineOf, main };

if (require.main === module) main(process.argv[2]);
