import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';

// The release secrets (Docker Hub, dispatch) and any identity token are protected by GitHub environments, not by the branch check inside a workflow file that a branch can edit
// (docs/release-image.md, "GitHub settings of the release workflows").
//
// Each workflow is parsed as YAML (the `yaml` package, YAML 1.2 as GitHub reads it; anchors, aliases and merge keys
// resolved; a duplicate key refused). Every string of a job, keys included, is scanned, so a `#` line inside a
// `run: |` block, a quoted or spaced job id, flow-style jobs and values reused through aliases are all seen.

const workflowDir = join(__dirname, '..', '.github', 'workflows');

type Mapping = Record<string, unknown>;

interface Job {
  id: string;
  body: Mapping;
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function workflowFiles(): string[] {
  return readdirSync(workflowDir)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .sort();
}

function readWorkflow(file: string): string {
  return readFileSync(join(workflowDir, file), 'utf8');
}

function parseWorkflow(text: string): Mapping {
  const workflow: unknown = parse(text, { merge: true, uniqueKeys: true, maxAliasCount: -1 });
  if (!isMapping(workflow)) throw new Error('a workflow must be a mapping');
  return workflow;
}

function jobsOf(text: string): Job[] {
  const jobs = parseWorkflow(text).jobs;
  if (!isMapping(jobs)) throw new Error('a workflow must have a mapping of jobs');
  return Object.entries(jobs).map(([id, body]) => {
    if (!isMapping(body)) throw new Error(`job ${id} must be a mapping`);
    return { id, body };
  });
}

// Every string of a value with its path, mapping keys included (a key is listed as `<path>{key}`).
function stringsOf(value: unknown, path: string): [string, string][] {
  if (typeof value === 'string') return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((item, index) => stringsOf(item, `${path}[${index}]`));
  if (isMapping(value)) {
    return Object.entries(value).flatMap(([key, item]) => [
      [`${path}{key}`, key] as [string, string],
      ...stringsOf(item, `${path}.${key}`),
    ]);
  }
  return [];
}

// Any use of the `secrets` context (the context name is case-insensitive in GitHub Actions) other than
// `secrets.GITHUB_TOKEN`, the job's own token limited by its `permissions:`: `secrets.NAME`, `secrets['NAME']`,
// `secrets.*`, `toJSON(secrets)`, `join(secrets.*, ',')`, the bare context `secrets`. `secrets['GITHUB_TOKEN']` counts
// as a stored secret too (stricter than needed).
const storedSecret = /\bsecrets\b(?!\s*\.\s*GITHUB_TOKEN\b)/i;

// The `${{ ... }}` expressions of a string, as GitHub reads them: an expression ends at the first `}}` outside a
// single-quoted string literal (`''` is an escaped quote inside one), so `${{ format('}}', secrets.X) }}` is one
// expression. An expression without its end runs to the end of the string.
function expressionsOf(text: string): string[] {
  const expressions: string[] = [];
  let start = text.indexOf('${{');
  while (start >= 0) {
    let index = start + 3;
    let quoted = false;
    while (index < text.length && (quoted || !text.startsWith('}}', index))) {
      if (text[index] === "'") {
        if (quoted && text[index + 1] === "'") {
          index += 1;
        } else {
          quoted = !quoted;
        }
      }
      index += 1;
    }
    expressions.push(text.slice(start + 3, index));
    start = text.indexOf('${{', index + 2);
  }
  return expressions;
}

// GitHub evaluates `${{ }}` in every string, and an `if:` value as an expression also without `${{ }}`.
function readsStoredSecret(path: string, text: string): boolean {
  const expressions = expressionsOf(text);
  if (/\.if$/.test(path)) expressions.push(text);
  return expressions.some((expression) => storedSecret.test(expression));
}

// `permissions: write-all` (every permission, id-token included) or `id-token: write`, any letter case.
function grantsIdentityToken(permissions: unknown): boolean {
  if (typeof permissions === 'string') return /^\s*write-all\s*$/i.test(permissions);
  if (!isMapping(permissions)) return false;
  return Object.entries(permissions).some(
    ([key, value]) => /^\s*id-token\s*$/i.test(key) && typeof value === 'string' && /^\s*write\s*$/i.test(value),
  );
}

// What hands a stored secret or an identity token to the job: a `secrets:` key (a call of a reusable workflow, with
// `inherit` or a map), the `secrets` context in any string of the job, or its permissions.
function secretUse(job: Job): string[] {
  const uses = stringsOf(job.body, job.id)
    .filter(([path, text]) => readsStoredSecret(path, text))
    .map(([path]) => path);
  if ('secrets' in job.body) uses.push(`${job.id}.secrets`);
  if (grantsIdentityToken(job.body.permissions)) uses.push(`${job.id}.permissions`);
  return uses;
}

function usesSecrets(job: Job): boolean {
  return secretUse(job).length > 0;
}

const knownEnvironments = ['production', 'staging', 'development'];

// The environment of a job, in short form (`environment: name`) or map form (`name:` below). An expression or any
// other value is no known environment.
function environmentOf(job: Job): string | undefined {
  const environment = job.body.environment;
  const name = isMapping(environment) ? environment.name : environment;
  return typeof name === 'string' && knownEnvironments.includes(name) ? name : undefined;
}

// Every job that reads a secret runs in an environment; there is no exemption.
function unprotectedJobs(file: string, text: string): string[] {
  return jobsOf(text)
    .filter((job) => usesSecrets(job) && !environmentOf(job))
    .map((job) => `${file}:${job.id}`);
}

// Outside `jobs` (wherever it stands in the file) a secret or an identity token would reach every job of the workflow,
// environment or not. `on.workflow_call.secrets` only declares the inputs of a reusable workflow, its names are no use.
function workflowLevelUse(text: string): string[] {
  const workflow = parseWorkflow(text);
  const outside = Object.fromEntries(Object.entries(workflow).filter(([key]) => key !== 'jobs'));
  const uses = stringsOf(outside, 'workflow')
    .filter(([path, value]) => readsStoredSecret(path, value))
    .map(([path]) => path);
  if (grantsIdentityToken(workflow.permissions)) uses.push('workflow.permissions');
  return uses;
}

const pickTargetAndLabels = ({ target, labels }: Mapping) => ({ target, labels });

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
  // Quoted, so the `#` is part of the string (in a plain scalar ` #` would start a YAML comment, also for GitHub).
  '      - run: \'echo "a #b ${{ secrets.DOCKER_PASSWORD }}"\'',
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
  '  hash-in-run:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: |',
  '          # GitHub evaluates this expression although the shell sees a comment',
  '          # ${{ secrets.DOCKER_PASSWORD }}',
  '          echo hi',
  '  "quoted-id":',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '  spaced-id :',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '  step-if:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  "      - if: secrets.DOCKER_PASSWORD != ''",
  '        run: echo hi',
  '  anchored: &job',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '  aliased-job: *job',
  '  defines-anchors:',
  '    runs-on: ubuntu-latest',
  '    environment: production',
  '    permissions: &perm',
  '      id-token: write',
  '    env: &senv',
  '      PASSWORD: ${{ secrets.DOCKER_PASSWORD }}',
  '    steps:',
  '      - run: echo hi',
  '  alias-permissions:',
  '    runs-on: ubuntu-latest',
  '    permissions: *perm',
  '    steps:',
  '      - run: echo hi',
  '  alias-env:',
  '    runs-on: ubuntu-latest',
  '    env: *senv',
  '    steps:',
  '      - run: echo hi',
  '  merged-env:',
  '    runs-on: ubuntu-latest',
  '    env:',
  '      <<: *senv',
  '      OTHER: x',
  '    steps:',
  '      - run: echo hi',
  '  braces-in-format:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ format(\'}}\', secrets.DOCKER_PASSWORD) }}"',
  '  braces-in-comparison:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ \'}}\' != secrets.DOCKER_PASSWORD }}"',
  '  escaped-quote:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  "      - run: echo \"${{ format('it''s }}', secrets.DOCKER_PASSWORD) }}\"",
  '  expression-environment:',
  '    runs-on: ubuntu-latest',
  '    environment: ${{ inputs.target }}',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '  protected:',
  '    runs-on: ubuntu-latest',
  "    environment: 'production' # main only",
  '    permissions:',
  '      id-token: write',
  '    steps:',
  '      - run: echo "${{ secrets.DOCKER_PASSWORD }}"',
  '  protected-map:',
  '    runs-on: ubuntu-latest',
  '    environment:',
  '      name: staging',
  '      url: https://example.com',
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

// Flow-style jobs: the whole jobs mapping on one line.
const flowWorkflow = [
  'name: flow',
  'on: workflow_dispatch',
  "jobs: { flow: { runs-on: ubuntu-latest, steps: [ { run: 'echo ${{ secrets.DOCKER_PASSWORD }}' } ] } }",
  '',
].join('\n');

describe('release workflows', () => {
  it('finds the jobs of every workflow', () => {
    for (const file of workflowFiles()) {
      expect({ file, jobs: jobsOf(readWorkflow(file)).length > 0 }).toEqual({ file, jobs: true });
    }
  });

  it('detects the forms of secret and token use of the probe workflows', () => {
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
      'probe.yml:hash-in-run',
      'probe.yml:quoted-id',
      'probe.yml:spaced-id',
      'probe.yml:step-if',
      'probe.yml:anchored',
      'probe.yml:aliased-job',
      'probe.yml:alias-permissions',
      'probe.yml:alias-env',
      'probe.yml:merged-env',
      'probe.yml:braces-in-format',
      'probe.yml:braces-in-comparison',
      'probe.yml:escaped-quote',
      'probe.yml:expression-environment',
    ]);
    expect(unprotectedJobs('flow.yml', flowWorkflow)).toEqual(['flow.yml:flow']);
  });

  it('detects secret and token use at workflow level, before and after the jobs', () => {
    const before = [
      'name: probe',
      'on:',
      '  workflow_call:',
      '    secrets:',
      '      DOCKER_PASSWORD:',
      '        required: true',
      'permissions: write-all',
      'env:',
      "  A: ${{ secrets['X'] }}",
      '  OWN: ${{ secrets.GITHUB_TOKEN }}',
      'jobs: # the jobs',
      '  a:',
      '    runs-on: ubuntu-latest',
    ].join('\n');
    expect(workflowLevelUse(before)).toEqual(['workflow.env.A', 'workflow.permissions']);
    const after = [
      'name: probe',
      'on: workflow_dispatch',
      'jobs:',
      '  a:',
      '    runs-on: ubuntu-latest',
      'permissions:',
      "  id-token: 'write'",
      'env: &env',
      '  B: ${{ Secrets.Y }}',
      'run-name: ${{ toJSON(secrets) }}',
    ].join('\n');
    expect(workflowLevelUse(after)).toEqual(['workflow.env.B', 'workflow.run-name', 'workflow.permissions']);
  });

  it('reads an expression up to the first }} outside a single-quoted string', () => {
    expect(expressionsOf("a ${{ format('}}', secrets.X) }} b ${{ github.ref }}")).toEqual([
      " format('}}', secrets.X) ",
      ' github.ref ',
    ]);
    expect(expressionsOf("${{ 'it''s }}' == x }}")).toEqual([" 'it''s }}' == x "]);
    expect(expressionsOf('${{ secrets.X')).toEqual([' secrets.X']);
    expect(expressionsOf('no expression')).toEqual([]);
  });

  it('refuses a workflow it cannot read as a mapping of jobs', () => {
    expect(() => jobsOf('name: x\njobs: [a, b]\n')).toThrow('a workflow must have a mapping of jobs');
    expect(() => jobsOf('jobs:\n  a: run\n')).toThrow('job a must be a mapping');
    expect(() => jobsOf('jobs:\n  a: {}\n  a: {}\n')).toThrow();
    expect(() => parseWorkflow('- a\n')).toThrow('a workflow must be a mapping');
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
      if (job.body.environment !== undefined) {
        expect({ job: job.id, environment: environmentOf(job) }).toEqual({ job: job.id, environment });
      }
    }
  });

  it.each(releaseWorkflows)('$file keeps its branch check for $branch as a second guard', ({ file, branch }) => {
    const workflow = parseWorkflow(readWorkflow(file));
    expect((workflow.on as Mapping).push).toEqual({ branches: [branch] });
    const build = jobsOf(readWorkflow(file)).find((job) => job.id === 'build-and-push') as Job;
    const [first] = build.body.steps as Mapping[];
    expect(first.name).toBe('Check publish branch');
    expect(first.env).toEqual({ REF: '${{ github.ref }}' });
    expect(first.run).toContain(`if [ "\${REF}" != "refs/heads/${branch}" ]; then`);
  });

  // The release path develop -> staging -> main (CONTRIBUTING.md, "Branch flow and deployments").
  it('opens the release pull requests develop -> staging and staging -> main', () => {
    const workflow = parseWorkflow(readWorkflow('auto-release-pr.yaml'));
    expect((workflow.on as Mapping).push).toEqual({ branches: ['develop', 'staging'] });
    const [job] = jobsOf(readWorkflow('auto-release-pr.yaml'));
    const create = (job.body.steps as Mapping[]).find((step) => step.name === 'Create draft release PRs when needed');
    expect((create?.env as Mapping).PAIRS).toBe('develop:staging staging:main');
  });

  // A same-repo pull request develop -> main shares the head SHA of the release pull request develop -> staging and
  // fails its status "Release source branch"; the workflow closes it, whoever opened it.
  it('closes every same-repo pull request between release branches that is no release pair', () => {
    const [job] = jobsOf(readWorkflow('auto-release-pr.yaml'));
    const create = (job.body.steps as Mapping[]).find((step) => step.name === 'Create draft release PRs when needed');
    const run = create?.run as string;
    expect(run).toContain('for head in develop staging; do');
    expect(run).toContain('for base in staging main; do');
    expect(run).toContain('case " ${PAIRS} " in *" ${head}:${base} "*) continue ;; esac');
    expect(run).toContain('select(.head.repo.full_name == "\'"${GITHUB_REPOSITORY}"\'")');
    expect(run).toContain('gh pr close "${number}" --repo "${GITHUB_REPOSITORY}" --comment "${stray_note}"');
    // Closed regardless of the author, and before any release pull request is looked up or opened.
    const stray = run.slice(0, run.indexOf('for pair in $PAIRS; do'));
    expect(stray).toContain('stray_prs=');
    expect(stray).not.toContain('author');
  });

  it('gates pull requests into staging and main by their source branch and author', () => {
    for (const file of ['release-source-branch.yml', 'release-pr-author.yml']) {
      const on = parseWorkflow(readWorkflow(file)).on as Mapping;
      expect({ file, branches: (on.pull_request as Mapping).branches }).toEqual({
        file,
        branches: ['staging', 'main'],
      });
    }
    const status = readWorkflow('release-pr-status.yml');
    expect((parseWorkflow(status).on as Mapping).workflow_run).toEqual({
      workflows: ['Release PR author', 'Release source branch'],
      types: ['completed'],
    });
    expect(status).toContain('for pair in staging:develop main:staging; do');
    expect(status).toContain('"Release source branch"');
    expect(status).toContain('"Release PR from the bot"');
    expect(status).toContain('compare/main...${sha}');
    expect(status).toContain('compare/develop...${sha}');
    // The only checkout is the default branch (no ref, so never a ref of a pull request), without credentials.
    const [statusJob] = jobsOf(status);
    const checkouts = (statusJob.body.steps as Mapping[]).filter((step) =>
      String(step.uses ?? '').startsWith('actions/checkout@'),
    );
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0].with).toEqual({ 'fetch-depth': 0, 'persist-credentials': false });
    expect(status.match(/actions\/checkout@/g)).toHaveLength(1);
    for (const removed of ['staging-from-main.yml', 'main-from-develop.yml', 'main-pr-status.yml']) {
      expect(workflowFiles()).not.toContain(removed);
    }
  });

  // Two merge bases between a release head and its base make GitHub report a false conflict (DFXswiss/app#1854):
  // the status and the release automation both run scripts/release-ancestry.sh and fail when it fails.
  it('runs the release ancestry check in the status and before a release pull request', () => {
    const status = readWorkflow('release-pr-status.yml');
    expect(parseWorkflow(status).permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
      statuses: 'write',
    });
    expect(status).toContain(
      'bash scripts/release-ancestry.sh "${base}" "origin/${base}" "${sha}" </dev/null || ancestry=failure',
    );
    expect(status).toContain('source_state[${sha}]=failure');
    const [job] = jobsOf(readWorkflow('auto-release-pr.yaml'));
    const create = (job.body.steps as Mapping[]).find((step) => step.name === 'Create draft release PRs when needed');
    const run = create?.run as string;
    const check = run.indexOf(
      'if ! bash scripts/release-ancestry.sh "${base}" "origin/${base}" "origin/${head}"; then',
    );
    expect(check).toBeGreaterThan(-1);
    // before the open release pull request is skipped and before a new one is created
    expect(check).toBeLessThan(run.indexOf('is already open; skipping.'));
    expect(check).toBeLessThan(run.indexOf('gh pr create'));
    expect(run).toContain('failed="${failed} ${head}->${base}"');
    expect(run.slice(run.lastIndexOf('done'))).toContain('exit 1');
  });

  // The deploy gate compares the label org.opencontainers.image.revision of an approved image with the approved
  // commit: every image build sets it to the commit it builds, the workflows and the release by hand alike.
  it('labels every image with the commit it was built from', () => {
    const revision = 'org.opencontainers.image.revision=${{ github.sha }}';
    // `dev` and `stg` build the image of the EVM simulator first; Production builds the image of wallet-api alone.
    for (const [file, targets] of [
      ['wallet-api-dev.yml', ['evm-simulator', undefined]],
      ['wallet-api-stg.yml', ['evm-simulator', undefined]],
      ['wallet-api-prd.yml', [undefined]],
    ] as const) {
      const builds = jobsOf(readWorkflow(file)).flatMap((job) =>
        ((job.body.steps ?? []) as Mapping[]).filter((step) =>
          String(step.uses ?? '').startsWith('docker/build-push-action@'),
        ),
      );
      expect({ file, builds: builds.map((build) => build.with as Mapping).map(pickTargetAndLabels) }).toEqual({
        file,
        builds: targets.map((target) => ({ target, labels: revision })),
      });
    }
    const script = readFileSync(join(__dirname, '..', 'scripts', 'release-image.sh'), 'utf8');
    const build = script.slice(script.indexOf('\n  build)'), script.indexOf('\n  publish)'));
    expect(build).toContain('docker buildx build ');
    expect(build).toContain('--label "org.opencontainers.image.revision=$sha"');
  });
});
