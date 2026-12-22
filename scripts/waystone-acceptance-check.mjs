#!/usr/bin/env node
// The last step of the opt-in Waystone acceptance (.github/workflows/wallet-api-heavy.yml, job "Waystone acceptance"):
// reads the jest result file of test/sync/regtest/waystone-shared.regtest-spec.ts and fails unless the run succeeded,
// no test is pending, skipped, todo or failed, and the scenario tests below passed by name. So the job can never pass on
// skipped tests or with a scenario left out. Prints only counts and the titles of the scenario tests.
import { readFileSync } from 'node:fs';

/** The tests the acceptance stands on: the welcome grant and the transfers, with the stand-in and the real producer. */
export const REQUIRED_TESTS = [
  'funds the reserve once, pays each new wallet exactly 10000 once, and moves 3000 and 2000 between them',
  'pays each new wallet 10000 exactly once from a reserve the producer funded, and moves 3000 and 2000 between them',
];

/** The problems of a jest result (`--json`), or none. */
export function problemsOf(result) {
  const problems = [];
  if (!result || typeof result !== 'object') return ['no jest result'];
  if (result.success !== true) problems.push('the run did not succeed');
  for (const key of ['numFailedTests', 'numPendingTests', 'numTodoTests', 'numFailedTestSuites']) {
    if (result[key] !== 0) problems.push(`${key} is ${result[key]}, not 0`);
  }
  if (!(result.numPassedTests > 0)) problems.push('no test passed');
  const assertions = (result.testResults ?? []).flatMap((suite) => suite.assertionResults ?? []);
  for (const assertion of assertions) {
    if (assertion.status !== 'passed') problems.push(`not passed (${assertion.status}): ${assertion.title}`);
  }
  for (const title of REQUIRED_TESTS) {
    if (!assertions.some((assertion) => assertion.title === title && assertion.status === 'passed')) {
      problems.push(`required test did not pass: ${title}`);
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const file = process.argv[2];
  let result;
  try {
    result = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`waystone acceptance: cannot read ${file}: ${error.message}`);
    process.exit(1);
  }
  const problems = problemsOf(result);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`waystone acceptance: ${problem}`);
    process.exit(1);
  }
  console.log(`waystone acceptance: ${result.numPassedTests} tests passed, none pending or failed`);
  for (const title of REQUIRED_TESTS) console.log(`passed: ${title}`);
}
