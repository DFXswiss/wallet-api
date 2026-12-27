import { spawnSync } from 'child_process';
import { join } from 'path';

// The heavy test runs (test/heavy-runs.json, docs/test-results.csv) have their tests beside the scripts that start them and enter a result
// (scripts/heavy-runs/*.test.js, node:test): the definition, the list and the heavy tests of the code agree.
describe('scripts/heavy-runs', () => {
  it.each(['command', 'run', 'prepare', 'enter', 'check', 'entries', 'fold'])(
    'passes every case of %s.test.js',
    (name) => {
      const script = join(__dirname, '..', 'scripts', 'heavy-runs', `${name}.test.js`);
      // The cases ask Jest which files each run takes, so they need the environment of a plain start.
      const env = { ...process.env, SYNC_TEST_PART: undefined, NODE_OPTIONS: undefined };
      const result = spawnSync(process.execPath, ['--test', script], { encoding: 'utf8', env });

      expect({ status: result.status, output: result.status ? result.stdout + result.stderr : '' }).toEqual({
        status: 0,
        output: '',
      });
    },
    120_000,
  );
});
