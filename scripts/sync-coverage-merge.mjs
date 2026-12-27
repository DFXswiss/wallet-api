#!/usr/bin/env node
// The last step of the heavy job "Sync tests" (.github/workflows/wallet-api-heavy.yml): the suite of `npm run
// test:sync` runs in parts on runners of their own (jest.sync.config.js, SYNC_TEST_PART), and each part checks no
// coverage threshold. This script merges the raw coverage of every part and checks the threshold of
// jest.sync.config.js on the whole, so the job holds the same 100 % as one run of the whole suite.
//   node scripts/sync-coverage-merge.mjs <dir> <part>...
// reads <dir>/<part>/coverage-final.json of each named part; a missing or unreadable part fails, so a part that did not
// run can never pass as covered. Prints the summary and every file below 100 %.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const libCoverage = require('istanbul-lib-coverage');
const libReport = require('istanbul-lib-report');
const reports = require('istanbul-reports');

export const METRICS = ['statements', 'branches', 'functions', 'lines'];

/** Merges the raw coverage objects (`coverage-final.json`) of the parts into one coverage map. */
export function mergeParts(parts) {
  const map = libCoverage.createCoverageMap({});
  for (const part of parts) map.merge(part);
  return map;
}

/** The problems of a merged coverage map against a jest `coverageThreshold.global`, or none. */
export function thresholdProblems(map, global) {
  if (map.files().length === 0) return ['no covered file'];
  const summary = map.getCoverageSummary();
  const problems = [];
  for (const metric of METRICS) {
    const wanted = global?.[metric];
    if (wanted === undefined) continue;
    const pct = summary[metric].pct;
    if (!(pct >= wanted)) problems.push(`coverage threshold for ${metric} (${wanted}%) not met: ${pct}%`);
  }
  return problems;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [dir, ...names] = process.argv.slice(2);
  if (!dir || names.length === 0) {
    console.error('usage: sync-coverage-merge.mjs <dir> <part>...');
    process.exit(2);
  }
  const parts = [];
  for (const name of names) {
    const file = join(dir, name, 'coverage-final.json');
    try {
      parts.push(JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      console.error(`sync coverage: cannot read the coverage of part ${name} (${file}): ${error.message}`);
      process.exit(1);
    }
  }
  delete process.env.SYNC_TEST_PART;
  const { coverageThreshold } = require('../jest.sync.config.js');
  const map = mergeParts(parts);
  const context = libReport.createContext({ coverageMap: map });
  reports.create('text', { skipFull: true }).execute(context);
  reports.create('text-summary').execute(context);
  const problems = thresholdProblems(map, coverageThreshold.global);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`sync coverage: ${problem}`);
    process.exit(1);
  }
  console.log(`sync coverage: ${names.length} parts merged, ${map.files().length} files, threshold met`);
}
