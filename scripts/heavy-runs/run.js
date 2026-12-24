'use strict';

/*
 * The heavy test runs of this repository, each started alone.
 *
 *   node scripts/heavy-runs/run.js             names every run, its files and what it needs
 *   node scripts/heavy-runs/run.js '<name>'    starts exactly this run and ends with its exit code
 *
 * test/heavy-runs.json is the one definition: `heavy` is the pattern of the test files no light check runs, and each
 * run has a name, its paths (files or folders), its start command and what it needs. A heavy test belongs to the run
 * with the longest path that holds it. The command gets the files of its run appended.
 *
 * docs/test-results.csv holds the last result of every run, one row per run. A row of zeros with an empty result is a
 * run without a result yet.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const HEADER = 'test,last_run,duration_seconds,cpu_cores,result';
const NEVER = '0,0,0,';
const RESULT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ,\d+(\.\d+)?,[1-9]\d*,(pass|fail)$/;

const readDefinition = (root = ROOT) => JSON.parse(fs.readFileSync(path.join(root, 'test', 'heavy-runs.json'), 'utf8'));

function heavyFiles(heavy, root = ROOT) {
  const pattern = new RegExp(heavy);
  return fs
    .readdirSync(path.join(root, 'test'), { recursive: true })
    .map((name) => `test/${name.split(path.sep).join('/')}`)
    .filter((name) => pattern.test(name))
    .sort();
}

// The files of every run by its name, and what keeps a heavy test from belonging to exactly one run.
function assign(runs, files) {
  const problems = [];
  const owners = new Map();
  const assigned = new Map();
  for (const run of runs) {
    if (!run.name || /[,"\r\n]/.test(run.name)) problems.push(`not a name for a row: ${run.name}`);
    if (!run.command || !run.needs) problems.push(`${run.name}: no command or no needs`);
    if (assigned.has(run.name)) problems.push(`two runs are named ${run.name}`);
    assigned.set(run.name, []);
    for (const entry of run.paths) {
      if (owners.has(entry)) problems.push(`${entry} is a path of two runs`);
      owners.set(entry, run.name);
    }
  }

  const used = new Set();
  for (const file of files) {
    const holding = [...owners.keys()].filter((entry) => file === entry || file.startsWith(`${entry}/`));
    const [longest] = holding.sort((one, other) => other.length - one.length);
    if (!longest) {
      problems.push(`${file} belongs to no run`);
      continue;
    }
    used.add(longest);
    assigned.get(owners.get(longest)).push(file);
  }
  for (const entry of owners.keys()) if (!used.has(entry)) problems.push(`${entry} holds no heavy test of its run`);
  return { assigned, problems };
}

// What is wrong with the text of docs/test-results.csv: it has exactly one readable row per run, in their order.
function rowProblems(text, names) {
  const [header, ...lines] = text.split('\n');
  if (header !== HEADER || lines.pop() !== '') return [`the first line is not ${HEADER}, or the last line is cut`];
  const problems = lines
    .filter((line) => {
      const values = line.slice(line.indexOf(',') + 1);
      return values !== NEVER && !RESULT.test(values);
    })
    .map((line) => `unreadable row: ${line}`);
  const rows = lines.map((line) => line.split(',')[0]);
  if (rows.join('\n') !== names.join('\n')) problems.push(`the rows are not the runs: ${rows.join(', ')}`);
  return problems;
}

const quote = (file) => `'${file.replaceAll("'", String.raw`'\''`)}'`;
const commandOf = (run, files) => `${run.command} ${files.map(quote).join(' ')}`;

function start(command) {
  return spawnSync(command, { cwd: ROOT, shell: true, stdio: 'inherit' }).status ?? 1;
}

function main(args, { log = console.log, run: startRun = start } = {}) {
  const { heavy, needs, runs } = readDefinition();
  const { assigned, problems } = assign(runs, heavyFiles(heavy));
  if (problems.length) throw new Error(problems.join('\n'));
  if (!args.length) {
    for (const run of runs)
      log(
        [
          run.name,
          `  needs ${needs[run.needs] ?? run.needs}`,
          ...assigned.get(run.name).map((file) => `  ${file}`),
        ].join('\n'),
      );
    return 0;
  }
  const run = runs.find((entry) => entry.name === args[0]);
  if (!run || args.length > 1)
    throw new Error(`usage: run.js ['<name>'], one of: ${runs.map((entry) => entry.name).join(', ')}`);
  return startRun(commandOf(run, assigned.get(run.name)));
}

module.exports = { HEADER, ROOT, assign, commandOf, heavyFiles, main, readDefinition, rowProblems };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
