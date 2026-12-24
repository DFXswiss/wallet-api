'use strict';

/*
 * Every HTTP route this service registers: `GET /v1/wallet/example/{id}`.
 *
 * The routes of the controllers below src/ are read from their decorators: the global prefix, the controller's path and
 * the handler's path, as NestJS joins them. Of two routing decorators on one handler the upper one counts, because it
 * is applied last. A path this reader cannot resolve is an error, never a missing row. The routes of the API
 * documentation follow from the path src/app-setup.ts gives SwaggerModule.setup. listStreams names the handlers that
 * answer with an event stream (`@Sse` or `@ApiProduces('text/event-stream')`).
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
const STREAM = 'text/event-stream';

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

const isStream = (calls) =>
  calls.some((call) => call.name === 'Sse' || (call.name === 'ApiProduces' && pathsOf(call.args[0]).includes(STREAM)));

// Only the handlers whose decorators pass `isWanted`.
function routesOfSource(text, fileName, prefix, isWanted = () => true) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const routes = [];

  const visit = (node) => {
    ts.forEachChild(node, visit);
    if (!ts.isClassDeclaration(node)) return;
    const controller = decoratorCalls(node).find((call) => call.name === 'Controller');
    if (!controller) return;
    const bases = pathsOf(controller.args[0]);

    for (const member of node.members.filter(ts.isMethodDeclaration)) {
      const calls = decoratorCalls(member);
      // A record names the method of its request, so a row for every method at once could never be filled.
      if (calls.some((call) => call.name === 'All')) throw new Error(`cannot give @All one row in ${fileName}`);
      const route = calls.find((call) => Object.hasOwn(METHODS, call.name));
      if (!route || !isWanted(calls)) continue;
      for (const base of bases) {
        for (const sub of pathsOf(route.args[0])) routes.push(`${METHODS[route.name]} ${joinPath(prefix, base, sub)}`);
      }
    }
  };
  visit(source);
  return routes;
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

function controllerRoutes(root, isWanted) {
  const prefix = setupValue(readSetup(root), /setGlobalPrefix\('([^']+)'\)/);
  return sourceFiles(path.join(root, 'src')).flatMap((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return text.includes('@Controller(') ? routesOfSource(text, file, prefix, isWanted) : [];
  });
}

function listEndpoints(root) {
  const routes = controllerRoutes(root);
  const page = setupValue(readSetup(root), /SwaggerModule\.setup\('([^']+)'/);
  return [...new Set([...routes, ...documentationRoutes(page)])];
}

const listStreams = (root) => [...new Set(controllerRoutes(root, isStream))];

module.exports = { listEndpoints, listStreams, routesOfSource };
