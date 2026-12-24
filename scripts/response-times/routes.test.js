'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { listEndpoints, listStreams, routesOfSource } = require('./routes');
const { ROOT } = require('./update');

const routesOf = (text) => routesOfSource(text, 'example.controller.ts', 'v1');

test('joins the global prefix, the controller path and the handler path of every handler', () => {
  const routes = routesOf(`
    @Controller('wallet/example')
    class A {
      @Get() list() {}
      @Get(':id/history/:day') one() {}
      @Post('quote') @UseGuards(X()) quote() {}
      @Put(':id') put() {}
      @Delete(':id') remove() {}
      @Get('files/:name/*') files() {}
      helper() {}
    }`);

  assert.deepEqual(routes, [
    'GET /v1/wallet/example',
    'GET /v1/wallet/example/{id}/history/{day}',
    'POST /v1/wallet/example/quote',
    'PUT /v1/wallet/example/{id}',
    'DELETE /v1/wallet/example/{id}',
    'GET /v1/wallet/example/files/{name}/*',
  ]);
});

test('gives every path of a list a route and one handler with two routing decorators only the upper one', () => {
  const routes = routesOf(`
    @Controller(['a', 'b'])
    class A { @Get(['x', 'y']) list() {} @Post('new') @Post('old') create() {} }`);

  assert.deepEqual(routes, [
    'GET /v1/a/x',
    'GET /v1/a/y',
    'GET /v1/b/x',
    'GET /v1/b/y',
    'POST /v1/a/new',
    'POST /v1/b/new',
  ]);
});

test('ignores a class that is no controller and fails on a path it cannot resolve and on @All', () => {
  assert.deepEqual(routesOf(`class A { @Get('x') x() {} }`), []);
  assert.throws(() => routesOf(`@Controller(PATH) class A { @Get() x() {} }`), /cannot resolve PATH/);
  assert.throws(() => routesOf(`@Controller('a') class A { @All() x() {} }`), /cannot give @All one row/);
});

test('finds the routes of the code and those of the API documentation', () => {
  const routes = listEndpoints(ROOT);

  assert.equal(new Set(routes).size, routes.length);
  for (const route of ['GET /v1/wallet/health', 'GET /v1/wallet/config', 'GET /v1/wallet/docs-json']) {
    assert.ok(routes.includes(route), route);
  }
});

test('fails when src/app-setup.ts names no prefix', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app-setup.ts'), '');
    assert.throws(() => listEndpoints(root), /setGlobalPrefix/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('names the event streams of the code', () => {
  assert.deepEqual(listStreams(ROOT), ['GET /v1/wallet/events']);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app-setup.ts'), `app.setGlobalPrefix('v1');`);
    fs.writeFileSync(
      path.join(root, 'src/a.controller.ts'),
      `@Controller('a') class A {
        @Sse('x') x() {} @Get('y') @ApiProduces('text/event-stream') y() {} @Get('z') @ApiProduces('text/csv') z() {}
      }`,
    );
    assert.deepEqual(listStreams(root), ['GET /v1/a/x', 'GET /v1/a/y']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
