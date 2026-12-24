'use strict';

/*
 * Judges docs/test-results.csv. It reads files and starts no test.
 *
 *   node scripts/heavy-runs/check.js touched [<base>]           a feature pull request, against origin/develop
 *   node scripts/heavy-runs/check.js release [<directory>]      a release staging -> main: every row
 *   node scripts/heavy-runs/check.js due                        the names of the runs a release would find red
 *
 * It ends with 0 (green), 1 (red) or 2 (not judged).
 *
 * The rule it checks: DFXswiss/agent, images/harness/RULES.md, "A pull request runs only the tests it affects".
 * `touched` reads the test files and the code of each topic from test/heavy-runs.json; a file of no topic is only named.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, assign, heavyFiles, readDefinition, rowProblems, topicsOf } = require('./run');

// The one place of the limit.
const MAX_AGE_HOURS = 72;
const FILE = 'docs/test-results.csv';
const SHARED =
  /^(src|test|docker|patches)\/|^(jest\..*|tsconfig.*|package(-lock)?\.json|docker-compose\.yml|Dockerfile)$/;

const rowsOf = (text) => new Map(text.split('\n').map((line) => [line.split(',')[0], line]));

// Why the row is no green result, or undefined.
function redOf(row) {
  const [, lastRun, , , result] = (row ?? '').split(',');
  if (!row || lastRun === '0') return 'never run';
  return result === 'pass' ? undefined : 'red';
}

// The runs a release finds red, with the reason. `text` has passed rowProblems.
function judgeAge(text, names, now) {
  const rows = rowsOf(text);
  return names.flatMap((name) => {
    const row = rows.get(name);
    const age = now - Date.parse(row.split(',')[1]);
    const reason =
      redOf(row) ??
      (age < 0 ? 'in the future' : age > MAX_AGE_HOURS * 3_600_000 ? `older than ${MAX_AGE_HOURS} h` : undefined);
    return reason ? [{ name, reason }] : [];
  });
}

// The files of each run among `changed`, by its name, and the shared files that touch no run.
function touchedBy({ heavy, runs }, changed) {
  const pattern = new RegExp(heavy);
  const touched = new Map();
  const shared = [];
  for (const file of changed) {
    const isTest = file.startsWith('test/') && pattern.test(file);
    const names = isTest
      ? [...assign(runs, [file]).assigned].filter(([, files]) => files.length).map(([name]) => name)
      : topicsOf(runs, file);
    for (const name of names) touched.set(name, [...(touched.get(name) ?? []), file]);
    if (!names.length && !isTest && SHARED.test(file) && !/\.spec\.ts$|\.test\.js$/.test(file)) shared.push(file);
  }
  return { touched, shared };
}

function judgeTouched(definition, base, root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
  const list = (text) => text.split('\n').filter(Boolean);
  // The row at a commit; a commit before the list exists has none.
  const rowAt = (commit, name) =>
    git('ls-tree', '--name-only', commit, '--', FILE) ? rowsOf(git('show', `${commit}:${FILE}`)).get(name) : undefined;

  const from = git('merge-base', base, 'HEAD');
  const changed = list(git('diff', '--name-only', '--no-renames', from, 'HEAD'));
  const { touched, shared } = touchedBy(definition, changed);
  const due = [...touched].flatMap(([name, files]) => {
    const row = rowAt('HEAD', name);
    // A merge of the base brings changes of others; the last own change is what the result must follow.
    const last = git('log', '-1', '--no-merges', '--format=%H', `${from}..HEAD`, '--', ...files);
    const before = [from, ...(last ? [`${last}^`] : [])].map((commit) => rowAt(commit, name));
    const reason = redOf(row) ?? (before.includes(row) ? 'not renewed after the last change' : undefined);
    return reason ? [{ name, reason }] : [];
  });
  return { touched, shared, due };
}

function readRows(definition, root) {
  const text = fs.readFileSync(path.join(root, FILE), 'utf8');
  const names = definition.runs.map((run) => run.name);
  const problems = [
    ...assign(definition.runs, heavyFiles(definition.heavy, root)).problems,
    ...rowProblems(text, names),
  ];
  if (problems.length) throw new Error(problems.join('\n'));
  return { text, names };
}

const reasonsOf = (due) => due.map(({ name, reason }) => `- ${name}: ${reason}`);

function main([mode, target, ...rest], { log = console.log, now = Date.now(), root = ROOT } = {}) {
  if (!['touched', 'release', 'due'].includes(mode) || rest.length || (mode === 'due' && target))
    throw new Error('usage: check.js touched [<base>] | release [<directory>] | due');
  const at = mode === 'release' && target ? path.resolve(target) : root;
  const definition = readDefinition(at);
  const { text, names } = readRows(definition, at);

  if (mode === 'touched') {
    const { touched, shared, due } = judgeTouched(definition, target ?? 'origin/develop', at);
    log(`${touched.size} of ${names.length} heavy test runs touched, ${due.length} to renew in this pull request`);
    for (const [name, files] of touched) log(`- ${name}: touched by ${files.join(', ')}`);
    if (due.length) log(['', 'To renew (scripts/heavy-runs/run.js, then enter.js):', ...reasonsOf(due)].join('\n'));
    if (shared.length) log(['', 'Shared files, which touch no run by themselves:', ...shared].join('\n'));
    return due.length ? 1 : 0;
  }

  const due = judgeAge(text, names, now);
  if (mode === 'due') {
    for (const { name } of due) log(name);
    return 0;
  }
  log([`${due.length} of ${names.length} heavy test runs due`, ...reasonsOf(due)].join('\n'));
  return due.length ? 1 : 0;
}

module.exports = { MAX_AGE_HOURS, judgeAge, main, touchedBy };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`not judged: ${error.message}`);
    process.exitCode = 2;
  }
}
