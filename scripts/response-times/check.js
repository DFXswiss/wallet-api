'use strict';

/*
 * Judges docs/response-times.csv against the routes of the code. It reads files only and measures nothing.
 *
 *   node scripts/response-times/check.js [--root <directory>]         the report; exit 0 passed, 1 red, 2 not judged
 *   node scripts/response-times/check.js --base <commit>              the endpoints the change since <commit> touches
 *   ... --due                                                         only the due endpoints, one per line
 *
 * An endpoint is due, and the check red, when its row or its measured value (0: never measured) is missing, unreadable,
 * in the future or older than MAX_AGE_HOURS. With --base only the endpoints the change touches (touched.js) are judged,
 * and each is due until its time is newer than the one the base has, whatever its age. A value over the bound of 100 ms
 * does not make the check red, nor does a changed shared file; the report always names both.
 *
 * The first line of the report is a message of at most 140 characters that holds only fixed words and counts; the rest
 * is Markdown. scripts/release-gate-main.sh runs this check for a release into main, with --root on the files of the
 * release's head; the light check `Test` runs it with --base for a pull request.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listEndpoints } = require('./routes');
const { changeSince } = require('./touched');
const { BOUND_MS, HEADER, ROOT, byPath } = require('./update');

// The one place of the limit: what is older is red, with no margin taken off.
const MAX_AGE_HOURS = 72;

const REASONS = {
  row: 'without a row',
  value: 'not measured',
  unreadable: 'unreadable',
  future: 'in the future',
  old: `older than ${MAX_AGE_HOURS} h`,
  same: 'not renewed',
};

const DURATION = /^\d+\.\d$/;

// The time in milliseconds, or NaN also for a day that does not exist (30 February), which Date would move.
function timeOf(text) {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text ? date.getTime() : NaN;
}

// `before`: the time the base has for the endpoint, only where a change is judged.
function reasonOf(lines, now, before) {
  if (!lines) return 'row';
  if (lines.length > 1 || lines[0].length !== 3) return 'unreadable';
  const [, duration, measuredAt] = lines[0];
  if (duration === '0' && measuredAt === '0') return 'value';
  const time = timeOf(measuredAt);
  if (!DURATION.test(duration) || Number.isNaN(time)) return 'unreadable';
  if (time > now) return 'future';
  if (before !== undefined) return time > before ? undefined : 'same';
  return now - time > MAX_AGE_HOURS * 3_600_000 ? 'old' : undefined;
}

function judge(text, endpoints, now, before) {
  const [header, ...lines] = text.split('\n');
  const isWhole = header === HEADER && lines.pop() === '';
  const rows = new Map();
  for (const line of isWhole ? lines : []) {
    const cells = line.split(',');
    rows.set(cells[0], [...(rows.get(cells[0]) ?? []), cells]);
  }

  const due = [];
  const over = [];
  for (const endpoint of [...endpoints].sort(byPath)) {
    const found = rows.get(endpoint);
    const reason = isWhole ? reasonOf(found, now, before?.(endpoint)) : 'unreadable';
    if (reason) due.push({ endpoint, reason });
    for (const [, duration, measuredAt] of found ?? []) {
      if (DURATION.test(duration) && Number(duration) > BOUND_MS) over.push({ endpoint, duration, measuredAt });
    }
  }
  return { endpoints, due, over };
}

function report({ endpoints, due, over, central }) {
  const counts = Object.entries(REASONS)
    .map(([reason, words]) => [due.filter((entry) => entry.reason === reason).length, words])
    .filter(([count]) => count)
    .map(([count, words]) => `${count} ${words}`);
  const found = counts.length ? ` (${counts.join(', ')})` : '';
  const what = central ? 'touched endpoints' : 'endpoints';
  const lines = [`${due.length} of ${endpoints.length} ${what} due${found}; ${over.length} over ${BOUND_MS} ms`, ''];

  const list = (title, entries) => lines.push(`## ${title}`, '', ...(entries.length ? entries : ['- none']), '');
  list(
    `Over ${BOUND_MS} ms (does not make the check red)`,
    over.map((entry) => `- ${entry.endpoint}: ${entry.duration} ms, measured at ${entry.measuredAt}`),
  );
  list(
    'Due',
    due.map((entry) => `- ${entry.endpoint}: ${REASONS[entry.reason]}`),
  );
  if (central) {
    list(
      'Changed shared files (a note, they touch no endpoint by themselves)',
      central.map((file) => `- ${file}`),
    );
  }
  return lines.join('\n');
}

// Every endpoint of the code below `root`, and what is due of them. A missing file is a file without a row.
function judgeRoot(root, now = Date.now()) {
  return judge(readCsv(root), listEndpoints(root), now);
}

function readCsv(root) {
  const file = path.join(root, 'docs', 'response-times.csv');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : `${HEADER}\n`;
}

// The endpoints the working tree of `root` touches since it left `base`, and what of them it has not renewed.
function judgeChange(root, base, now = Date.now()) {
  const { touched, central, before } = changeSince(root, base);
  const times = new Map(before.split('\n').map((line) => [line.split(',')[0], timeOf(line.split(',')[2])]));
  const timeBefore = (endpoint) => times.get(endpoint) || 0; // NaN: the base has no time
  return { ...judge(readCsv(root), touched, now, timeBefore), central };
}

function main(args, { log = console.log, now } = {}) {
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

    const result = base ? judgeChange(root, base, now) : judgeRoot(root, now);
    if (isDue) {
      for (const { endpoint } of result.due) log(endpoint);
      return 0;
    }
    log(report(result));
    return result.due.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the file, the routes of the code or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { MAX_AGE_HOURS, judge, judgeChange, judgeRoot, main, report };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
