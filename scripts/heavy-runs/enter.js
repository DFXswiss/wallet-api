'use strict';

/*
 * Enters the result of real runs into docs/test-results.csv.
 *
 *   node scripts/heavy-runs/enter.js <log ...>                    e.g. node scripts/heavy-runs/enter.js run.log
 *   node scripts/heavy-runs/enter.js --ignore '<name>' <time>     ignores the row until then, at most 30 days ahead
 *   node scripts/heavy-runs/enter.js --unignore '<name>'          ends that
 *
 * It takes a row only from the report line scripts/heavy-runs/run.js prints when a test has ended, never from an
 * argument. A red run is entered red; a run without a report keeps its row. It refuses, and then writes nothing, a
 * report that is not complete, one that is older than the row it would replace, and one whose tests or topic code are
 * no longer those of this checkout: that content needs a run of its own.
 *
 * A green result ends the ignoring of its row, a red one leaves it; ignoring a row never changes its result.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  HEADER,
  REPORT,
  ROOT,
  assign,
  contentOf,
  heavyFiles,
  ignoreOf,
  isResult,
  partsOf,
  readDefinition,
  rowProblems,
} = require('./run');

const FILE = path.join(ROOT, 'docs', 'test-results.csv');

// A log may carry a prefix of its own before the report, as those of GitHub Actions do.
const reportsOf = (text) =>
  text
    .split('\n')
    .filter((line) => line.includes(REPORT))
    .map((line) => JSON.parse(line.slice(line.indexOf(REPORT) + REPORT.length)));

function rowsOf(text, names) {
  const problems = rowProblems(text, names);
  if (problems.length) throw new Error(problems.join('\n'));
  return text.split('\n').slice(1, -1).map(partsOf);
}

const format = (rows) => `${[HEADER, ...rows.map(({ row, until }) => `${row},${until}`)].join('\n')}\n`;

function ignore(text, { name, until }, names) {
  if (!names.includes(name)) throw new Error(`no such run: ${name}; one of: ${names.join(', ')}`);
  return format(rowsOf(text, names).map((entry) => (entry.name === name ? { ...entry, until } : entry)));
}

function enter(text, reports, { names, contentOfRun, now = Date.now() }) {
  const rows = rowsOf(text, names);
  for (const report of reports) {
    const entry = rows.find(({ name }) => name === report.test);
    const values = [report.last_run, report.duration_seconds, report.cpu_cores, report.result].join(',');
    if (!entry || !isResult(values)) throw new Error(`not the report of a run: ${JSON.stringify(report)}`);
    if (Date.parse(report.last_run) > now) throw new Error(`${report.test}: the report is of the future`);
    const [, lastRun] = entry.row.split(',');
    if (lastRun !== '0' && lastRun >= report.last_run) throw new Error(`${report.test}: the row is not older`);
    if (report.content !== contentOfRun(report.test)) {
      throw new Error(`${report.test}: its tests or the code of its topic changed since that run; run it again`);
    }
    entry.row = `${report.test},${values}`;
  }
  // Of two reports of one run the last one decides.
  for (const entry of rows) {
    if (entry.row.endsWith(',pass') && reports.some(({ test }) => test === entry.name)) entry.until = '';
  }
  return format(rows);
}

function main(args, { file = FILE, log = console.log, now = Date.now() } = {}) {
  const { heavy, runs } = readDefinition();
  const names = runs.map((run) => run.name);
  const change = ignoreOf(args, now);
  if (change) {
    fs.writeFileSync(file, ignore(fs.readFileSync(file, 'utf8'), change, names));
    log(change.until ? `ignored until ${change.until}: ${change.name}` : `no longer ignored: ${change.name}`);
    return;
  }
  const reports = args.flatMap((name) => reportsOf(fs.readFileSync(name, 'utf8')));
  if (!reports.length) throw new Error('usage: enter.js <log ...>, with the report line of at least one run');
  const { assigned } = assign(runs, heavyFiles(heavy));
  const contentOfRun = (name) =>
    contentOf(
      runs.find((run) => run.name === name),
      runs,
      assigned.get(name),
    );
  const text = enter(fs.readFileSync(file, 'utf8'), reports, { names, contentOfRun, now });
  fs.writeFileSync(file, text);
  for (const report of reports) log(`entered: ${report.test} ${report.result} ${report.last_run}`);
}

module.exports = { enter, ignore, main, reportsOf };

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
