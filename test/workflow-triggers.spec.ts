import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// GitHub restricts pull_request_target on public repositories, and a workflow on it runs with a write token next to
// pull request input. No workflow of this repository uses it; see CONTRIBUTING.md.
const FORBIDDEN_TRIGGER = 'pull_request_target';

const workflowDir = join(__dirname, '..', '.github', 'workflows');

function stripComments(source: string): string {
  return source
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .join('\n');
}

function usesForbiddenTrigger(source: string): boolean {
  return stripComments(source).includes(FORBIDDEN_TRIGGER);
}

function workflowFiles(): string[] {
  return readdirSync(workflowDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
}

describe('workflow triggers', () => {
  it('finds the workflows', () => {
    expect(workflowFiles()).toEqual(expect.arrayContaining(['wallet-api-ci.yml', 'release-pr-status.yml']));
    // the retired gate, guard and event signal (the Hub of agent.dfx.swiss does their work) stay gone
    for (const retired of ['a38-guard.yml', 'a38-pr-event.yml', 'ci-after-review-1.yml']) {
      expect(workflowFiles()).not.toContain(retired);
    }
  });

  it.each(workflowFiles())('%s does not use pull_request_target', (name) => {
    expect(usesForbiddenTrigger(readFileSync(join(workflowDir, name), 'utf8'))).toBe(false);
  });

  it('detects the trigger in every YAML form', () => {
    expect(usesForbiddenTrigger('on:\n  pull_request_target:\n    types: [opened]\n')).toBe(true);
    expect(usesForbiddenTrigger('on: [push, pull_request_target]\n')).toBe(true);
    expect(usesForbiddenTrigger('on: pull_request_target\n')).toBe(true);
    expect(usesForbiddenTrigger("on:\n  'pull_request_target':\n")).toBe(true);
  });

  it('ignores the name in comments', () => {
    expect(usesForbiddenTrigger('# never use pull_request_target\non:\n  pull_request:\n')).toBe(false);
    expect(usesForbiddenTrigger('on:\n  pull_request: # not pull_request_target\n')).toBe(false);
  });
});
