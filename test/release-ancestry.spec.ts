import { spawnSync } from 'child_process';
import { join } from 'path';

// scripts/release-ancestry.sh decides the status "Release source branch" and the release automation
// (release-pr-status.yml, auto-release-pr.yaml). Its behaviour test builds synthetic histories of the release path in
// temporary repositories: a normal release history, the criss-cross of DFXswiss/app#1854 and its repair, a commit made
// directly on main, a squash release, an octopus merge, a develop -> staging criss-cross and wrong arguments.
describe('scripts/release-ancestry.sh', () => {
  it('passes every case of scripts/release-ancestry.test.sh', () => {
    const result = spawnSync('bash', [join(__dirname, '..', 'scripts', 'release-ancestry.test.sh')], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
    expect(result.stdout).toContain('release-ancestry: all cases passed');
  });
});
