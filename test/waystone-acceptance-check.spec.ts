import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The last step of the opt-in Waystone acceptance (.github/workflows/wallet-api-heavy.yml, job "Waystone acceptance"):
// scripts/waystone-acceptance-check.mjs passes only a jest result in which the run succeeded, nothing is pending,
// skipped, todo or failed, and both scenario tests passed by name.

const SCRIPT = join(__dirname, '..', 'scripts', 'waystone-acceptance-check.mjs');
const REQUIRED = [
  'funds the reserve once, pays each new wallet exactly 10000 once, and moves 3000 and 2000 between them',
  'pays each new wallet 10000 exactly once from a reserve the producer funded, and moves 3000 and 2000 between them',
];

type Assertion = { title: string; status: string };

function result(assertions: Assertion[], overrides: Record<string, unknown> = {}) {
  const count = (status: string) => assertions.filter((assertion) => assertion.status === status).length;
  return {
    success: count('failed') === 0,
    numFailedTests: count('failed'),
    numPendingTests: count('pending'),
    numTodoTests: count('todo'),
    numFailedTestSuites: count('failed') > 0 ? 1 : 0,
    numPassedTests: count('passed'),
    testResults: [{ assertionResults: assertions }],
    ...overrides,
  };
}

function check(content: unknown): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'waystone-check-'));
  try {
    const file = join(dir, 'result.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    const run = spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const passed = (title: string): Assertion => ({ title, status: 'passed' });

describe('the result check of the Waystone acceptance', () => {
  it('passes a run in which every test passed, the scenario tests among them', () => {
    const answer = check(result([...REQUIRED.map(passed), passed('another test')]));
    expect(answer.status).toBe(0);
    expect(answer.output).toContain('3 tests passed, none pending or failed');
  });

  it.each([
    ['a skipped (pending) test', [...REQUIRED.map(passed), { title: 'x', status: 'pending' }]],
    ['a todo test', [...REQUIRED.map(passed), { title: 'x', status: 'todo' }]],
    ['a failed test', [...REQUIRED.map(passed), { title: 'x', status: 'failed' }]],
    ['a skipped scenario test', [passed(REQUIRED[0]), { title: REQUIRED[1], status: 'pending' }]],
    ['a missing scenario test', [passed(REQUIRED[0]), passed('another test')]],
    ['no test at all', []],
  ])('fails %s', (_case, assertions) => {
    expect(check(result(assertions as Assertion[])).status).toBe(1);
  });

  it('fails an unsuccessful run, a missing count and a file that is no result', () => {
    expect(check(result(REQUIRED.map(passed), { success: false })).status).toBe(1);
    expect(check(result(REQUIRED.map(passed), { numPendingTests: undefined })).status).toBe(1);
    expect(check('not json').status).toBe(1);
    expect(check(null).status).toBe(1);
  });
});
