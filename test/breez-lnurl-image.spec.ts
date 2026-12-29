import { spawnSync } from 'child_process';
import { createPublicKey } from 'crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';

// The recipe of dfxswiss/breez-lnurl (docker/breez-lnurl) and its workflow: docs/release-image.md, "Image of the Breez
// LNURL server".
const ROOT = join(__dirname, '..');
const RECIPE = join(ROOT, 'docker', 'breez-lnurl');
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), 'utf8');

function checkRecipe(folder: string): { status: number | null; values: Record<string, string>; stderr: string } {
  const run = spawnSync('bash', [join(RECIPE, 'bin', 'check-recipe.sh'), folder], { encoding: 'utf8' });
  const lines = run.stdout.split('\n').filter(Boolean);
  const values = Object.fromEntries(
    lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return { status: run.status, values, stderr: run.stderr };
}

describe('recipe of dfxswiss/breez-lnurl', () => {
  let copy: string;

  beforeEach(() => {
    copy = mkdtempSync(join(tmpdir(), 'breez-lnurl-'));
    cpSync(RECIPE, copy, { recursive: true });
  });
  afterEach(() => rmSync(copy, { recursive: true, force: true }));

  it('builds the server of the pinned version of @breeztech/breez-sdk-spark', () => {
    const { status, values, stderr } = checkRecipe(RECIPE);
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(values.tag).toBe(JSON.parse(read('package.json')).dependencies['@breeztech/breez-sdk-spark']);
    const lock = JSON.parse(read('package-lock.json'));
    expect(values.tag).toBe(lock.packages['node_modules/@breeztech/breez-sdk-spark'].version);
    expect(values.revision_tag).toMatch(new RegExp(`^${values.tag}-${values.commit.slice(0, 8)}-r[1-9][0-9]*$`));
  });

  it.each([
    ['build.conf', /^TAG=.*$/m, 'TAG=v1'],
    ['build.conf', /^TAG=.*$/m, 'TAG="0.28.3"'],
    ['build.conf', /^COMMIT=.*$/m, 'COMMIT=a2732768'],
    ['build.conf', /^REVISION=.*$/m, 'REVISION=01'],
    ['build.conf', /^REVISION=.*$/m, 'REVISION=1\nREVISION=2'],
    ['build.conf', /^REVISION=.*$/m, ''],
    ['build.conf', /^REPO=.*$/m, 'REPO=https://example.com/spark-sdk.git'],
    ['build.conf', /^IMAGE=.*$/m, 'IMAGE=dfxswiss/wallet-api'],
    ['build.conf', /^IMAGE=/m, 'export IMAGE='],
    ['build.conf', /^IMAGE=/m, 'OTHER=1\nIMAGE='],
    ['Dockerfile', /(alpine:3\.\d+)@sha256:\w+$/m, '$1'],
    ['Dockerfile', / --locked/, ''],
    ['Dockerfile', /-p lnurl \\$/m, '-p lnurl && cargo build -p other \\'],
    ['Dockerfile', /^RUN cargo build .*$/m, 'RUN cargo build -p lnurl # --locked \\'],
    ['Dockerfile', /-p lnurl \\$/m, '-p lnurl && cargo +1.95.0 build -p lnurl \\'],
    ['Dockerfile', /-p lnurl \\$/m, '-p lnurl && echo "$(cargo build -p lnurl) --locked" \\'],
    ['Dockerfile', /^RUN cargo build /m, 'RUN ["cargo", "build", "-p", "lnurl"]\nRUN cargo build '],
    ['Dockerfile', /^USER .*$/m, 'USER root'],
  ])('refuses a changed %s (%s -> %s)', (file, from, to) => {
    const text = readFileSync(join(copy, file), 'utf8');
    const changed = text.replace(from, to);
    expect(changed).not.toBe(text);
    writeFileSync(join(copy, file), changed);
    const { status, values, stderr } = checkRecipe(copy);
    expect({ status, values }).toEqual({ status: 1, values: {} });
    expect(stderr).toContain('ERR: breez-lnurl recipe: ');
  });

  it('holds an ECDSA P-256 public key', () => {
    const text = read('docker', 'breez-lnurl', 'image-signing.pub');
    expect(createPublicKey(text).asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
  });
});

describe('workflow of dfxswiss/breez-lnurl', () => {
  type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: unknown };
  type Job = { environment?: string; needs?: string; if?: string; outputs?: Record<string, string>; steps: Step[] };
  const jobs = parse(read('.github', 'workflows', 'breez-lnurl-image.yml')).jobs as Record<string, Job>;
  const secretsOf = (value: unknown) =>
    [...new Set([...JSON.stringify(value).matchAll(/secrets\.(\w+)/g)].map((match) => match[1]))].sort();

  it('gives each secret only to the steps that need it, and none to the job that builds', () => {
    const uses = Object.entries(jobs).flatMap(([id, { steps, ...job }]) => {
      expect({ id, secrets: secretsOf(job) }).toEqual({ id, secrets: [] });
      return steps.filter((step) => secretsOf(step).length > 0).map((step) => [id, step.name, secretsOf(step)]);
    });
    const signing = ['BREEZ_LNURL_SIGNING_KEY', 'BREEZ_LNURL_SIGNING_PASSWORD'];
    expect(uses).toEqual([
      ['key', 'Check the signing key', signing],
      ['publish', 'Check the signing key', signing],
      ['publish', 'Log in to Docker Hub', ['DOCKER_PASSWORD', 'DOCKER_USERNAME']],
      ['publish', 'Sign the digest', signing],
    ]);
    expect(jobs.check.environment).toBeUndefined();
    expect(jobs.key.environment).toBe('development');
    expect(jobs.build.environment).toBeUndefined();
    expect(jobs.publish.environment).toBe('development');
  });

  it('checks the branch first and builds and publishes only after the jobs check and key', () => {
    expect(jobs.check.steps[0].env).toEqual({ REF: '${{ github.ref }}' });
    expect(jobs.check.steps[0].run).toContain('if [ "${REF}" != "refs/heads/develop" ]; then');
    expect(jobs.key).toMatchObject({ needs: 'check', if: "needs.check.outputs.build == 'true'" });
    expect(jobs.build.needs).toBe('key');
    expect(jobs.build.if).toBeUndefined();
    expect(jobs.publish.needs).toBe('build');
    expect(jobs.publish.if).toBeUndefined();
  });

  // GitHub drops a job output that contains a secret of the job's environment.
  it('takes no output from a job with an environment and reads the recipe in build and publish', () => {
    const outputs = Object.entries(jobs).map(([id, job]) => [id, Object.keys(job.outputs ?? {})]);
    expect(outputs).toEqual([
      ['check', ['build']],
      ['key', []],
      ['build', ['digest']],
      ['publish', []],
    ]);
    const { values } = checkRecipe(RECIPE);
    const expected = Object.entries(values).map(([key, value]) => `${key.toUpperCase()}=${value}\n`);
    for (const job of [jobs.build, jobs.publish]) {
      const folder = mkdtempSync(join(tmpdir(), 'github-env-'));
      const env = { ...process.env, GITHUB_ENV: join(folder, 'env') };
      const { status } = spawnSync('bash', ['-c', job.steps[1].run ?? 'exit 1'], { cwd: ROOT, env });
      expect({ status, env: readFileSync(env.GITHUB_ENV, 'utf8') }).toEqual({ status: 0, env: expected.join('') });
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('pins every action by commit and every tool image by digest', () => {
    const actions = Object.values(jobs).flatMap(({ steps }) => steps.flatMap((step) => step.uses ?? []));
    expect(actions.filter((uses) => !/@[0-9a-f]{40}$/.test(uses))).toEqual([]);
    const sources = read('docker', 'breez-lnurl', 'bin', 'install-tools.sh').match(/source=\S+\/\S+/g) ?? [];
    expect(sources).toHaveLength(4);
    expect(sources.filter((source) => !/@sha256:[0-9a-f]{64}$/.test(source))).toEqual([]);
    const buildx = jobs.build.steps.find((step) => step.uses?.startsWith('docker/setup-buildx-action@'));
    expect(buildx?.with).toEqual({
      'driver-opts': expect.stringMatching(/^image=moby\/buildkit:v[\d.]+@sha256:[0-9a-f]{64}$/),
    });
  });
});

describe('lookup of a revision tag', () => {
  const manifest = 'https://index.docker.io/v2/dfxswiss/breez-lnurl/manifests/1.2.3-abcdef01-r1';
  // The lines of `crane digest -v` that name the HEAD, the GET and their status, and its last line.
  const answers = (head: number, get: number | undefined, error: string, url = manifest) =>
    [
      `2026/12/29 14:08:10 --> HEAD ${url}`,
      `2026/12/29 14:08:10 <-- ${head} ${url} (101.697042ms)`,
      `2026/12/29 14:08:11 --> GET ${url}`,
      ...(get ? [`2026/12/29 14:08:11 <-- ${get} ${url} (233.090584ms)`] : []),
      `Error: GET ${url}: ${error}`,
    ].join('\n');
  const unknown = 'MANIFEST_UNKNOWN: manifest unknown; unknown tag=1.2.3-abcdef01-r1';
  const digest = `sha256:${'a'.repeat(64)}`;
  let bin: string;

  beforeEach(() => (bin = mkdtempSync(join(tmpdir(), 'crane-'))));
  afterEach(() => rmSync(bin, { recursive: true, force: true }));

  // A stand-in for crane that gives the recorded answer.
  function lookup(answer: string, exit: number) {
    writeFileSync(join(bin, 'answer'), `${answer}\n`);
    const stream = exit === 0 ? 1 : 2;
    const crane = `#!/bin/sh\ncat '${join(bin, 'answer')}' >&${stream}\nexit ${exit}\n`;
    writeFileSync(join(bin, 'crane'), crane, { mode: 0o755 });
    const script = join(RECIPE, 'bin', 'registry-digest.sh');
    const { status, stdout } = spawnSync('bash', [script, 'dfxswiss/breez-lnurl:1.2.3-abcdef01-r1'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    return { status, stdout };
  }

  it('prints the digest of a tag that exists, and nothing for a tag that does not', () => {
    expect(lookup(digest, 0)).toEqual({ status: 0, stdout: `${digest}\n` });
    expect(lookup(answers(404, 404, unknown), 1)).toEqual({ status: 0, stdout: '' });
  });

  it.each([
    ['missing repository', answers(401, 401, 'UNAUTHORIZED: authentication required')],
    ['transport failure', 'Error: Get "https://index.docker.io/v2/": dial tcp: connect: connection refused'],
    ['mixed error', answers(404, 404, 'multiple errors: MANIFEST_UNKNOWN: manifest unknown; DENIED: denied')],
    ['HEAD with another status', answers(503, 404, unknown)],
    ['GET with another status', answers(404, 403, unknown)],
    ['GET without a status', answers(404, undefined, unknown)],
    ['404 of another repository', answers(404, 404, unknown, manifest.replace('breez-lnurl', 'wallet-api'))],
  ])('fails on a %s', (_, answer) => {
    expect(lookup(answer, 1)).toEqual({ status: 1, stdout: '' });
  });
});
