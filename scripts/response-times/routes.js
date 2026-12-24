'use strict';

/*
 * Every HTTP route this service registers: `GET /v1/wallet/example/{id}`.
 *
 * The routes of the controllers below src/ are read from their decorators: the global prefix, the controller's path and
 * the handler's path, as NestJS joins them. Of two routing decorators on one handler the upper one counts, because it
 * is applied last. A path this reader cannot resolve is an error, never a missing row. The routes of the API
 * documentation follow from the path src/app-setup.ts gives SwaggerModule.setup.
 */

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const METHODS = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Delete: 'DELETE',
  Patch: 'PATCH',
  Options: 'OPTIONS',
  Head: 'HEAD',
  Sse: 'GET',
};

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return /(?<!\.d)\.ts$/.test(entry.name) ? [file] : [];
  });
}

function decoratorCalls(node) {
  return (ts.getDecorators(node) ?? [])
    .map((decorator) => decorator.expression)
    .filter(ts.isCallExpression)
    .map((call) => ({ name: call.expression.getText(), args: call.arguments }));
}

// A literal, a list of them or a missing argument.
function pathsOf(node) {
  if (!node) return [''];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(pathsOf);
  throw new Error(`cannot resolve ${node.getText()} in ${node.getSourceFile().fileName}`);
}

function joinPath(...parts) {
  const joined = parts
    .flatMap((part) => part.split('/'))
    .filter(Boolean)
    .join('/');
  return `/${joined}`.replace(/:(\w+)/g, '{$1}');
}

// Every route of a parsed source file with the method that answers it.
function handlersOfSource(source, prefix) {
  const handlers = [];

  const visit = (node) => {
    ts.forEachChild(node, visit);
    if (!ts.isClassDeclaration(node)) return;
    const controller = decoratorCalls(node).find((call) => call.name === 'Controller');
    if (!controller) return;
    const bases = pathsOf(controller.args[0]);

    for (const handler of node.members.filter(ts.isMethodDeclaration)) {
      const calls = decoratorCalls(handler);
      // A record names the method of its request, so a row for every method at once could never be filled.
      if (calls.some((call) => call.name === 'All')) throw new Error(`cannot give @All one row in ${source.fileName}`);
      const route = calls.find((call) => Object.hasOwn(METHODS, call.name));
      if (!route) continue;
      for (const base of bases) {
        for (const sub of pathsOf(route.args[0])) {
          handlers.push({ route: `${METHODS[route.name]} ${joinPath(prefix, base, sub)}`, handler });
        }
      }
    }
  };
  visit(source);
  return handlers;
}

function routesOfSource(text, fileName, prefix) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  return handlersOfSource(source, prefix).map(({ route }) => route);
}

function setupValue(text, pattern) {
  const match = pattern.exec(text);
  if (!match) throw new Error(`src/app-setup.ts has no ${pattern}`);
  return match[1];
}

// The routes @nestjs/swagger registers for its page, its two forms of the document and its start script; the script is
// registered below the last segment of the page as well.
function documentationRoutes(page) {
  const last = page.split('/').pop();
  return ['', '-json', '-yaml', '/swagger-ui-init.js', `/${last}/swagger-ui-init.js`].map(
    (suffix) => `GET /${page}${suffix}`,
  );
}

const readSetup = (root) => fs.readFileSync(path.join(root, 'src/app-setup.ts'), 'utf8');

const prefixOf = (root) => setupValue(readSetup(root), /setGlobalPrefix\('([^']+)'\)/);

function controllerFiles(root) {
  return sourceFiles(path.join(root, 'src')).filter((file) => fs.readFileSync(file, 'utf8').includes('@Controller('));
}

function listEndpoints(root) {
  const prefix = prefixOf(root);
  const routes = controllerFiles(root).flatMap((file) => routesOfSource(fs.readFileSync(file, 'utf8'), file, prefix));
  const page = setupValue(readSetup(root), /SwaggerModule\.setup\('([^']+)'/);
  return [...new Set([...routes, ...documentationRoutes(page)])];
}

module.exports = { controllerFiles, handlersOfSource, listEndpoints, prefixOf, routesOfSource };
