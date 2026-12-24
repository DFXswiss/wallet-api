import { spawnSync } from 'child_process';
import { join } from 'path';

// The script that renews docs/response-times.csv has its tests beside it (scripts/response-times/*.test.js, node:test):
// what it reads, what it keeps, the routes it finds in the code and the form of the committed file.
const SCRIPTS = join(__dirname, '..', 'scripts', 'response-times');

describe('scripts/response-times', () => {
  it.each(['update.test.js', 'routes.test.js', 'touched.test.js', 'check.test.js', 'measure.test.js'])(
    'passes every case of %s',
    (file) => {
      const result = spawnSync(process.execPath, ['--test', join(SCRIPTS, file)], { encoding: 'utf8' });

      expect({ status: result.status, output: result.status ? result.stdout + result.stderr : '' }).toEqual({
        status: 0,
        output: '',
      });
    },
    60_000,
  );

  it('finds exactly one row for every endpoint of the code in docs/response-times.csv', () => {
    const result = spawnSync(process.execPath, [join(SCRIPTS, 'update.js'), '--check'], { encoding: 'utf8' });

    expect({ status: result.status, output: result.status ? result.stdout + result.stderr : '' }).toEqual({
      status: 0,
      output: '',
    });
  }, 60_000);
});
