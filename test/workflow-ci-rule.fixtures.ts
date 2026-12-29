// The conditions by which the workflows of this repository keep the start rule of the A38 method
// (https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks; the facts of this
// repository are in CONTRIBUTING.md, "CI start rule") and a small evaluator of GitHub Actions expressions, so the tests
// can check what a condition does for an event, not only how it is written. Used by
// test/workflow-ci-start-rule.spec.ts and test/release-gate-main.spec.ts. The Hub of agent.dfx.swiss dispatches the
// light checks after Review 1 and judges A38 with its check run agent/approval; the in-repository gate and guard are
// retired.

export const REQUIRED_CHECK_NAMES = ['Format', 'Lint', 'Build', 'Test'];
// The light job that judges the lists of heavy test runs and response times. Its name is not in `required_checks` of
// .github/pr-guard.json: the Hub and the release gate require the whole run of the light workflow, which it is part of.
export const LISTS_JOB_NAME = 'Result lists';
export const LIGHT_JOB_NAMES = [...REQUIRED_CHECK_NAMES, LISTS_JOB_NAME];
export const LONG_LIVED_BRANCHES = ['develop', 'staging', 'main'];
// CONTRIBUTOR as well: an organization member with a private membership shows as CONTRIBUTOR.
export const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'];
export const REVIEW_MARKER = '<!-- A38-REVIEW:v1 -->';
export const REPORT_MARKER = '<!-- DFX-LOCAL-CI:v1 -->';
// The title prefixes of a comment shaped like a first-run review, for the sample comments that must start
// nothing: Review 1 is the record of the Hub of agent.dfx.swiss (CONTRIBUTING.md, CI start rule), never a comment.
export const FIRST_REVIEW_TITLES = ['First review with ', 'Erster Review mit '];
export const FIRST_RUN_LANES = ['conformity-a', 'logic-a'];
// The zero-defects field as A38 writes it in its compact JSON.
export const ZERO_DEFECTS = '"defects":0';
// The commit statuses the branch rules of staging and main require; release-pr-status.yml posts them.
export const RELEASE_STATUS_NAMES = [
  'Release source branch',
  'Release PR from the bot',
  // the release gate of main: the overall status and one per item
  'release gate',
  'release gate / light checks',
  'release gate / heavy test runs',
  'release gate / Full-stack E2E',
  'release gate / release review',
  'release gate / Cloudflare security review',
  'release gate / response times',
];

// The platform's GitHub App (its login as GitHub shows it; the App `dfx-agent` of DFXswiss/agent): its comments are no
// Review 1 (that is a record of the Hub), it is no collaborator, and its association (NONE, or CONTRIBUTOR once one of its commits is on the default branch) is no
// proof of anything. Only its current login: the earlier
// `dfx-agent-ci[bot]` no longer exists, and a login no App holds could be registered by anyone.
export const PLATFORM_APPS = ['dfx-agent[bot]'];
export const RETIRED_APP_LOGINS = ['dfx-agent-ci[bot]'];
// Bots with the associations GitHub gives them (CONTRIBUTOR once one of their commits is on the default branch; MEMBER
// as well): no comment of theirs starts anything, and none of them gives a Review 1 record.
export const BOT_ASSOCIATION_CASES: [string, string][] = [
  'github-actions[bot]',
  'renovate[bot]',
  'dependabot[bot]',
].flatMap((login) => ['CONTRIBUTOR', 'MEMBER'].map((association) => [login, association] as [string, string]));

/** A release pull request of auto-release-pr.yaml: develop -> staging or staging -> main, head here, opened by the bot. */
export const RELEASE_PR_IF =
  "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && " +
  "github.event.pull_request.user.login == 'github-actions[bot]' && " +
  "((github.event.pull_request.head.ref == 'develop' && github.event.pull_request.base.ref == 'staging') || " +
  "(github.event.pull_request.head.ref == 'staging' && github.event.pull_request.base.ref == 'main'))";

/**
 * Every job of a light workflow: a push to a long-lived branch or a dispatch. The release pull request branch is a
 * fail-closed guard that no trigger of wallet-api-ci.yml starts (a release pull request takes the push run of its head).
 */
export const LIGHT_JOB_IF =
  "(github.event_name == 'push' && (github.ref == 'refs/heads/develop' || github.ref == 'refs/heads/staging' || " +
  "github.ref == 'refs/heads/main')) || " +
  `(${RELEASE_PR_IF}) || ` +
  "github.event_name == 'workflow_dispatch'";

/**
 * The first step of every light job: a dispatch whose head is no longer the head of the branch fails here, before any
 * checkout (fail closed: a skipped required check would count as passed).
 */
// Its keys are exactly name, env and run: no if, continue-on-error, shell, timeout-minutes or working-directory, any of
// which could let it pass.
export const HEAD_CHECK_STEP = {
  name: 'Check the dispatched head',
  env: {
    EVENT: '${{ github.event_name }}',
    DISPATCHED_HEAD: '${{ inputs.head }}',
    SHA: '${{ github.sha }}',
    HEAD_REF: '${{ github.event.pull_request.head.ref }}',
    BASE_REF: '${{ github.event.pull_request.base.ref }}',
    HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
    REPO: '${{ github.repository }}',
  },
  run:
    'if [ "${EVENT}" = "workflow_dispatch" ] && [ "${DISPATCHED_HEAD}" != "${SHA}" ]; then\n' +
    '  echo "::error::The branch moved after the gate\'s check; the new head needs its own dispatch."\n' +
    '  exit 1\n' +
    'fi\n' +
    'if [ "${EVENT}" = "pull_request" ]; then\n' +
    '  pair="${HEAD_REF} -> ${BASE_REF}"\n' +
    '  if [ "${HEAD_REPO}" != "${REPO}" ] || { [ "${pair}" != "develop -> staging" ] && [ "${pair}" != "staging -> main" ]; }; then\n' +
    '    echo "::error::Only a release pull request (develop -> staging or staging -> main, head in ${REPO}) runs here."\n' +
    '    exit 1\n' +
    '  fi\n' +
    'fi\n',
};

// The rights of the light workflow's token: read the repository, post the commit statuses below.
export const LIGHT_PERMISSIONS = { contents: 'read', statuses: 'write' };

/** The commit status a light job of a dispatched run posts on the head; no required check name and no ` / ` after one. */
export const lightStatusContext = (jobName: string) => `Wallet API CI / ${jobName} (workflow_dispatch)`;

/**
 * The two status steps of a light job. GitHub counts no check run of a workflow_dispatch run on a pull request, so a
 * dispatched run reports itself: `pending` right after the head check, the job's result in the last step. The last step
 * is the one step of a light job that runs after a failure or a cancel (also after the failed head check, so a stale
 * dispatch shows as failed on the head it named); it names no code of the head.
 */
export function lightStatusSteps(jobName: string) {
  const step = (name: string, condition: string, result: string) => ({
    name,
    if: condition,
    env: {
      GH_TOKEN: '${{ github.token }}',
      CONTEXT: lightStatusContext(jobName),
      RESULT: result,
      DISPATCHED_HEAD: '${{ inputs.head }}',
      SHA: '${{ github.sha }}',
    },
    run: LIGHT_STATUS_RUN,
  });
  return {
    pending: step('Report the dispatched run as pending', "github.event_name == 'workflow_dispatch'", 'pending'),
    result: step(
      'Report the result of the dispatched run',
      "always() && github.event_name == 'workflow_dispatch'",
      '${{ job.status }}',
    ),
  };
}

export const LIGHT_STATUS_RUN = [
  'case "${RESULT}" in',
  '  pending) state=pending description=running ;;',
  '  success) state=success description=passed ;;',
  '  failure) state=failure description=failed ;;',
  '  cancelled) state=error description=cancelled ;;',
  '  *) state=error description="unknown result" ;;',
  'esac',
  'sha="${SHA}"',
  'if [[ "${DISPATCHED_HEAD}" =~ ^[0-9a-f]{40}$ ]]; then sha="${DISPATCHED_HEAD}"; fi',
  'for try in 1 2 3; do',
  '  if gh api -X POST "repos/${GITHUB_REPOSITORY}/statuses/${sha}" -f state="${state}" -f context="${CONTEXT}" \\',
  '    -f description="${description}" \\',
  '    -f target_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}" > /dev/null; then',
  '    exit 0',
  '  fi',
  '  if [ "${try}" -lt 3 ]; then sleep 2; fi',
  'done',
  'if [ "${state}" = "pending" ]; then',
  '  echo "::warning::The commit status ${CONTEXT} (${state}) was not posted."',
  '  exit 0',
  'fi',
  'echo "::error::The commit status ${CONTEXT} (${state}) was not posted; the head may keep a pending status."',
  'exit 1',
  '',
].join('\n');

/**
 * The step of the job Result lists that posts the verdict on the rows of the touched heavy runs. The Hub leaves exactly
 * this context out of the light checks (`HEAVY_ROWS` of DFXswiss/agent, ADR-3478). It takes a missing status as green, so
 * a verdict that is not posted fails the job.
 */
export const HEAVY_ROWS_CONTEXT = 'heavy test rows';
export const HEAVY_ROWS_STEP = {
  name: 'Report the rows of the heavy test runs',
  if: "github.event_name == 'workflow_dispatch'",
  env: {
    GH_TOKEN: '${{ github.token }}',
    CONTEXT: HEAVY_ROWS_CONTEXT,
    ROWS: '${{ steps.lists.outputs.heavy_rows }}',
    SHA: '${{ github.sha }}',
  },
  run: [
    'case "${ROWS}" in',
    '  none)',
    '    echo "Not the branch of a pull request: no verdict on touched rows."',
    '    exit 0',
    '    ;;',
    '  success) state=success description="every touched heavy run has a renewed row that passed or is ignored" ;;',
    '  failure) state=failure description="a touched heavy run needs a renewed row that passed; see the job Result lists" ;;',
    '  *)',
    '    echo "::error::The rows of the heavy test runs have no verdict."',
    '    exit 1',
    '    ;;',
    'esac',
    'for try in 1 2 3; do',
    '  if gh api -X POST "repos/${GITHUB_REPOSITORY}/statuses/${SHA}" -f state="${state}" -f context="${CONTEXT}" \\',
    '    -f description="${description}" \\',
    '    -f target_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}" > /dev/null; then',
    '    exit 0',
    '  fi',
    '  if [ "${try}" -lt 3 ]; then sleep 2; fi',
    'done',
    'echo "::error::The commit status ${CONTEXT} (${state}) was not posted; re-run this job."',
    'exit 1',
    '',
  ].join('\n'),
};

/**
 * The first step of every release-only signal job (release-pr-author.yml, release-source-branch.yml):
 * the job condition compares the branch names without letter case, so a same-repo head `Develop` into staging would run
 * the job; this step compares them exactly in bash and fails for anything but develop -> staging or staging -> main of
 * this repository, before anything else (no checkout). The failed run never starts the status job, which
 * follow only successful completions.
 */
export const RELEASE_CHECK_STEP = {
  name: 'Check the release pull request',
  env: {
    HEAD_REF: '${{ github.event.pull_request.head.ref }}',
    BASE_REF: '${{ github.event.pull_request.base.ref }}',
    HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
    REPO: '${{ github.repository }}',
  },
  run:
    'pair="${HEAD_REF} -> ${BASE_REF}"\n' +
    'if [ "${HEAD_REPO}" != "${REPO}" ] || { [ "${pair}" != "develop -> staging" ] && [ "${pair}" != "staging -> main" ]; }; then\n' +
    '  echo "::error::Only a release pull request (develop -> staging or staging -> main, head in ${REPO}) runs here."\n' +
    '  exit 1\n' +
    'fi\n',
};
// The release-only signal jobs that start with RELEASE_CHECK_STEP.
export const RELEASE_SIGNAL_JOBS: Record<string, string> = {
  'release-pr-author.yml': 'signal',
  'release-source-branch.yml': 'signal',
};

/**
 * The pinned shape of every light job besides its steps' conditions: the exact keys a job may have, its runs-on, its
 * env (a BASH_ENV or a PATH here would run code before the head check) and the actions it uses, in order. No needs, no
 * container, no services, no strategy, no defaults, no continue-on-error.
 */
export const LIGHT_JOB_KEYS = ['name', 'if', 'runs-on', 'timeout-minutes', 'env', 'steps'];
export const LIGHT_ACTIONS = [
  'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
  'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
];
export const LIGHT_JOB_PINS: Record<string, { 'runs-on': string; env: Record<string, string> | undefined }> = {
  format: { 'runs-on': 'ubuntu-latest', env: undefined },
  lint: { 'runs-on': 'ubuntu-latest', env: undefined },
  build: { 'runs-on': 'ubuntu-latest', env: undefined },
  test: {
    'runs-on': 'ubuntu-latest',
    env: { ENVIRONMENT: 'loc', WALLET_SESSION_SECRET: 'wallet-api-ci-test-secret-32-characters' },
  },
  lists: { 'runs-on': 'ubuntu-latest', env: undefined },
};

/**
 * Whether the raw value of a condition is read by GitHub as one expression: no `${{` at all, or exactly one `${{ }}`
 * around the whole value with no `${{` or `}}` inside. Any other raw value GitHub splits into a format(...) of its
 * parts, which is a non-empty string and so always true.
 */
export function rawConditionAllowed(condition: unknown): boolean {
  if (condition === undefined || typeof condition === 'boolean' || typeof condition === 'number') return true;
  const text = String(condition).trim();
  if (!text.includes('${{') && !text.includes('}}')) return true;
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  return wrapped !== null && !wrapped[1].includes('${{') && !wrapped[1].includes('}}');
}

/** release-pr-status.yml: a signal completion that did not run its job has nothing to do. */
export const STATUS_JOB_IF = "github.event_name != 'workflow_run' || github.event.workflow_run.conclusion == 'success'";
export const STATUS_GROUP =
  "${{ github.event_name == 'workflow_run' && github.event.workflow_run.conclusion != 'success' && " +
  "format('release-pr-status-idle-{0}', github.run_id) || 'release-pr-status' }}";

/** The marker of a release record (A38 stage 3), read by scripts/release-gate-main.sh. */
export const RELEASE_RECORD_MARKER = '<!-- A38-RELEASE-RECORD:v1 ';
/**
 * The run of release-gate-main.yml: a pull_request event of a pull request from this repository's staging into
 * main, the release pull request into main (exempt from the Review 1 hold, CI start rule point 5).
 */
export const RELEASE_GATE_PR_IF =
  "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && " +
  "github.event.pull_request.head.ref == 'staging' && github.event.pull_request.base.ref == 'main')";
/** The runs of every release pull request in order; a start with nothing to do in a group of its own. */
export const RELEASE_GATE_GROUP = `\${{ !${RELEASE_GATE_PR_IF} && format('release-gate-main-idle-{0}', github.run_id) || 'release-gate-main' }}`;

/** The concurrency groups of the light and heavy workflows and of their cancellers. */
export const LIGHT_GROUP =
  "light-wallet-api-ci-${{ github.event_name == 'pull_request' && " +
  "format('release-pr:{0}', github.event.pull_request.number) || github.ref_name }}";
// The key of a canceller run: the pushed branch; for a closed pull request its head branch only when the Hub could have
// dispatched for it (head in this repository, base develop, head no long-lived branch); every other closed pull request
// (a release pull request, a fork's, one with a long-lived head or another base) is keyed by its number,
// `release-pr:<number>` (a colon no branch name can hold), the light workflow's key for a pull_request event, which no
// trigger of it starts any more, so such a close cancels nothing.
export const CANCEL_KEY =
  "${{ github.event_name != 'pull_request' && github.ref_name || " +
  "(github.event.pull_request.head.repo.full_name == github.repository && github.base_ref == 'develop' && " +
  '!contains(fromJSON(\'["develop","staging","main"]\'), github.head_ref) && github.head_ref) || ' +
  "format('release-pr:{0}', github.event.pull_request.number) }}";
export const LIGHT_CANCEL_GROUP = `light-wallet-api-ci-${CANCEL_KEY}`;
export const HEAVY_GROUP = 'heavy-wallet-api-heavy-${{ github.ref_name }}';
export const HEAVY_CANCEL_GROUP = `heavy-wallet-api-heavy-${CANCEL_KEY}`;
/** The job-level group of every heavy job: at most one runner per branch. */
export const HEAVY_RUNNER_GROUP = 'heavy-runner-${{ github.head_ref || github.ref_name }}';

/** The event of a closed pull request. */
export function closedContext(pr: { number: number; head: string; headRepo?: string | null; base?: string }) {
  return {
    github: {
      event_name: 'pull_request',
      ref: `refs/pull/${pr.number}/merge`,
      ref_name: `${pr.number}/merge`,
      head_ref: pr.head,
      base_ref: pr.base ?? 'develop',
      sha: 'c'.repeat(40),
      repository: REPO,
      event: {
        action: 'closed',
        repository: { default_branch: 'develop' },
        pull_request: {
          number: pr.number,
          head: { ref: pr.head, repo: pr.headRepo === null ? null : { full_name: pr.headRepo ?? REPO } },
          base: { ref: pr.base ?? 'develop' },
        },
      },
    },
    inputs: {},
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// A small evaluator of GitHub Actions expressions: literals, context paths with `.name` and `[index]`, ! == != < <= > >=
// && || and parentheses, and the functions contains, startsWith, endsWith, format, fromJSON. It follows GitHub's rules
// where the conditions above depend on them: && and || return an operand, strings compare without case, a missing
// property is null. Anything else throws, so a condition it cannot read fails the test instead of passing it.

type Value = unknown;
type Token = { kind: 'num' | 'str' | 'id' | 'op' | 'eof'; text: string; value?: Value };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === "'") {
      let text = '';
      i += 1;
      for (;;) {
        if (i >= source.length) throw new Error(`unterminated string in ${source}`);
        if (source[i] === "'") {
          if (source[i + 1] === "'") {
            text += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        text += source[i];
        i += 1;
      }
      tokens.push({ kind: 'str', text, value: text });
    } else if (/[0-9]/.test(c)) {
      const match = /^[0-9]+(\.[0-9]+)?/.exec(source.slice(i)) as RegExpExecArray;
      tokens.push({ kind: 'num', text: match[0], value: Number(match[0]) });
      i += match[0].length;
    } else if (/[A-Za-z_]/.test(c)) {
      const match = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(source.slice(i)) as RegExpExecArray;
      tokens.push({ kind: 'id', text: match[0] });
      i += match[0].length;
    } else {
      const two = source.slice(i, i + 2);
      if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
        tokens.push({ kind: 'op', text: two });
        i += 2;
      } else if ('!<>().,[]*'.includes(c)) {
        tokens.push({ kind: 'op', text: c });
        i += 1;
      } else {
        throw new Error(`unexpected character ${c} in ${source}`);
      }
    }
  }
  tokens.push({ kind: 'eof', text: '' });
  return tokens;
}

function truthy(value: Value): boolean {
  return !(
    value === false ||
    value === 0 ||
    value === '' ||
    value === null ||
    value === undefined ||
    Number.isNaN(value)
  );
}

function toNumber(value: Value): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return value.trim() === '' ? 0 : Number(value);
  return NaN;
}

function looseEqual(a: Value, b: Value): boolean {
  const na = a === undefined ? null : a;
  const nb = b === undefined ? null : b;
  if (typeof na === 'string' && typeof nb === 'string') return na.toLowerCase() === nb.toLowerCase();
  if (typeof na === typeof nb && (na === null || typeof na !== 'object')) return na === nb;
  if ((na !== null && typeof na === 'object') || (nb !== null && typeof nb === 'object')) return na === nb;
  return toNumber(na) === toNumber(nb);
}

function stringOf(value: Value): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

const FUNCTIONS: Record<string, (...args: Value[]) => Value> = {
  contains: (haystack, needle) =>
    Array.isArray(haystack)
      ? haystack.some((item) => looseEqual(item, needle))
      : stringOf(haystack).toLowerCase().includes(stringOf(needle).toLowerCase()),
  startswith: (text, prefix) => stringOf(text).toLowerCase().startsWith(stringOf(prefix).toLowerCase()),
  endswith: (text, suffix) => stringOf(text).toLowerCase().endsWith(stringOf(suffix).toLowerCase()),
  // `{{` and `}}` are escaped braces, as in GitHub's format()
  format: (template, ...args) =>
    stringOf(template).replace(/\{\{|\}\}|\{(\d+)\}/g, (match: string, index: string | undefined) =>
      match === '{{' ? '{' : match === '}}' ? '}' : stringOf(args[Number(index)]),
    ),
  fromjson: (text) => JSON.parse(stringOf(text)),
};

class Parser {
  private index = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly context: Record<string, Value>,
  ) {}

  parse(): Value {
    const value = this.or();
    if (this.peek().kind !== 'eof') throw new Error(`unexpected ${this.peek().text}`);
    return value;
  }

  private peek(): Token {
    return this.tokens[this.index];
  }

  private take(text?: string): Token {
    const token = this.tokens[this.index];
    if (text !== undefined && token.text !== text) throw new Error(`expected ${text}, got ${token.text || 'end'}`);
    this.index += 1;
    return token;
  }

  private or(): Value {
    let left = this.and();
    while (this.peek().text === '||') {
      this.take();
      const right = this.and();
      left = truthy(left) ? left : right;
    }
    return left;
  }

  private and(): Value {
    let left = this.comparison();
    while (this.peek().text === '&&') {
      this.take();
      const right = this.comparison();
      left = truthy(left) ? right : left;
    }
    return left;
  }

  private comparison(): Value {
    const left = this.unary();
    const op = this.peek().text;
    if (!['==', '!=', '<', '<=', '>', '>='].includes(op) || this.peek().kind !== 'op') return left;
    this.take();
    const right = this.unary();
    if (op === '==') return looseEqual(left, right);
    if (op === '!=') return !looseEqual(left, right);
    // two strings compare as strings (without case), as in GitHub; other types as numbers
    if (typeof left === 'string' && typeof right === 'string') {
      const x = left.toLowerCase();
      const y = right.toLowerCase();
      return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
    }
    const a = toNumber(left);
    const b = toNumber(right);
    return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
  }

  private unary(): Value {
    if (this.peek().text === '!' && this.peek().kind === 'op') {
      this.take();
      return !truthy(this.unary());
    }
    return this.postfix(this.primary());
  }

  private primary(): Value {
    const token = this.take();
    if (token.kind === 'num' || token.kind === 'str') return token.value;
    if (token.kind === 'op' && token.text === '(') {
      const value = this.or();
      this.take(')');
      return value;
    }
    if (token.kind === 'id') {
      const name = token.text;
      if (name === 'true') return true;
      if (name === 'false') return false;
      if (name === 'null') return null;
      if (this.peek().text === '(') {
        const fn = FUNCTIONS[name.toLowerCase()];
        if (!fn) throw new Error(`unknown function ${name}`);
        this.take('(');
        const args: Value[] = [];
        if (this.peek().text !== ')') {
          args.push(this.or());
          while (this.peek().text === ',') {
            this.take();
            args.push(this.or());
          }
        }
        this.take(')');
        return fn(...args);
      }
      if (!(name in this.context)) throw new Error(`unknown context ${name}`);
      return this.context[name];
    }
    throw new Error(`unexpected ${token.text || 'end'}`);
  }

  private postfix(value: Value): Value {
    let current = value;
    // after `.*` (an object filter) every further property applies to each item
    let filtered = false;
    for (;;) {
      if (this.peek().text === '.') {
        this.take();
        const name = this.take();
        if (name.text === '*') {
          const items = Array.isArray(current)
            ? current
            : current !== null && typeof current === 'object'
              ? Object.values(current as Record<string, Value>)
              : [];
          current = filtered ? (current as Value[]).flatMap((item) => (Array.isArray(item) ? item : [])) : items;
          filtered = true;
          continue;
        }
        if (name.kind !== 'id') throw new Error(`expected a property name, got ${name.text}`);
        current = filtered
          ? (current as Value[]).map((item) => property(item, name.text))
          : property(current, name.text);
      } else if (this.peek().text === '[') {
        this.take();
        const key = this.or();
        this.take(']');
        current = filtered ? (current as Value[]).map((item) => property(item, key)) : property(current, key);
      } else {
        return current;
      }
    }
  }
}

function property(object: Value, key: Value): Value {
  if (object === null || object === undefined || typeof object !== 'object') return null;
  const value = (object as Record<string, Value>)[String(key)];
  return value === undefined ? null : value;
}

/** The value of an expression, with or without its `${{ }}` wrapper (as GitHub reads an `if:`). */
export function evaluate(expression: unknown, context: Record<string, Value>): Value {
  if (typeof expression === 'boolean') return expression;
  let text = String(expression).trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  if (wrapped && !wrapped[1].includes('${{')) text = wrapped[1];
  return new Parser(tokenize(text), context).parse();
}

// A status function, in any letter case (GitHub reads function names without case).
const STATUS_CALL = /\b(?:success|failure|always|cancelled)\s*\(/i;
const STATUS_NAMES = ['success', 'failure', 'always', 'cancelled'];

/**
 * Whether the `if:` of a later step of a light job is allowed, independent of the event and certain, without
 * evaluating anything (the `${{ }}` wrapper removed, function names in any letter case):
 * - without a status function: allowed (GitHub reads it as `success() && (<if>)`, false after the failed check);
 * - with one: only exactly `success()` or a top-level conjunction that starts with `success() &&` (also
 *   `success() && (...)`; no `||` outside parentheses, so `success()` binds the whole condition).
 * Everything else is refused (`always()`, `failure()`, `cancelled()`, `!success()`, `always() == 1`, `success() || ...`,
 * a condition that cannot be read, ...). An exactly pinned cleanup step is the only exception (test/workflow-ci-start-rule.spec.ts).
 */
export function laterStepConditionAllowed(condition: unknown): boolean {
  if (condition === undefined || typeof condition === 'boolean' || typeof condition === 'number') return true;
  let text = String(condition).trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  if (wrapped && !wrapped[1].includes('${{')) text = wrapped[1].trim();
  // GitHub's template reader splits any further `${{` of the raw value into a format(...) of its parts, also inside
  // quotes, and drops the implicit success() &&: `success() && '${{ always() }}'` runs after a failure. So a condition
  // that still holds `${{` or `}}` anywhere is refused.
  if (text.includes('${{') || text.includes('}}')) return false;
  let tokens: Token[];
  try {
    tokens = tokenize(text).filter((token) => token.kind !== 'eof');
  } catch {
    // unreadable: refused when it may hold a status function
    return !STATUS_CALL.test(text);
  }
  const status = tokens.some(
    (token, index) =>
      token.kind === 'id' &&
      STATUS_NAMES.includes(token.text.toLowerCase()) &&
      tokens[index + 1]?.kind === 'op' &&
      tokens[index + 1].text === '(',
  );
  if (!status) return true;
  const call = (index: number, name: string) =>
    tokens[index]?.kind === 'id' &&
    tokens[index].text.toLowerCase() === name &&
    tokens[index + 1]?.kind === 'op' &&
    tokens[index + 1].text === '(' &&
    tokens[index + 2]?.kind === 'op' &&
    tokens[index + 2].text === ')';
  // not cancelled(): a step on cancelled() runs after the failed check when the run is cancelled
  if (tokens.length === 3 && call(0, 'success')) return true;
  if (!call(0, 'success') || tokens[3]?.kind !== 'op' || tokens[3].text !== '&&' || tokens.length < 5) return false;
  // the rest: balanced parentheses and no `||` at the top level
  let depth = 0;
  for (const token of tokens.slice(4)) {
    if (token.kind !== 'op') continue;
    if (token.text === '(') depth += 1;
    else if (token.text === ')') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (token.text === '||' && depth === 0) return false;
  }
  return depth === 0;
}

/** A string with every `${{ }}` replaced by its value, as GitHub reads a concurrency group. */
export function interpolate(template: string, context: Record<string, Value>): string {
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) => stringOf(evaluate(expression, context)));
}

// Event contexts for the tests.
export const REPO = 'DFXswiss/wallet-api';

export function pushContext(branch: string, sha = 'b'.repeat(40)): Record<string, Value> {
  return {
    github: {
      event_name: 'push',
      ref: `refs/heads/${branch}`,
      ref_name: branch,
      sha,
      repository: REPO,
      event: { repository: { default_branch: 'develop' } },
    },
    inputs: {},
  };
}

export function dispatchContext(branch: string, inputs: Record<string, Value>, sha = 'a'.repeat(40)) {
  return {
    github: {
      event_name: 'workflow_dispatch',
      ref: `refs/heads/${branch}`,
      ref_name: branch,
      sha,
      repository: REPO,
      event: { inputs, repository: { default_branch: 'develop' } },
    },
    inputs,
  };
}

export interface PullRequestShape {
  number?: number;
  head?: string;
  base?: string;
  headRepo?: string | null;
  author?: string;
  draft?: boolean;
}

export function pullRequestContext(pr: PullRequestShape): Record<string, Value> {
  const number = pr.number ?? 7;
  return {
    github: {
      event_name: 'pull_request',
      ref: `refs/pull/${number}/merge`,
      ref_name: `${number}/merge`,
      head_ref: pr.head ?? 'develop',
      base_ref: pr.base ?? 'staging',
      sha: 'c'.repeat(40),
      repository: REPO,
      event: {
        action: 'opened',
        repository: { default_branch: 'develop' },
        pull_request: {
          number,
          draft: pr.draft ?? true,
          user: { login: pr.author ?? 'github-actions[bot]' },
          head: { ref: pr.head ?? 'develop', repo: pr.headRepo === null ? null : { full_name: pr.headRepo ?? REPO } },
          base: { ref: pr.base ?? 'staging' },
          labels: [],
        },
      },
    },
    inputs: {},
  };
}

export interface CommentShape {
  body: string;
  association?: string;
  onPullRequest?: boolean;
  userType?: string;
  login?: string;
}

export function commentContext(comment: CommentShape): Record<string, Value> {
  return {
    github: {
      event_name: 'issue_comment',
      ref: 'refs/heads/develop',
      ref_name: 'develop',
      sha: 'd'.repeat(40),
      repository: REPO,
      run_id: 99,
      event: {
        action: 'created',
        repository: { default_branch: 'develop' },
        issue: { number: 12, ...(comment.onPullRequest === false ? {} : { pull_request: { url: 'x' } }) },
        comment: {
          id: 5,
          body: comment.body,
          author_association: comment.association ?? 'COLLABORATOR',
          user: { type: comment.userType ?? 'User', login: comment.login ?? 'reviewer' },
        },
      },
    },
    inputs: {},
  };
}

export function workflowRunContext(run: {
  event: string;
  conclusion: string;
  branch?: string;
  pr?: number;
  headRepo?: string;
}) {
  return {
    github: {
      event_name: 'workflow_run',
      ref: 'refs/heads/develop',
      ref_name: 'develop',
      sha: 'e'.repeat(40),
      repository: REPO,
      run_id: 98,
      event: {
        repository: { default_branch: 'develop' },
        workflow_run: {
          event: run.event,
          conclusion: run.conclusion,
          head_branch: run.branch ?? 'feature',
          head_repository: { full_name: run.headRepo ?? REPO },
          pull_requests: run.pr === undefined ? [] : [{ number: run.pr }],
        },
      },
    },
    inputs: {},
  };
}

export function scheduleContext(): Record<string, Value> {
  return {
    github: {
      event_name: 'schedule',
      ref: 'refs/heads/develop',
      ref_name: 'develop',
      sha: 'f'.repeat(40),
      repository: REPO,
      run_id: 97,
      event: { repository: { default_branch: 'develop' } },
    },
    inputs: {},
  };
}

/**
 * A comment body shaped like a first-run review in the form of examples/a38-review-comments.md of
 * DFXswiss/agent): a sample comment that must start nothing, because Review 1 is a record of the Hub.
 */
export function reviewOneBody(
  head: string,
  defects = 0,
  title = 'First review with Review session 0193',
  lanes: string[] | null = FIRST_RUN_LANES,
): string {
  const record: Record<string, unknown> = { schema: 'a38-review/v2', head, passes: 1, defects, set_aside: 'none' };
  if (lanes !== null) record.lanes = lanes.map((id) => ({ id, result: 'pass', status: 'complete' }));
  const json = JSON.stringify(record);
  return [
    'EN:',
    title,
    'Ready after 1 review passes.',
    '',
    '<details>',
    '<summary>Details</summary>',
    '',
    REVIEW_MARKER,
    '```json',
    json,
    '```',
    '<!-- /A38-REVIEW:v1 -->',
    '',
    '</details>',
  ].join('\n');
}
