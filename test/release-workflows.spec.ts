import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// The release secrets (Docker Hub, dispatch) and the identity token of the image publish endpoint are protected by
// GitHub environments, not by the branch check inside a workflow file that a branch can edit
// (docs/release-image.md, "GitHub settings of the release workflows").

const workflowDir = join(__dirname, '..', '.github', 'workflows');

interface Job {
  id: string;
  lines: string[];
}

function workflowFiles(): string[] {
  return readdirSync(workflowDir)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .sort();
}

function readWorkflow(file: string): string {
  return readFileSync(join(workflowDir, file), 'utf8');
}

// Only full-line comments are dropped: a `#` later in a line may be part of a string or a shell command.
function codeLines(text: string): string[] {
  return text.split('\n').map((line) => (/^\s*#/.test(line) ? '' : line));
}

// A top-level key line (`jobs:`), also with a trailing comment.
const jobsKey = /^jobs:\s*(?:#.*)?$/;

// The workflows of this repository use two-space indentation: `jobs:` at column 0, job ids at column 2, job keys at
// column 4. The jobs block ends at the next line at column 0.
function jobsOf(text: string): Job[] {
  const lines = codeLines(text);
  const start = lines.findIndex((line) => jobsKey.test(line));
  if (start < 0) return [];

  const jobs: Job[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const id = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (id) {
      jobs.push({ id: id[1], lines: [] });
    } else if (jobs.length > 0) {
      jobs[jobs.length - 1].lines.push(line);
    }
  }
  return jobs;
}

// Every line outside the jobs block: before `jobs:` and after it (top-level keys such as `permissions:` or `env:` may
// follow `jobs:` as well).
function workflowLevelLines(text: string): string[] {
  const lines = codeLines(text);
  const start = lines.findIndex((line) => jobsKey.test(line));
  if (start < 0) return lines;
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
  return [...lines.slice(0, start), ...(end < 0 ? [] : lines.slice(end))];
}

// The environment of a job in the short form `environment: name` (quoted or not, with a trailing comment or not). The
// map form (`environment:` with `name:` below) is not read and counts as no environment, so such a job fails the test.
function environmentOf(job: Job): string | undefined {
  for (const line of job.lines) {
    const match = /^ {4}environment:\s*(['"]?)([A-Za-z0-9_.-]+)\1\s*(?:#.*)?$/.exec(line);
    if (match) return match[2];
  }
  return undefined;
}

// The test reads lines and does not parse YAML. It does not see an expression split over several lines, a job id or a
// job key in another indentation than two spaces per level, or a `permissions:` block whose `id-token` line is written
// in another form than `id-token: write` (quoted or not); an environment in map form counts as none, so such a job fails
// the test.

// The `${{ ... }}` expressions of a line.
function expressionsOf(line: string): string[] {
  return [...line.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((match) => match[1]);
}

// Any use of the `secrets` context in an expression (the context name is case-insensitive in GitHub Actions) other
// than `secrets.GITHUB_TOKEN`, the job's own token limited by its `permissions:`: `secrets.NAME`, `secrets['NAME']`,
// `secrets.*`, `toJSON(secrets)`, `join(secrets.*, ',')`, the bare context `secrets`. `secrets['GITHUB_TOKEN']` counts
// as a stored secret too (stricter than needed).
const storedSecret = /\bsecrets\b(?!\s*\.\s*GITHUB_TOKEN\b)/i;
// Every permission (id-token included) or the identity token itself, quoted or not, also inline in `{ ... }`.
const tokenPermission: RegExp[] = [
  /\bpermissions['"]?\s*:\s*['"]?write-all['"]?/i,
  /\bid-token['"]?\s*:\s*['"]?write['"]?/i,
];

function handsOutToken(line: string): boolean {
  return (
    expressionsOf(line).some((expression) => storedSecret.test(expression)) ||
    tokenPermission.some((form) => form.test(line))
  );
}

// A `secrets:` key of a job that calls a reusable workflow, with any value (`inherit` or a map).
const secretsKey = /^\s+secrets\s*:/;

function usesSecrets(job: Job): boolean {
  return job.lines.some((line) => secretsKey.test(line) || handsOutToken(line));
}

function unprotectedJobs(file: string, text: string): string[] {
  return jobsOf(text)
    .filter((job) => usesSecrets(job) && !environmentOf(job))
    .map((job) => `${file}:${job.id}`);
}

// Above `jobs:` a `secrets:` key only declares the inputs of a reusable workflow; every other form would reach every
// job of the workflow, environment or not.
function workflowLevelUse(text: string): string[] {
  return workflowLevelLines(text).filter(handsOutToken);
}

const releaseWorkflows = [
  { file: 'wallet-api-dev.yml', environment: 'development', branch: 'develop' },
  { file: 'wallet-api-stg.yml', environment: 'staging', branch: 'staging' },
  { file: 'wallet-api-prd.yml', environment: 'production', branch: 'main' },
];

const probeWorkflow = [
  'name: probe',
  'on: workflow_dispatch',
  'jobs:',
  '  inherit:',
  '    uses: ./.github/workflows/reusable.yml',
  '    secrets: inherit',
  '  secret-map:',
  '    uses: ./.github/workflows/reusable.yml',
  '    secrets:',
  '      token: ${{ secrets.GITHUB_TOKEN }}',
  '  write-all:',
  '    runs-on: ubuntu-latest',
  '    permissions: write-all',
  '    steps:',
  '      - run: echo hi',
  '  inline-id-token:',
  '    runs-on: ubuntu-latest',
  '    permissions: { contents: read, id-token: write }',
  '    steps:',
  '      - run: echo hi',
  '  bracket:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ secrets[\'DOCKER_PASSWORD\'] }}"',
  '  after-hash:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "a #b ${{ secrets.DOCKER_PASSWORD }}"',
  '  to-json:',
  '    runs-on: ubuntu-latest',
  '    env:',
  '      ALL: ${{ toJSON(secrets) }}',
  '    steps:',
  '      - run: echo hi',
  '  join-all:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ join(secrets.*, \',\') }}"',
  '  write-all-quoted:',
  '    runs-on: ubuntu-latest',
  "    permissions: 'write-all'",
  '    steps:',
  '      - run: echo hi',
  '  id-token-single-quoted:',
  '    runs-on: ubuntu-latest',
  '    permissions:',
  "      id-token: 'write'",
  '    steps:',
  '      - run: echo hi',
  '  id-token-double-quoted:',
  '    runs-on: ubuntu-latest',
  '    permissions:',
  '      id-token: "write"',
  '    steps:',
  '      - run: echo hi',
  '  upper-case:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ SECRETS.DOCKER_PASSWORD }}"',
  '  bare-context:',
  '    runs-on: ubuntu-latest',
  '    env:',
  '      ALL: ${{ secrets }}',
  '    steps:',
  '      - run: echo hi',
  '  commented-id: # a comment after the job id',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '  protected:',
  '    runs-on: ubuntu-latest',
  "    environment: 'production' # main only",
  '    permissions:',
  '      id-token: write',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '  own-token-lower-case:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ secrets.github_token }}"',
  '  own-token-only:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      # - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '      - run: echo "${{ secrets.GITHUB_TOKEN }}"',
  '',
].join('\n');

describe('release workflows', () => {
  it('finds the jobs of every workflow', () => {
    for (const file of workflowFiles()) {
      expect({ file, jobs: jobsOf(readWorkflow(file)).length > 0 }).toEqual({ file, jobs: true });
    }
  });

  it('detects the forms of secret and token use of the probe workflow', () => {
    expect(unprotectedJobs('probe.yml', probeWorkflow)).toEqual([
      'probe.yml:inherit',
      'probe.yml:secret-map',
      'probe.yml:write-all',
      'probe.yml:inline-id-token',
      'probe.yml:bracket',
      'probe.yml:after-hash',
      'probe.yml:to-json',
      'probe.yml:join-all',
      'probe.yml:write-all-quoted',
      'probe.yml:id-token-single-quoted',
      'probe.yml:id-token-double-quoted',
      'probe.yml:upper-case',
      'probe.yml:bare-context',
      'probe.yml:commented-id',
    ]);
    expect(
      workflowLevelUse(
        [
          'name: probe',
          'permissions: write-all',
          'env:',
          "  A: ${{ secrets['X'] }}",
          'jobs: # the jobs',
          '  a:',
          '    runs-on: ubuntu-latest',
          "permissions: 'write-all'",
          'env:',
          '  B: ${{ Secrets.Y }}',
          '  C: ${{ secrets.GITHUB_TOKEN }}',
        ].join('\n'),
      ),
    ).toEqual([
      'permissions: write-all',
      "  A: ${{ secrets['X'] }}",
      "permissions: 'write-all'",
      '  B: ${{ Secrets.Y }}',
    ]);
  });

  it('runs every job that reads a secret or requests an identity token in an environment', () => {
    const unprotected = workflowFiles().flatMap((file) => unprotectedJobs(file, readWorkflow(file)));
    expect(unprotected).toEqual([]);
  });

  it('reads no secret and requests no identity token at workflow level', () => {
    for (const file of workflowFiles()) {
      expect({ file, offending: workflowLevelUse(readWorkflow(file)) }).toEqual({ file, offending: [] });
    }
  });

  it.each(releaseWorkflows)('$file runs its secret jobs in the environment $environment', ({ file, environment }) => {
    const jobs = jobsOf(readWorkflow(file));
    const secretJobs = jobs.filter(usesSecrets);
    expect(secretJobs.map((job) => job.id).sort()).toEqual(['build-and-push', 'promote']);
    for (const job of jobs) {
      const actual = environmentOf(job);
      if (actual !== undefined) expect({ job: job.id, environment: actual }).toEqual({ job: job.id, environment });
    }
  });

  it.each(releaseWorkflows)('$file keeps its branch check for $branch as a second guard', ({ file, branch }) => {
    const text = readWorkflow(file);
    expect(text).toContain(`    branches: [${branch}]`);
    expect(text).toContain(`if [ "\${REF}" != "refs/heads/${branch}" ]; then`);
    const build = jobsOf(text).find((job) => job.id === 'build-and-push');
    expect(build?.lines.join('\n')).toContain('- name: Check publish branch');
  });
});
