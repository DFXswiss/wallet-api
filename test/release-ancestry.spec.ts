import { execFile } from 'child_process';
import { join } from 'path';
import { testEnded } from './support/poll';

const SCRIPT = join(__dirname, '..', 'scripts', 'release-ancestry.test.sh');

// scripts/release-ancestry.sh decides the status "Release source branch" and the release automation
// (release-pr-status.yml, auto-release-pr.yaml). Its behaviour test builds synthetic histories of the release path in
// temporary repositories: a normal release history, the criss-cross of DFXswiss/app#1854 and its repair, a commit made
// directly on main, a squash release, an octopus merge, a develop -> staging criss-cross and wrong arguments.
describe('scripts/release-ancestry.sh', () => {
  // The script has no time limit of its own (A38). The timeout of the test only ends a script that hangs: it is longer
  // than the time limit of the CI job.
  it('passes every case of scripts/release-ancestry.test.sh', async () => {
    const options = { encoding: 'utf8', signal: testEnded() } as const;
    const result = await new Promise<{ error: Error | null; stdout: string; stderr: string }>((resolve) => {
      const child = execFile('bash', [SCRIPT], options, (error, stdout, stderr) => {
        resolve({ error, stdout, stderr });
      });
      child.stdin?.end();
    });
    // `error` is null only for the exit code 0.
    expect({ error: result.error, stderr: result.stderr }).toEqual({ error: null, stderr: '' });
    expect(result.stdout).toContain('release-ancestry: all cases passed');
  }, 600_000);
});
