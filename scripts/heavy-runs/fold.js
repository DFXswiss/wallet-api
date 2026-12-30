'use strict';

/*
 * The nightly measuring run of agent.dfx.swiss alone writes the CSV files of the two lists (.agent/measuring.json,
 * ADR-3245 of DFXswiss/agent): it takes over the lines its VM changed there. Everyone else adds an entry (entries.js).
 */

const fs = require('node:fs');
const { lineWith, ownIn, readList, rowsIn } = require('./entries');

// Gives the CSV file these rows: each at the place of its row, a new one at the end. What only the file has stays,
// unless `cells` gives it.
function put(form, file, rows, cells) {
  const text = fs.readFileSync(file, 'utf8');
  const own = ownIn(form, text);
  const lineFor = (name, values) => lineWith(name, values, cells ?? own(name));
  const [header, ...lines] = text.trimEnd().split('\n');
  const left = new Map(rows);
  const next = lines.map((line) => {
    const [name] = line.split(',');
    const values = left.get(name);
    left.delete(name);
    return values ? lineFor(name, values) : line;
  });
  for (const [name, values] of left) next.push(lineFor(name, values));
  fs.writeFileSync(`${file}.new`, `${[header, ...next].join('\n')}\n`);
  fs.renameSync(`${file}.new`, file);
}

// Gives each row of the CSV file whose cells only the file has are all empty those of a new row. The platform writes
// such a line for a row only an entry had, because no entry holds these cells.
function complete(form, file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  const own = ownIn(form, text);
  const isEmpty = ([name]) => own(name).length > 0 && own(name).every((cell) => cell === '');
  const rows = new Map([...rowsIn(form, text)].filter(isEmpty));
  if (rows.size) put(form, file, rows, Object.values(form.own));
}

// Writes the rows of the CSV text `text` that are other ones than the list `file` has now into the CSV file. A row only
// another entry renewed is none of them and keeps its old line.
function fold(form, file, text) {
  const old = rowsIn(form, readList(form, file));
  put(form, file, new Map([...rowsIn(form, text)].filter(([name, row]) => old.get(name)?.join(',') !== row.join(','))));
}

// Gives the CSV file a row without a run for each one only the entries have, so that the run finds its line.
function giveLines(form, file) {
  complete(form, file);
  const held = rowsIn(form, fs.readFileSync(file, 'utf8'));
  const names = [...rowsIn(form, readList(form, file)).keys()].filter((name) => !held.has(name));
  put(form, file, new Map(names.map((name) => [name, form.never])));
}

module.exports = { complete, fold, giveLines };
