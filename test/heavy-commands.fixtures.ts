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

// The jest configurations of the heavy suites, by any mention of one (`jest.config.js` is the light one), a jest
// configuration that only a variable or a command names, and the tool that starts a heavy run, also after a `cd` into its folder. The
// checks of the rows beside it (check.js, app-e2e.js) start none.
const HEAVY_NAMES = [
  /jest\.[\w-]+\.config\b/,
  /\bjest\b[^\n;&|]*?\s(?:-\w*c\s*=?|--config(?:\s+|=))[^\s;&|]*[$`]/,
  /\bheavy-runs\/run(?:\.js)?(?![\w.-])/,
  /\bcd\s+\S*heavy-runs\b[\s\S]*?\bnode\s+(?:-\S+\s+)*(?:\S*\/)?run(?:\.js)?(?![\w.-])/,
];
// A script that starts a container or a service is heavy as well. A step that does so directly has rules of its own.
const CONTAINER = /\bdocker(?:-compose|\s+(?:build|buildx|compose|run|start))\b|\bpg_ctl\b/;

const TOOL = /^(?:.*\/)?(npm|pnpm|yarn|bun|node)(?:@.*)?$/;
const RUN_WORDS = ['run', 'run-script', 'rum', 'urn'];
// npm starts these scripts without `run`, `test` also by these names; the other tools start every script without it.
const NPM_DIRECT = ['test', 'start', 'stop', 'restart'];
const NPM_TEST = ['t', 'tst', 'install-test', 'it', 'install-ci-test', 'cit', 'clean-install-test', 'sit'];
// What takes the next word as its value in every tool that knows it. After any other option (`npm run -s "$SUITE"`) a
// variable can be the name of the script.
const TAKES_VALUE = /^(?:workspaces?|foreach|-[CF]|--(?:cwd|dir|filter|loglevel|prefix|workspace))$/;
// The words of one call that are read, so a long line stays cheap.
const MAX_CALL_WORDS = 40;

/**
 * What the shell can make of the end of a line with a backslash: it joins the two lines, inside a word as well. The
 * second text keeps the words of the two lines apart.
 */
function readingsOf(text: string): string[] {
  const continuation = /\\[ \t]*(?:\r?\n|$)/g;
  return [text.replace(continuation, ''), text.replace(continuation, ' ')];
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
      const isGivenValue = word.includes('$') && TAKES_VALUE.test(option);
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
  const start = directory ? `cd ${directory.replace(/\$\{\{.*?\}\}/g, '$')}\n` : '';
  const readings = readingsOf(start + command);
  const bare = readings.map((text) => text.replace(/[\\'"]/g, ''));
  return (
    [...readings, ...bare, ...bare.map(withShortPaths)].some((text) => HEAVY_NAMES.some((name) => name.test(text))) ||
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
