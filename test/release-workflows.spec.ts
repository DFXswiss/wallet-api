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

// The workflows of this repository use two-space indentation: `jobs:` at column 0, job ids at column 2, job keys at
// column 4.
function jobsOf(text: string): Job[] {
  const lines = codeLines(text);
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (start < 0) return [];

  const jobs: Job[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (id) {
      jobs.push({ id: id[1], lines: [] });
    } else if (jobs.length > 0) {
      jobs[jobs.length - 1].lines.push(line);
    }
  }
  return jobs;
}

function workflowLevelLines(text: string): string[] {
  const lines = codeLines(text);
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  return start < 0 ? lines : lines.slice(0, start);
}

function environmentOf(job: Job): string | undefined {
  for (const line of job.lines) {
    const match = /^ {4}environment:\s*(\S.*?)\s*$/.exec(line);
    if (match) return match[1].replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

// Every way a line can hand a stored secret or an identity token to a job. `secrets.GITHUB_TOKEN` is the job's own
// token, limited by its `permissions:`; every other secret is a stored one.
const tokenForms: RegExp[] = [
  /\bsecrets\.(?!GITHUB_TOKEN\b)[A-Za-z_]/, // ${{ secrets.NAME }}
  /\bsecrets\s*\[/, // ${{ secrets['NAME'] }}
  /toJSON\(\s*secrets\s*\)/i, // ${{ toJSON(secrets) }}
  /permissions:\s*write-all\b/, // every permission, id-token included
  /\bid-token['"]?\s*:\s*write\b/, // id-token: write, also inline { id-token: write }
];
// A `secrets:` key of a job that calls a reusable workflow, with any value (`inherit` or a map).
const secretsKey = /^\s+secrets\s*:/;

function usesSecrets(job: Job): boolean {
  return job.lines.some((line) => secretsKey.test(line) || tokenForms.some((form) => form.test(line)));
}

function unprotectedJobs(file: string, text: string): string[] {
  return jobsOf(text)
    .filter((job) => usesSecrets(job) && !environmentOf(job))
    .map((job) => `${file}:${job.id}`);
}

// Above `jobs:` a `secrets:` key only declares the inputs of a reusable workflow; every other form would reach every
// job of the workflow, environment or not.
function workflowLevelUse(text: string): string[] {
  return workflowLevelLines(text).filter((line) => tokenForms.some((form) => form.test(line)));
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
  '  protected:',
  '    runs-on: ubuntu-latest',
  '    environment: production',
  '    permissions:',
  '      id-token: write',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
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

  it('detects every form of secret and token use in a probe workflow', () => {
    expect(unprotectedJobs('probe.yml', probeWorkflow)).toEqual([
      'probe.yml:inherit',
      'probe.yml:secret-map',
      'probe.yml:write-all',
      'probe.yml:inline-id-token',
      'probe.yml:bracket',
      'probe.yml:after-hash',
      'probe.yml:to-json',
    ]);
    expect(
      workflowLevelUse(
        ['name: probe', 'permissions: write-all', 'env:', "  A: ${{ secrets['X'] }}", 'jobs:', '  a:'].join('\n'),
      ),
    ).toEqual(['permissions: write-all', "  A: ${{ secrets['X'] }}"]);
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
