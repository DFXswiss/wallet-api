'use strict';

/*
 * The endpoints a change touches: those whose handler, or a function of src/ the handler calls itself, has other code.
 * The rule: https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures
 * The report names changed shared files (CENTRAL) as a note.
 *
 * Both sides are compared as code, function by function: a comment, the layout or a moved file touches nothing. The
 * routes of the API documentation have no handler in src/, so no change touches them.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { TIMES, folderOf, readList } = require('../heavy-runs/entries');
const { ownRows } = require('../heavy-runs/run');
const { controllerFiles, handlersOfSource, prefixOf } = require('./routes');

const CSV = 'docs/response-times.csv';
// Shared code: the configuration, the common helpers, the database layer, the wiring and the dependencies.
const CENTRAL =
  /^(?:src\/(?:common|config|database|entities|migrations)\/.*|src\/[^/]+\.ts|src\/.*\.module\.ts|package-lock\.json)$/;

// A program of the controllers and what they import from src/. A package stays unresolved, so that a tree without
// node_modules reads the same.
function programOf(root, files) {
  const options = { noLib: true, types: [], target: ts.ScriptTarget.Latest, experimentalDecorators: true };
  const host = ts.createCompilerHost(options, true);
  host.resolveModuleNames = (names, from) =>
    names.map((name) => {
      if (!name.startsWith('.')) return undefined;
      const base = path.resolve(path.dirname(from), name);
      const resolvedFileName = [`${base}.ts`, path.join(base, 'index.ts')].find((file) => fs.existsSync(file));
      return resolvedFileName && { resolvedFileName, extension: ts.Extension.Ts };
    });
  return ts.createProgram(files, options, host);
}

// The tokens of a node, without comments, layout and a comma before a closing bracket.
function codeOf(node) {
  const tokens = [];
  const visit = (part) => {
    if (ts.isJSDoc(part)) return;
    const children = part.getChildren();
    if (children.length) children.forEach(visit);
    else if (part.getText()) tokens.push(part.getText());
  };
  visit(node);
  return tokens.filter((token, index) => token !== ',' || !/^[)\]}]$/.test(tokens[index + 1])).join(' ');
}

// Per endpoint the code of its handler and of the functions the handler calls itself.
function codeByEndpoint(root) {
  const files = controllerFiles(root);
  const program = programOf(root, files);
  const checker = program.getTypeChecker();
  const prefix = prefixOf(root);
  const isCentral = (node) =>
    CENTRAL.test(path.relative(root, node.getSourceFile().fileName).split(path.sep).join('/'));

  const calledBy = (handler) => {
    const called = new Set();
    const visit = (node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const declaration = checker.getResolvedSignature(node)?.declaration;
        if (declaration && !isCentral(declaration)) called.add(declaration);
      }
      ts.forEachChild(node, visit);
    };
    visit(handler);
    return [...called];
  };

  const byEndpoint = new Map();
  for (const file of files) {
    for (const { route, handler } of handlersOfSource(program.getSourceFile(file), prefix)) {
      byEndpoint.set(route, [codeOf(handler), ...calledBy(handler).map(codeOf).sort()].join('\n'));
    }
  }
  return byEndpoint;
}

// The endpoints of `root` whose code differs from the one below `before`.
function touchedBetween(before, root) {
  const old = codeByEndpoint(before);
  return [...codeByEndpoint(root)].filter(([route, code]) => old.get(route) !== code).map(([route]) => route);
}

// The value of each endpoint, without its maximum and `ignored_until`.
const rowsOf = (list) =>
  new Map(list.split('\n').map((line) => [line.split(',')[0], line.split(',').slice(0, 3).join(',')]));

// The tree of a merge of the two commits. Git writes it also with a conflict, which it answers with exit code 1.
function mergedTree(git, ours, theirs) {
  try {
    return git('merge-tree', '--write-tree', ours, theirs).split('\n')[0];
  } catch (error) {
    const [tree] = String(error.stdout).split('\n');
    if (error.status === 1 && /^[0-9a-f]{40,64}$/.test(tree)) return tree;
    throw error;
  }
}

// What the working tree of `root` changed since it left `base`: the touched endpoints, the shared files it changes, the
// list as the base has it, the rows the branch measured itself, and the touched endpoints that have the row of the base in
// `text`, the list as it is now, and whose code is still what the
// branch measured, apart from what the base brought.
function changeSince(root, base, { text, isRow, now }) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const start = git('merge-base', base, 'HEAD').trim();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    // The files of a commit or a tree, in a directory of their own.
    const extract = (tree) => {
      const target = path.join(directory, tree);
      if (fs.existsSync(target)) return target;
      fs.mkdirSync(target);
      const archive = path.join(directory, `${tree}.tar`);
      const entries = git('ls-tree', '--name-only', tree, '--', folderOf(CSV)).trim();
      git('archive', '--output', archive, tree, 'src', CSV, ...(entries ? [entries] : []));
      execFileSync('tar', ['-xf', archive, '-C', target]);
      return target;
    };
    const before = extract(start);
    const changed = git('diff', '--name-only', '--no-renames', '-z', start).split('\0');
    const touched = touchedBetween(before, root);
    const own = ownRows(git, { form: TIMES, base: start, file: CSV, timeAt: 2, columns: 3, isRow, now });

    // The code at the own measurement with the base merged in: where the code now differs, an own change followed, also
    // one that resolved a conflict by hand.
    const listBefore = readList(TIMES, path.join(before, CSV));
    const [rows, rowsBefore] = [rowsOf(text), rowsOf(listBefore)];
    const kept = touched.filter((name) => own.get(name)?.renewal && rows.get(name) === rowsBefore.get(name));
    const changedSince = new Map();
    for (const { commit } of kept.map((name) => own.get(name).renewal)) {
      if (!changedSince.has(commit)) {
        changedSince.set(commit, new Set(touchedBetween(extract(mergedTree(git, commit, start)), root)));
      }
    }
    const isHeld = (name) => !changedSince.get(own.get(name).renewal.commit).has(name);
    return {
      touched,
      central: changed.filter((file) => CENTRAL.test(file)),
      before: listBefore,
      own: new Map([...own].map(([name, { row }]) => [name, row])),
      held: new Map(kept.filter(isHeld).map((name) => [name, own.get(name).renewal.row])),
    };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { changeSince, codeByEndpoint, mergedTree, touchedBetween };
