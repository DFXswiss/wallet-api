// The default CI budget (CONTRIBUTING.md, "Default CI budget") against the recorded changes of test/ci-budget.fixtures.ts:
// every recorded change of develop, staging, main and a feature branch keeps 600 runner-seconds with the current
// workflows, the same changes broke it while the light workflow also ran on the release pull requests, and the
// workflows still match the recording (no pull_request run of the light workflow).
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import { BUDGET_SECONDS, budgetErrors, Change, CHANGES, RETIRED_WORKFLOWS, totalOf } from './ci-budget.fixtures';

const ROOT = join(__dirname, '..');

describe('default CI budget', () => {
  it('keeps 600 runner-seconds for every recorded change of every branch', () => {
    expect(BUDGET_SECONDS).toBe(600);
    expect(budgetErrors(CHANGES, true)).toEqual([]);
    expect([...new Set(CHANGES.map((change) => change.branch))].sort()).toEqual([
      'develop',
      'feature',
      'main',
      'staging',
    ]);
  });

  it('records the overrun of develop and staging before the release pull requests took the push run', () => {
    const before = Object.fromEntries(CHANGES.map((change) => [change.sha.slice(0, 8), totalOf(change, false)]));
    const after = Object.fromEntries(CHANGES.map((change) => [change.sha.slice(0, 8), totalOf(change, true)]));
    expect(before).toEqual({
      ea495c01: 649,
      caceb5b5: 611,
      '914820f6': 717,
      '428d2982': 857,
      ed219b60: 677,
      '4188024d': 338,
      e57e78f7: 395,
    });
    expect(after).toEqual({
      ea495c01: 365,
      caceb5b5: 353,
      '914820f6': 419,
      '428d2982': 481,
      ed219b60: 329,
      '4188024d': 338,
      e57e78f7: 279,
    });
    expect(budgetErrors(CHANGES, false)).toEqual([
      'develop ea495c01: 649 s > 600 s',
      'develop caceb5b5: 611 s > 600 s',
      'develop 914820f6: 717 s > 600 s',
      'staging 428d2982: 857 s > 600 s',
      'staging ed219b60: 677 s > 600 s',
    ]);
  });

  it('drops every workflow_run start of the release gate, which starts on pull_request alone', () => {
    const gate = parse(readFileSync(join(ROOT, '.github', 'workflows', 'release-gate-main.yml'), 'utf8'));
    expect(Object.keys(gate.on)).toEqual(['pull_request']);
    const runs = CHANGES.flatMap((change) => change.runs).filter((run) => run.workflow === gate.name);
    expect(runs.filter((run) => !run.dropped).map((run) => run.event)).toEqual(['pull_request', 'pull_request']);
    expect(runs.filter((run) => run.dropped).every((run) => run.event === 'workflow_run')).toBe(true);
  });

  it('drops only the light pull_request run, the follow-ups of its completion and the gate follow-ups', () => {
    for (const change of CHANGES) {
      for (const run of change.runs.filter((r) => r.dropped)) {
        const lightPr = run.workflow === 'Wallet API CI' && run.event === 'pull_request';
        const followUp = run.event === 'workflow_run' && ['dfx pr guard', 'release gate'].includes(run.workflow);
        expect({ sha: change.sha, runId: run.runId, kind: lightPr || followUp }).toEqual({
          sha: change.sha,
          runId: run.runId,
          kind: true,
        });
      }
      // a change with a release pull request run drops exactly one light run of it
      const light = change.runs.filter((r) => r.workflow === 'Wallet API CI' && r.event === 'pull_request');
      expect(light.every((r) => r.dropped)).toBe(true);
      expect(light.length).toBeLessThanOrEqual(1);
    }
  });

  it('matches the workflows: the light workflow has no pull_request run, its push run stays', () => {
    const ci = parse(readFileSync(join(ROOT, '.github', 'workflows', 'wallet-api-ci.yml'), 'utf8'));
    expect(Object.keys(ci.on).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(ci.on.push.branches).toEqual(['develop', 'staging', 'main']);
    const contributing = readFileSync(join(ROOT, 'CONTRIBUTING.md'), 'utf8').replace(/\s+/g, ' ');
    expect(contributing).toContain('must use **at most 10 runner-minutes in total**');
    // the totals after leave out the retired workflows: no workflow file carries their names any more
    const names = readdirSync(join(ROOT, '.github', 'workflows'))
      .filter((file) => /\.ya?ml$/.test(file))
      .map((file) => String(parse(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')).name));
    for (const retired of RETIRED_WORKFLOWS)
      expect({ retired, present: names.includes(retired) }).toEqual({ retired, present: false });
  });

  it('holds the boundary: 600 s keeps the budget, 601 s breaks it, an unknown time is never zero', () => {
    const change = (seconds: number | null): Change => ({
      branch: 'develop',
      sha: 'a'.repeat(40),
      what: 'boundary',
      runs: [
        { runId: 1, workflow: 'Wallet API CI', event: 'push', seconds: 500 },
        { runId: 2, workflow: 'wallet-api DEV', event: 'push', seconds },
      ],
    });
    expect(budgetErrors([change(100)], true)).toEqual([]);
    expect(budgetErrors([change(101)], true)).toEqual(['develop aaaaaaaa: 601 s > 600 s']);
    expect(() => totalOf(change(null), true)).toThrow('has no measured runner time');
    expect(() => budgetErrors([change(null)], true)).toThrow('has no measured runner time');
    expect(() => totalOf(change(1.5), true)).toThrow('has no measured runner time');
    // a dropped run counts before, not after
    const dropped = change(100);
    dropped.runs.push({ runId: 3, workflow: 'Wallet API CI', event: 'pull_request', seconds: 250, dropped: true });
    expect(totalOf(dropped, false)).toBe(850);
    expect(totalOf(dropped, true)).toBe(600);
  });
});
