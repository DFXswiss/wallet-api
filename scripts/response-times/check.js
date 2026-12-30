'use strict';

/*
 * Judges docs/response-times.csv, with the entries beside it (scripts/heavy-runs/entries.js), against the routes of the
 * code. It reads files only and measures nothing.
 *
 *   node scripts/response-times/check.js [--root <directory>]         the report; exit 0 passed, 1 red, 2 not judged
 *   node scripts/response-times/check.js --base <commit>              the endpoints the change since <commit> touches
 *   ... --due                                                         only the due endpoints, one per line
 *
 * The rule it checks: https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures
 * Any endpoint that is due makes the check red. A value over the maximum of its endpoint (`max_ms`) and a changed shared
 * file do not; the report always names both. A row that is ignored (`ignored_until`, scripts/heavy-runs/run.js) is never
 * due, but the report always names it; a wrong time there is red. So is any row of the list without a maximum, one with
 * a maximum above the default without its reason (maximum.js), and one that has not a cell for each column. A list with
 * another first line or without the line break at its end is red as a whole, and so is a missing one, whatever its entries
 * say and also when a change touches no endpoint: the maxima stand in the CSV file alone.
 *
 * With --root and without --base it judges the files of another head. Only there a list with exactly the columns before
 * `max_ms` is read too: every row of it has the default maximum, and the report says so.
 *
 * The first line of the report is a message of at most 140 characters that holds only fixed words, counts and a time; the rest
 * is Markdown. scripts/release-gate-main.sh runs this check for a release into main, with --root on the files of the
 * release's head; the light check `Result lists` runs it as it is on develop and with --base for a pull request.
 */

const fs = require('node:fs');
const path = require('node:path');
const { TIMES, readList } = require('../heavy-runs/entries');
const { ignoreText, ignoresOf, isHeader } = require('../heavy-runs/run');
const { DEFAULT_MAX_MS, maximumOf, maximumProblem } = require('./maximum');
const { listEndpoints } = require('./routes');
const { changeSince } = require('./touched');
const { HEADER, ROOT, byPath } = require('./update');

const MAX_AGE_HOURS = 72;
const MESSAGE = 140;

const REASONS = {
  row: 'without a row',
  value: 'not measured',
  unreadable: 'unreadable',
  future: 'in the future',
  old: `older than ${MAX_AGE_HOURS} h`,
  same: 'not renewed',
};

const COLUMNS = HEADER.split(',').length;
// The columns of the former form, whose rows may lack the last one, `ignored_until`.
const FORMER = HEADER.split(',').filter((name) => !Object.hasOwn(TIMES.own, name));
const DURATION = /^\d+\.\d$/;

// The time in milliseconds, or NaN also for a day that does not exist (30 February), which Date would move.
function timeOf(text) {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text ? date.getTime() : NaN;
}

// `broken`: the rows with another number of cells. `before`: the time the base has for the endpoint, only where a change
// is judged.
function reasonOf(lines, broken, now, before) {
  if (!lines) return 'row';
  if (lines.length > 1 || broken.has(lines[0])) return 'unreadable';
  return valueReason(lines[0], now, before);
}

// The same for the value alone, the first three cells of a row.
function valueReason([, duration, measuredAt], now, before) {
  if (duration === '0' && measuredAt === '0') return 'value';
  const time = timeOf(measuredAt);
  if (!DURATION.test(duration) || Number.isNaN(time)) return 'unreadable';
  if (time > now) return 'future';
  if (before !== undefined) return time > before ? undefined : 'same';
  return now - time > MAX_AGE_HOURS * 3_600_000 ? 'old' : undefined;
}

// Whether the line is a row with a value, whatever its age. The row of an earlier commit may have no maximum.
function isMeasured(line) {
  const cells = line.split(',');
  return cells.length >= 3 && cells.length <= COLUMNS && !valueReason(cells, Infinity, -Infinity);
}

// The cells of a line of the former form in all columns, with the maximum of a new row.
const withMaximum = (cells) => [...cells, ''].slice(0, FORMER.length).concat(Object.values(TIMES.own));

const headerOf = (raw) => raw?.split('\n', 1)[0];

// What is wrong with the form of the CSV file, or undefined; no row of such a list is read.
function formProblem(raw, isFormer) {
  if (raw === null) return 'the file is missing';
  if (!headerOf(raw)) return 'the file or its first line is empty';
  if (!isFormer && !isHeader(headerOf(raw), HEADER)) return `the first line is not ${HEADER}`;
  return raw.endsWith('\n') ? undefined : 'the last line has no line break';
}

// `text`: the list with its entries. `raw`: the CSV file as it is, null for a missing one; the entries may hide what is
// wrong with its form. `isOtherHead`: the list is that of another head, which may have the former form.
function judge(text, endpoints, now, before, { raw = text, isOtherHead = false } = {}) {
  const isFormer = isOtherHead && headerOf(raw) === FORMER.join();
  const form = formProblem(raw, isFormer);
  const isWhole = !form;
  const lines = text.split('\n').slice(1, -1);
  const widths = isFormer ? [FORMER.length - 1, FORMER.length] : [COLUMNS];
  const rows = new Map();
  const broken = new Set();
  for (const line of isWhole ? lines : []) {
    const found = line.split(',');
    const isBroken = !widths.includes(found.length);
    const cells = isFormer && !isBroken ? withMaximum(found) : found;
    if (isBroken) broken.add(cells);
    rows.set(cells[0], [...(rows.get(cells[0]) ?? []), cells]);
  }

  // Of every row, whatever the check judges: its cells are no matter of the last measurement. What stands where in a row
  // with another number of cells nobody can tell.
  const lists = [...rows.values()].flat().filter((cells) => !broken.has(cells));
  const { ignored, wrong } = ignoresOf(
    lists.map(([name, , , until]) => ({ name, until })),
    now,
  );
  const maxima = lists
    .map(([name, , , , max, reason]) => ({ name, problem: maximumProblem(max, reason) }))
    .filter(({ problem }) => problem);
  // To ignore a row takes a row that can be read.
  for (const name of [...ignored.keys()])
    if (reasonOf(rows.get(name), broken, now) === 'unreadable') ignored.delete(name);

  const due = [];
  const over = [];
  for (const endpoint of [...endpoints].sort(byPath)) {
    const found = rows.get(endpoint);
    const reason = isWhole ? reasonOf(found, broken, now, before?.(endpoint)) : 'unreadable';
    if (reason && !ignored.has(endpoint)) due.push({ endpoint, reason });
    for (const [, duration, measuredAt, , cell] of found ?? []) {
      const max = maximumOf(cell);
      if (DURATION.test(duration) && Number(duration) > max) over.push({ endpoint, duration, measuredAt, max });
    }
  }
  return { endpoints, due, over, ignored, wrong, maxima, broken: [...broken], rows, isFormer, form };
}

// The last value of an endpoint in words.
function valueOf([, duration, measuredAt]) {
  return measuredAt === '0' ? REASONS.value : `${duration} ms, measured at ${measuredAt}`;
}

function report({ endpoints, due, over, ignored, wrong, maxima, broken, rows, isFormer, form, central }) {
  const counts = Object.entries(REASONS)
    .map(([reason, words]) => [due.filter((entry) => entry.reason === reason).length, words])
    .filter(([count]) => count)
    .map(([count, words]) => `${count} ${words}`);
  const found = counts.length ? ` (${counts.join(', ')})` : '';
  const what = central ? 'touched endpoints' : 'endpoints';
  // A list that is unreadable as a whole has no row with wrong cells.
  const cells = [
    ...(form ? ['the list is unreadable'] : []),
    ...(maxima.length ? [`${maxima.length} without a maximum or its reason`] : []),
    ...(broken.length ? [`${broken.length} unreadable by the number of cells`] : []),
  ];
  const messageWith = (reasons, isShort, problems = cells) =>
    [
      `${due.length} of ${endpoints.length} ${what} due${reasons}`,
      `${over.length} over its maximum`,
      ignoreText({ ignored, wrong }, isShort),
      ...problems,
    ].join('; ');
  // The lists below name the reasons, the times and the rows as well, so a long message leaves out first the reasons,
  // then the time, and then counts the rows with wrong cells together.
  const together = [`${maxima.length + broken.length} with wrong cells`];
  const messages = [messageWith(found), messageWith(''), messageWith('', true), messageWith('', true, together)];
  const lines = [messages.find((message) => message.length <= MESSAGE) ?? messages.at(-1), ''];
  if (isFormer) {
    const judged = `every row is judged with the default of ${DEFAULT_MAX_MS} ms`;
    lines.push(`The list has the former form without max_ms: ${judged}.`, '');
  }

  const list = (title, entries) => lines.push(`## ${title}`, '', ...(entries.length ? entries : ['- none']), '');
  if (form) list('Unreadable list (no row of docs/response-times.csv is read)', [`- ${form}`]);
  list(
    'Over its maximum (does not make the check red)',
    over.map(
      ({ endpoint, duration, max, measuredAt }) =>
        `- ${endpoint}: ${duration} ms, its maximum is ${max} ms, measured at ${measuredAt}`,
    ),
  );
  if (broken.length) {
    const width = isFormer ? `${FORMER.length - 1} or ${FORMER.length}` : COLUMNS;
    list(
      `Unreadable (a row of docs/response-times.csv has ${width} cells, and none of them holds a comma)`,
      broken.map((row) => `- ${row[0]}: ${row.length} cells`),
    );
  }
  if (maxima.length) {
    list(
      'Without a maximum or its reason (edit max_ms and max_reason in docs/response-times.csv)',
      maxima.map(({ name, problem }) => `- ${name}: ${problem}`),
    );
  }
  list(
    'Due',
    due.map((entry) => `- ${entry.endpoint}: ${REASONS[entry.reason]}`),
  );
  list(
    'Ignored',
    [...ignored].map(([name, until]) => `- ${name}: ${valueOf(rows.get(name)[0])}, ignored until ${until}`),
  );
  if (wrong.length) {
    list(
      'Wrong (scripts/response-times/update.js --ignore or --unignore)',
      wrong.map(({ name, problem }) => `- ${name}: ${problem}`),
    );
  }
  if (central) {
    list(
      'Changed shared files (a note, they touch no endpoint by themselves)',
      central.map((file) => `- ${file}`),
    );
  }
  return lines.join('\n');
}

// Every endpoint of the code below `root`, and what is due of them.
function judgeRoot(root, now = Date.now(), { isOtherHead } = {}) {
  const { text, raw } = readCsv(root);
  return judge(text, listEndpoints(root), now, undefined, { raw, isOtherHead });
}

// The list with its entries, and the CSV file as it is.
function readCsv(root) {
  const file = path.join(root, 'docs', 'response-times.csv');
  return { text: readList(TIMES, file), raw: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
}

// The endpoints the working tree of `root` touches since it left `base`, and what of them it has not renewed.
function judgeChange(root, base, now = Date.now()) {
  const { text, raw } = readCsv(root);
  const { touched, central, before, own, held } = changeSince(root, base, { text, isRow: isMeasured, now });
  const rowsOf = (list) => new Map(list.split('\n').map((line) => [line.split(',')[0], line]));
  const rowsBefore = rowsOf(before);
  const timeIn = (row = '') => timeOf(row.split(',')[2]);
  // A merge of the base keeps the newer row of the two. When that is the one of the base, the branch has renewed its row
  // all the same: with its own measurement, which is no newer and after which it changed the endpoint no more.
  const isKept = (endpoint) => held.has(endpoint) && timeIn(held.get(endpoint)) <= timeIn(rowsBefore.get(endpoint));
  // NaN: the base has no time.
  const timeBefore = (endpoint) => (timeIn(rowsBefore.get(endpoint)) || 0) - Number(isKept(endpoint));
  const result = judge(text, touched, now, timeBefore, { raw });
  // A slow measurement of the branch is named also when a row of the base replaced it.
  for (const endpoint of touched.filter((name) => own.has(name))) {
    const [, duration, measuredAt] = own.get(endpoint).split(',');
    const max = maximumOf(result.rows.get(endpoint)?.[0][4]);
    const isSame = (it) => it.endpoint === endpoint && it.measuredAt === measuredAt && it.duration === duration;
    if (Number(duration) > max && !result.over.some(isSame)) result.over.push({ endpoint, duration, measuredAt, max });
  }
  return { ...result, central };
}

// `tree`: the repository's own working tree, judged without --root.
function main(args, { log = console.log, now, tree = ROOT } = {}) {
  try {
    const rest = [...args];
    const take = (option, otherwise) => {
      const at = rest.indexOf(option);
      return at < 0 ? otherwise : rest.splice(at, 2)[1];
    };
    const isOtherHead = rest.includes('--root');
    const root = take('--root', tree);
    const base = take('--base', null);
    const isDue = rest[0] === '--due';
    if (!root || base === undefined || base === '' || rest.length > (isDue ? 1 : 0)) {
      throw new Error('usage: check.js [--root <directory>] [--base <commit>] [--due]');
    }

    const result = base ? judgeChange(root, base, now) : judgeRoot(root, now, { isOtherHead });
    if (isDue) {
      for (const { endpoint } of result.due) log(endpoint);
      return 0;
    }
    log(report(result));
    const isRed = [result.due, result.wrong, result.maxima, result.broken].some((found) => found.length);
    return result.form || isRed ? 1 : 0;
  } catch (error) {
    log(`not judged: the file, the routes of the code or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { MAX_AGE_HOURS, judge, judgeChange, judgeRoot, main, report };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
