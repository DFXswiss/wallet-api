'use strict';

/*
 * Judges docs/test-results.csv. It reads files only and starts no test.
 *
 *   node scripts/heavy-runs/check.js [--root <directory>]     the report; exit 0 passed, 1 red, 2 not judged
 *   node scripts/heavy-runs/check.js --base <commit>          the runs the change since <commit> touches
 *   ... --due                                                 only the names of the due runs, one per line
 *
 * The rule it checks: https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures
 * test/heavy-runs.json names the test files and the topic code of each run. A changed file of no topic makes nothing
 * red; the report names it. The first line of the report holds only fixed words and counts.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, assign, heavyFiles, readDefinition, rowProblems, topicsOf } = require('./run');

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

function report({ of, due, touched, shared }) {
  const list = (title, entries) => ['', `## ${title}`, '', ...(entries.length ? entries : ['- none'])];
  const what = touched ? 'touched heavy test runs' : 'heavy test runs';
  const lines = [
    `${due.length} of ${of} ${what} due`,
    ...list(
      'Due (scripts/heavy-runs/run.js, then enter.js)',
      due.map(({ name, reason }) => `- ${name}: ${reason}`),
    ),
  ];
  if (touched) {
    lines.push(
      ...list(
        'Touched',
        [...touched].map(([name, files]) => `- ${name}: ${files.join(', ')}`),
      ),
      ...list(
        'Changed shared files (a note, they touch no run by themselves)',
        shared.map((file) => `- ${file}`),
      ),
    );
  }
  return lines.join('\n');
}

function judge(root, base, now) {
  const definition = readDefinition(root);
  const { text, names } = readRows(definition, root);
  if (!base) return { of: names.length, due: judgeAge(text, names, now) };
  const change = judgeTouched(definition, base, root);
  return { of: change.touched.size, ...change };
}

function main(args, { log = console.log, now = Date.now() } = {}) {
  try {
    const rest = [...args];
    const take = (option, otherwise) => {
      const at = rest.indexOf(option);
      return at < 0 ? otherwise : rest.splice(at, 2)[1];
    };
    const root = take('--root', ROOT);
    const base = take('--base', null);
    const isDue = rest[0] === '--due';
    if (!root || base === undefined || rest.length > (isDue ? 1 : 0)) {
      throw new Error('usage: check.js [--root <directory>] [--base <commit>] [--due]');
    }
    const result = judge(root, base, now);
    if (isDue) {
      for (const { name } of result.due) log(name);
      return 0;
    }
    log(report(result));
    return result.due.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the list, the definition or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { MAX_AGE_HOURS, judgeAge, main, touchedBy };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
