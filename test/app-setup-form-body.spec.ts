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

type Answer = { status?: number; body?: string; error?: string };
type Report = { post: Answer; get: Answer };

// The client runs in a worker thread: while the server blocks the main thread, the worker keeps its own sockets, so it
// sees whether a concurrent request got through. No request has a deadline of its own; a server that never answers
// ends the test by its timeout.
//
// Each request uses a keep-alive connection of its own. The server answers the form body without reading it; on a
// keep-alive connection Node then reads and discards the rest of the body. With "Connection: close" Node closes the
// socket right after the answer while the client may still be writing the body, the unread data turns the close into a
// reset, and depending on timing the client gets EPIPE instead of the answer.
const CLIENT = `
const { parentPort, workerData } = require('node:worker_threads');
const http = require('node:http');

const agents = [];

function send(method, path, headers, payload) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: workerData.port, method, path, headers, agent }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', (error) => resolve({ error: error.code || error.message }));
    req.end(payload);
  });
}

const payload = 'a' + '[b]'.repeat(330000) + '=1';
const post = send('POST', '/v1/wallet/register/begin', {
  'content-type': 'application/x-www-form-urlencoded',
  'content-length': Buffer.byteLength(payload),
}, payload);
const get = new Promise((resolve) => setTimeout(resolve, 300)).then(() => send('GET', '/v1/wallet/health', {}));
Promise.all([post, get]).then(([post, get]) => {
  agents.forEach((agent) => agent.destroy());
  parentPort.postMessage({ post, get });
});
`;

/** The client workers still running: a test that timed out leaves its worker, which the teardown ends. */
const workers = new Set<Worker>();

function runClient(port: number): Promise<Report> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(CLIENT, { eval: true, workerData: { port } });
    workers.add(worker);
    worker.once('exit', () => workers.delete(worker));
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
    // A worker whose request was never answered still holds its socket; ended first, it lets the server close.
    await Promise.all([...workers].map((worker) => worker.terminate()));
    await app.close();
  });

  it('does not parse the form body and keeps answering a concurrent request', async () => {
    const { post, get } = await runClient(port);

    // The form body is not parsed: the route sees an empty body. No time is part of this test (A38: a test never judges
    // a time; the measurement of the response times does).
    expect(post.error).toBeUndefined();
    expect(post.status).toBe(201);
    expect(JSON.parse(post.body as string)).toEqual({ keys: [] });

    // A request sent 300 ms later is answered as well, with nothing parsed that could hold it up.
    expect(get.error).toBeUndefined();
    expect(get.status).toBe(200);
    expect(JSON.parse(get.body as string)).toEqual({ ok: true });
  }, 30_000);
});
