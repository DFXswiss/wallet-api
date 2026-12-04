import { Body, Controller, Get, INestApplication, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AddressInfo } from 'node:net';
import { Worker } from 'node:worker_threads';
import { configureWalletApp } from '../src/app-setup';

@Controller('wallet')
class ProbeController {
  @Post('register/begin')
  begin(@Body() body: unknown) {
    return { keys: Object.keys(body ?? {}) };
  }

  @Get('health')
  health() {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

type Answer = { status?: number; body?: string; error?: string; ms: number };
type Report = { post: Answer; get: Answer };

// The client runs in a worker thread: while the server blocks the main thread, the worker keeps its own clock and its
// own sockets, so it measures how long the server really took and whether a concurrent request got through.
const CLIENT = `
const { parentPort, workerData } = require('node:worker_threads');
const http = require('node:http');

function send(method, path, headers, payload) {
  const started = Date.now();
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: workerData.port, method, path, headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body, ms: Date.now() - started }));
    });
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ error: error.code || error.message, ms: Date.now() - started }));
    req.end(payload);
  });
}

const payload = 'a' + '[b]'.repeat(330000) + '=1';
const post = send('POST', '/v1/wallet/register/begin', {
  'content-type': 'application/x-www-form-urlencoded',
  'content-length': Buffer.byteLength(payload),
}, payload);
const get = new Promise((resolve) => setTimeout(resolve, 300)).then(() => send('GET', '/v1/wallet/health', {}));
Promise.all([post, get]).then(([post, get]) => parentPort.postMessage({ post, get }));
`;

function runClient(port: number): Promise<Report> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(CLIENT, { eval: true, workerData: { port } });
    worker.once('message', (report: Report) => {
      void worker.terminate();
      resolve(report);
    });
    worker.once('error', reject);
  });
}

describe('HTTP pipeline with a deeply nested form body', () => {
  let app: INestApplication;
  let port: number;

  beforeAll(async () => {
    app = await NestFactory.create(ProbeModule, { bodyParser: false, logger: false });
    configureWalletApp(app, 'prd', undefined);
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  it('does not parse the form body and keeps answering a concurrent request', async () => {
    const { post, get } = await runClient(port);

    // The form body is not parsed: the route sees an empty body, and the answer comes at once.
    expect(post.error).toBeUndefined();
    expect(post.status).toBe(201);
    expect(JSON.parse(post.body as string)).toEqual({ keys: [] });
    expect(post.ms).toBeLessThan(1000);

    // A request sent 300 ms later is not held up behind the form body.
    expect(get.error).toBeUndefined();
    expect(get.status).toBe(200);
    expect(JSON.parse(get.body as string)).toEqual({ ok: true });
    expect(get.ms).toBeLessThan(1000);
  }, 30_000);
});
