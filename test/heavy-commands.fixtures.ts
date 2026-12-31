// Which commands of a workflow start a heavy suite, for test/workflow-ci-start-rule.spec.ts. A script of package.json is
// judged by what it runs, not by its name, however its call is written: with `run` or an alias of it, with quotes,
// options or a path, by another package manager or by `node --run`. It reads the text and runs nothing: that it cannot
// find every constructed spelling is a known limit (CONTRIBUTING.md, "Heavy test runs").
import { posix } from 'path';

/** The scripts of a package.json, and the names of those that start a heavy suite or what one needs. */
export interface Suites {
  scripts: Record<string, string>;
  heavy: Set<string>;
}

const wordsOf = (text: string): string[] => text.trim().split(/\s+/);

// The options of npm that take the next word as their value, from the definitions its documentation is made of
// (@npmcli/config in npm 11.21.3, the one of Node 24.24.0), with their short forms.
const NPM_VALUE_OPTIONS = wordsOf(`
  -C -L -c -m -w --_auth --access --allow-directory --allow-file --allow-git --allow-remote --allow-scripts --also
  --audit-level --auth-type --before --ca --cache --cache-max --cache-min --cafile --call --cert --cidr --cpu --depth
  --diff --diff-dst-prefix --diff-src-prefix --diff-unified --editor --enjoy-by --expect-result-count --expires
  --fetch-retries --fetch-retry-factor --fetch-retry-maxtimeout --fetch-retry-mintimeout --fetch-timeout --git
  --globalconfig --heading --https-proxy --include --init-author-email --init-author-name --init-author-url
  --init-license --init-module --init-type --init-version --init.author.email --init.author.name --init.author.url
  --init.license --init.module --init.version --install-strategy --key --libc --local-address --location
  --lockfile-version --loglevel --logs-dir --logs-max --maxsockets --message --min-release-age
  --min-release-age-exclude --name --node-gyp --node-options --noproxy --omit --only --orgs --orgs-permission --os --otp
  --pack-destination --package --packages --packages-and-scopes-permission --password --prefix --preid
  --provenance-file --proxy --reg --registry --replace-registry-host --save-prefix --sbom-format --sbom-type --scope
  --scopes --script-shell --searchexclude --searchlimit --searchopts --searchstaleness --shell --tag
  --tag-version-prefix --token-description --umask --user-agent --userconfig --viewer --which --workspace
`);
// The options of Node 24.24.0 that take the next word as their value, from its documentation and the types it gives its
// options. `--run`, `--eval` and `--print` are none here: no script file follows them.
const NODE_VALUE_OPTIONS = wordsOf(`
  -C -r --allow-fs-read --allow-fs-write --build-snapshot-config --conditions --config-file --cpu-prof-dir
  --cpu-prof-interval --cpu-prof-name --debug-port --diagnostic-dir --disable-proto --disable-warning --dns-result-order
  --env-file --env-file-if-exists --experimental-config-file --experimental-loader --experimental-package-map
  --experimental-sea-config --experimental-test-isolation --experimental-test-tag-filter --heap-prof-dir
  --heap-prof-interval --heap-prof-name --heapsnapshot-near-heap-limit --heapsnapshot-signal --icu-data-dir --import
  --input-type --inspect-port --inspect-publish-uid --loader --localstorage-file --max-http-header-size
  --max-old-space-size-percentage --network-family-autoselection-attempt-timeout --openssl-config --redirect-warnings
  --report-dir --report-directory --report-filename --report-signal --require --secure-heap --secure-heap-min
  --security-revert --security-reverts --snapshot-blob --stack-trace-limit --test-concurrency --test-coverage-branches
  --test-coverage-exclude --test-coverage-functions --test-coverage-include --test-coverage-lines --test-global-setup
  --test-isolation --test-name-pattern --test-random-seed --test-reporter --test-reporter-destination
  --test-rerun-failures --test-shard --test-skip-pattern --test-timeout --title --tls-cipher-list --tls-keylog
  --trace-event-categories --trace-event-file-pattern --trace-require-module --unhandled-rejections --use-largepages
  --v8-pool-size --watch-kill-signal --watch-path
`);
// The options between `node` and its script.
const NODE_OPTIONS = String.raw`(?:(?:${NODE_VALUE_OPTIONS.join('|')})\s+[^\s-]\S*\s+|-\S+\s+)*`;

// The jest configurations of the heavy suites, by any mention of one (`jest.config.js` is the light one), a jest
// configuration that only a variable or a command names, and the tool that starts a heavy run, also after a change into
// its folder. The checks of the rows beside it (check.js, app-e2e.js) start none.
const HEAVY_NAMES = [
  /jest\.[\w-]+\.config\b/,
  /\bjest\b[^\n;&|]*?\s(?:-\w*c\s*=?|--config(?:\s+|=))[^\s;&|]*[$`]/,
  /\bheavy-runs\/run(?:\.js)?(?![\w.-])/,
  new RegExp(
    String.raw`\b(?:cd|pushd)\s+\S*heavy-runs\b[\s\S]*?\bnode\s+${NODE_OPTIONS}(?:\S*\/)?run(?:\.js)?(?![\w.-])`,
  ),
];
// A command that only checks the syntax of a file: node reads the file and does not run it, unlike one that an option
// before it loads (`node --check -r ./run.js`).
const SYNTAX_CHECK = new RegExp(
  String.raw`((?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*(?:[^\s;&|()]*\/)?node\s+${NODE_OPTIONS}(?:-c|--check)\s+${NODE_OPTIONS})` +
    String.raw`(?<!\s(?:${NODE_VALUE_OPTIONS.join('|')})\s+)[^\s;&|()<>\x60-][^\s;&|()<>\x60]*`,
  'g',
);
// A script that starts a container or a service is heavy as well. A step that does so directly has rules of its own.
const CONTAINER = /\bdocker(?:-compose|\s+(?:build|buildx|compose|run|start))\b|\bpg_ctl\b/;

const TOOL = /^(?:.*\/)?(npm|pnpm|yarn|bun|node)(?:@.*)?$/;
const RUN_WORDS = ['run', 'run-script', 'rum', 'urn'];
// npm starts these scripts without `run`, `test` also by these names; the other tools start every script without it.
const NPM_DIRECT = ['test', 'start', 'stop', 'restart'];
const NPM_TEST = ['t', 'tst', 'install-test', 'it', 'install-ci-test', 'cit', 'clean-install-test', 'sit'];
// What takes the next word as its value in the other package managers. After any other option (`npm run -s "$SUITE"`) a
// variable can be the name of the script.
const TAKES_VALUE = /^(?:workspaces?|foreach|-[CF]|--(?:cwd|dir|filter|loglevel|prefix|workspace))$/;
// The words of one call that are read, so a long line stays cheap.
const MAX_CALL_WORDS = 40;

/**
 * The texts a command can mean. An expression `${{ … }}` is one word with a variable, as well as the text inside it. At
 * the end of a line with a backslash the shell joins the two lines, inside a word as well, or their words stay apart.
 */
function readingsOf(command: string): string[] {
  const continuation = /\\[ \t]*(?:\r?\n|$)/g;
  const texts = [command, command.replace(/\$\{\{[\s\S]*?\}\}/g, () => '$')];
  return [...new Set(texts.flatMap((text) => ['', ' '].map((joint) => text.replace(continuation, joint))))];
}

/**
 * The names one call can mean as its script, from the words after the tool. The word after an option can be the value of
 * that option or the name (`pnpm --filter api check`, `npm run -s test`), so it counts, and so does the next one. A
 * variable as the value of an option that takes one is no name while a later word is one (`pnpm --filter "$X" build`).
 */
function scriptNames(tool: string, words: string[]): string[] {
  const names: { name: string; isGivenValue: boolean }[] = [];
  let isRun = false;
  let option = '';
  for (const word of words) {
    if (tool === 'node' && word.startsWith('--run=')) return [word.slice('--run='.length)];
    if (tool === 'node' ? word === '--run' : !isRun && RUN_WORDS.includes(word)) {
      isRun = true;
      option = '';
    } else if (word.startsWith('-')) {
      option = word === '--' ? '' : word;
    } else if (!isRun && /^(?:workspaces?|foreach)$/.test(word)) {
      option = word;
    } else {
      const takesValue = tool === 'npm' ? NPM_VALUE_OPTIONS.includes(option) : TAKES_VALUE.test(option);
      const isGivenValue = word.includes('$') && takesValue;
      const isNpmName = NPM_DIRECT.includes(word) || (!isGivenValue && word.startsWith('$'));
      if (tool === 'npm' && !isRun && NPM_TEST.includes(word)) names.push({ name: 'test', isGivenValue });
      else if (isRun || (tool === 'npm' ? isNpmName : tool !== 'node')) names.push({ name: word, isGivenValue });
      if (!option) break;
      option = '';
    }
  }
  return names.filter(({ isGivenValue }, at) => !isGivenValue || at === names.length - 1).map(({ name }) => name);
}

/**
 * Whether a name starts a heavy script. One of package.json is judged by what it runs. Any other counts when it only
 * continues a heavy name (`test:sync:$PART`), and one with a variable when what stands before the variable can still
 * become a heavy name (`$SUITE`, `test:${{ matrix.suite }}`).
 */
function isHeavyName(name: string, { scripts, heavy }: Suites): boolean {
  if (Object.keys(scripts).includes(name)) return heavy.has(name);
  const [literal] = name.split('$', 1);
  return [...heavy].some(
    (script) =>
      (literal !== name && script.startsWith(literal)) ||
      (literal.startsWith(script) && !/[A-Za-z0-9]/.test(literal.charAt(script.length))),
  );
}

/**
 * Whether a text without quotes calls a heavy script; a list of arguments reads like a command. What a command in
 * backticks gives stands as a `$` where it opens, like the one of `$(…)`.
 */
function callsHeavyScript(text: string, suites: Suites): boolean {
  const marked = text.replace(/`([^`]*)`/g, (_, inner: string) => `$;${inner};`);
  return marked.split(/[;&|()<>`\n]/).some((command) => {
    const words = command.split(/[\s,[\]]+/).filter(Boolean);
    return words.some((word, index) => {
      const tool = TOOL.exec(word)?.[1];
      if (!tool) return false;
      const names = scriptNames(tool, words.slice(index + 1, index + 1 + MAX_CALL_WORDS));
      return names.some((name) => isHeavyName(name, suites));
    });
  });
}

/** A text with its paths in their short form: `a/./b`, `a//b` and `a/c/../b` are `a/b`. */
function withShortPaths(text: string): string {
  return text.replace(/[^\s;&|()<>`=,]+/g, (word) => (word.includes('/') ? posix.normalize(word) : word));
}

/**
 * Whether a command starts a heavy suite, as it is written or as the shell reads it, without quotes and backslashes.
 * `directory` is the one it starts in, when it is not the root of the repository.
 */
export function runsHeavySuite(command: string, suites: Suites, directory = ''): boolean {
  const readings = readingsOf(directory ? `cd ${directory}\n${command}` : command);
  const bare = readings.map((text) => text.replace(/[\\'"]/g, ''));
  const started = [...readings, ...bare, ...bare.map(withShortPaths)].map((text) => text.replace(SYNTAX_CHECK, '$1_'));
  return (
    started.some((text) => HEAVY_NAMES.some((name) => name.test(text))) ||
    bare.some((text) => callsHeavyScript(text, suites))
  );
}

/**
 * The scripts of a package.json with the heavy ones among them, also those that start one through another script or
 * through their `pre` or `post` script. It repeats until none is added, so scripts that call each other end.
 */
export function suitesOf(scripts: Record<string, string>): Suites {
  const suites: Suites = { scripts, heavy: new Set() };
  for (let found = -1; found !== suites.heavy.size;) {
    found = suites.heavy.size;
    for (const [name, command] of Object.entries(scripts)) {
      const hooks = [`pre${name}`, `post${name}`];
      if (CONTAINER.test(command) || hooks.some((hook) => suites.heavy.has(hook)) || runsHeavySuite(command, suites)) {
        suites.heavy.add(name);
      }
    }
  }
  return suites;
}
