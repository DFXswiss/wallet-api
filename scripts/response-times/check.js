'use strict';

/*
 * Judges docs/response-times.csv against the routes of the code. It reads files only and measures nothing.
 *
 *   node scripts/response-times/check.js [--root <directory>]         the report; exit 0 passed, 1 red, 2 not judged
 *   node scripts/response-times/check.js [--root <directory>] --due   the due endpoints, one per line
 *
 * An endpoint is due, and the check red, when its row or its measured value is missing, unreadable, in the future or
 * older than MAX_AGE_HOURS. A value over the bound of 100 ms does not make the check red; the report always names it.
 * An event stream has no answer time (docs/100-ms-rule.md, section 2), so its row stays empty: the report names it.
 *
 * The first line of the report is a message of at most 140 characters that holds only fixed words and counts; the rest
 * is Markdown. scripts/release-gate-main.sh runs this check for a release into main, with --root on the files of the
 * release's head.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listEndpoints, listStreams } = require('./routes');
const { BOUND_MS, HEADER, ROOT, byPath } = require('./update');

// The one place of the limit: what is older is red, with no margin taken off.
const MAX_AGE_HOURS = 74;

const REASONS = {
  row: 'without a row',
  value: 'not measured',
  unreadable: 'unreadable',
  future: 'in the future',
  old: `older than ${MAX_AGE_HOURS} h`,
};

const DURATION = /^\d+\.\d$/;

// The time in milliseconds, or NaN also for a day that does not exist (30 February), which Date would move.
function timeOf(text) {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text ? date.getTime() : NaN;
}

function reasonOf(lines, isStream, now) {
  if (!lines) return 'row';
  if (lines.length > 1 || lines[0].length !== 3) return 'unreadable';
  const [, duration, measuredAt] = lines[0];
  if (duration === '' && measuredAt === '') return isStream ? undefined : 'value';
  const time = timeOf(measuredAt);
  if (!DURATION.test(duration) || Number.isNaN(time)) return 'unreadable';
  if (time > now) return 'future';
  return now - time > MAX_AGE_HOURS * 3_600_000 ? 'old' : undefined;
}

function judge(text, endpoints, streams, now) {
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
    const reason = isWhole ? reasonOf(found, streams.includes(endpoint), now) : 'unreadable';
    if (reason) due.push({ endpoint, reason });
    for (const [, duration, measuredAt] of found ?? []) {
      if (DURATION.test(duration) && Number(duration) > BOUND_MS) over.push({ endpoint, duration, measuredAt });
    }
  }
  return { endpoints, streams, due, over };
}

function report({ endpoints, streams, due, over }) {
  const counts = Object.entries(REASONS)
    .map(([reason, words]) => [due.filter((entry) => entry.reason === reason).length, words])
    .filter(([count]) => count)
    .map(([count, words]) => `${count} ${words}`);
  const found = counts.length ? ` (${counts.join(', ')})` : '';
  const lines = [`${due.length} of ${endpoints.length} endpoints due${found}; ${over.length} over ${BOUND_MS} ms`, ''];

  const list = (title, entries) => lines.push(`## ${title}`, '', ...(entries.length ? entries : ['- none']), '');
  list(
    `Over ${BOUND_MS} ms (does not make the check red)`,
    over.map((entry) => `- ${entry.endpoint}: ${entry.duration} ms, measured at ${entry.measuredAt}`),
  );
  list(
    'Due',
    due.map((entry) => `- ${entry.endpoint}: ${REASONS[entry.reason]}`),
  );
  if (streams.length) {
    list(
      'Event streams (no answer time, never measured)',
      streams.map((endpoint) => `- ${endpoint}`),
    );
  }
  return lines.join('\n');
}

// Every endpoint and stream of the code below `root`, and what is due of them. A missing file is a file without a row.
function judgeRoot(root, now = Date.now()) {
  const endpoints = listEndpoints(root);
  const file = path.join(root, 'docs', 'response-times.csv');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : `${HEADER}\n`;
  return judge(text, endpoints, listStreams(root), now);
}

function main(args, { log = console.log, now } = {}) {
  try {
    const rest = [...args];
    const at = rest.indexOf('--root');
    const root = at < 0 ? ROOT : rest.splice(at, 2)[1];
    const isDue = rest[0] === '--due';
    if (!root || rest.length > (isDue ? 1 : 0)) throw new Error('usage: check.js [--root <directory>] [--due]');

    const result = judgeRoot(root, now);
    if (isDue) {
      for (const { endpoint } of result.due) log(endpoint);
      return 0;
    }
    log(report(result));
    return result.due.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the file or the routes of the code cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { MAX_AGE_HOURS, judge, judgeRoot, main, report };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
