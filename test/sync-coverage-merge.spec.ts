import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The last step of the heavy job "Sync tests" (.github/workflows/wallet-api-heavy.yml): scripts/sync-coverage-merge.mjs
// merges the raw coverage of the parts of `npm run test:sync` and passes only when every named part is there and the
// merged coverage meets the 100 % of jest.sync.config.js, so a branch or line covered by one part counts for the whole.

const SCRIPT = join(__dirname, '..', 'scripts', 'sync-coverage-merge.mjs');
const FILE = '/repo/src/sync/example.ts';
const LOC = { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } };

/** The raw istanbul coverage of one file of two statements, one function and one branch of two paths. */
function coverage(statements: [number, number], fn: number, branch: [number, number]) {
  return {
    [FILE]: {
      path: FILE,
      statementMap: { '0': LOC, '1': LOC },
      fnMap: { '0': { name: 'f', decl: LOC, loc: LOC, line: 1 } },
      branchMap: { '0': { loc: LOC, type: 'if', locations: [LOC, LOC], line: 1 } },
      s: { '0': statements[0], '1': statements[1] },
      f: { '0': fn },
      b: { '0': branch },
    },
  };
}

function merge(parts: Record<string, unknown>, names = Object.keys(parts)) {
  const dir = mkdtempSync(join(tmpdir(), 'sync-coverage-'));
  try {
    for (const [name, content] of Object.entries(parts)) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'coverage-final.json'), JSON.stringify(content));
    }
    const run = spawnSync(process.execPath, [SCRIPT, dir, ...names], {
      encoding: 'utf8',
      env: { ...process.env, SYNC_TEST_PART: 'shard' },
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the coverage merge of the parts of the sync tests', () => {
  it('passes when the parts together cover everything, though no part does alone', () => {
    const answer = merge({ a: coverage([1, 0], 1, [1, 0]), b: coverage([0, 2], 0, [0, 3]) });
    expect(answer.output).toContain('2 parts merged, 1 files, threshold met');
    expect(answer.status).toBe(0);
  });

  it('fails when the merged coverage misses a branch, and names the metric', () => {
    const answer = merge({ a: coverage([1, 1], 1, [1, 0]), b: coverage([1, 1], 1, [2, 0]) });
    expect(answer.status).toBe(1);
    expect(answer.output).toContain('coverage threshold for branches (100%) not met: 50%');
  });

  it('fails when a named part has no coverage file', () => {
    const answer = merge({ a: coverage([1, 1], 1, [1, 1]) }, ['a', 'missing']);
    expect(answer.status).toBe(1);
    expect(answer.output).toContain('cannot read the coverage of part missing');
  });

  it('fails without a part', () => {
    expect(merge({}, []).status).toBe(2);
  });
});
