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

// What the working tree of `root` changed since it left `base`: the touched endpoints, the shared files it changes and
// the times as the base has them.
function changeSince(root, base) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const start = git('merge-base', base, 'HEAD').trim();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    const archive = path.join(directory, 'base.tar');
    git('archive', '--output', archive, start, 'src', CSV);
    execFileSync('tar', ['-xf', archive, '-C', directory]);
    const changed = git('diff', '--name-only', '--no-renames', '-z', start).split('\0');
    return {
      touched: touchedBetween(directory, root),
      central: changed.filter((file) => CENTRAL.test(file)),
      before: fs.readFileSync(path.join(directory, CSV), 'utf8'),
      own: ownRows(git, { base: start, file: CSV, timeAt: 2 }),
    };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { changeSince, codeByEndpoint, touchedBetween };
