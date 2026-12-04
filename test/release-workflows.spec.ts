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

// The workflows of this repository use two-space indentation: `jobs:` at column 0, job ids at column 2, job keys at
// column 4. Comments are dropped so that a commented-out key does not count.
function jobsOf(text: string): Job[] {
  const lines = text.split('\n').map((line) => line.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, ''));
  const start = lines.findIndex((line) => line === 'jobs:');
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

function environmentOf(job: Job): string | undefined {
  for (const line of job.lines) {
    const match = /^ {4}environment:\s*(\S.*?)\s*$/.exec(line);
    if (match) return match[1].replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

// `secrets.GITHUB_TOKEN` is the job's own token, limited by its `permissions:`; every other secret is a stored one.
const storedSecret = /\bsecrets\.(?!GITHUB_TOKEN\b)[A-Za-z_]/;

function usesSecrets(job: Job): boolean {
  return job.lines.some((line) => storedSecret.test(line) || /^\s+id-token:\s*write\s*$/.test(line));
}

const releaseWorkflows = [
  { file: 'wallet-api-dev.yml', environment: 'development', branch: 'develop' },
  { file: 'wallet-api-stg.yml', environment: 'staging', branch: 'staging' },
  { file: 'wallet-api-prd.yml', environment: 'production', branch: 'main' },
];

describe('release workflows', () => {
  it('finds the jobs of every workflow', () => {
    for (const file of workflowFiles()) {
      expect({ file, jobs: jobsOf(readWorkflow(file)).length > 0 }).toEqual({ file, jobs: true });
    }
  });

  it('runs every job that reads a secret or requests an identity token in an environment', () => {
    const unprotected = workflowFiles().flatMap((file) =>
      jobsOf(readWorkflow(file))
        .filter((job) => usesSecrets(job) && !environmentOf(job))
        .map((job) => `${file}:${job.id}`),
    );
    expect(unprotected).toEqual([]);
  });

  it('reads no secret and requests no identity token at workflow level', () => {
    for (const file of workflowFiles()) {
      const text = readWorkflow(file);
      const head = text.split('\n').slice(0, Math.max(0, text.split('\n').indexOf('jobs:')));
      const offending = head.filter((line) => storedSecret.test(line) || /id-token:\s*write/.test(line));
      expect({ file, offending }).toEqual({ file, offending: [] });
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
