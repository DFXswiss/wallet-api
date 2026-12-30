import { Body, Controller, Get, INestApplication, Logger, Module, Param, Post, Res } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Response } from 'express';
import { request as httpRequest } from 'node:http';
import { AddressInfo } from 'node:net';
import { configureWalletApp } from '../src/app-setup';
import { REQUEST_WAITED, REQUEST_WAITING, STREAM_OPENED } from '../src/common/request-time';
import { pollUntil } from './support/poll';

const SLOW_MS = 60;
const WORK_MS = 7;

// The clock of the request-time record while a test controls it (`process.hrtime.bigint`), in nanoseconds.
const clock = { ns: 0n };
const advance = (ms: number) => {
  clock.ns += BigInt(ms * 1e6);
};
const SECRET = 'secret-4711';

// Sends the head at once and the last byte later: the time of a request ends with the second. `opened` runs before the
// timer starts, so at least SLOW_MS lie between what it records and the last byte, however slow the machine is.
function answerSlowly(res: Response, type: string, opened?: () => void): void {
  res.writeHead(200, { 'Content-Type': type });
  res.write('a');
  opened?.();
  setTimeout(() => res.end('b'), SLOW_MS);
}

@Controller('wallet/probe')
class ProbeController {
  @Get(':id/receipt')
  receipt(@Param('id') _id: string, @Res() res: Response): void {
    answerSlowly(res, 'text/plain');
  }

  @Get('events')
  events(@Res() res: Response): void {
    answerSlowly(res, 'text/event-stream; charset=utf-8');
  }

  @Get('open-events')
  openEvents(@Res() res: Response): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('a');
  }

  @Get('opened-events')
  openedEvents(@Res() res: Response): void {
    answerSlowly(res, 'text/event-stream', () => res.emit(STREAM_OPENED));
  }

  // A long poll on the controlled clock: two pauses on purpose, and WORK_MS of its own work before it answers.
  @Get('waited')
  waited(@Res() res: Response): void {
    for (let pause = 0; pause < 2; pause++) {
      advance(SLOW_MS);
      res.emit(REQUEST_WAITED, SLOW_MS);
    }
    advance(WORK_MS);
    res.end('a');
  }

  // A long poll on the controlled clock whose client leaves during its pause: WORK_MS of its own work, then a pause of
  // SLOW_MS that it reports only after the connection has closed. `max` is the longest the pause could last.
  @Get('waiting/:max')
  waiting(@Param('max') max: string, @Res() res: Response): void {
    advance(WORK_MS);
    res.emit(REQUEST_WAITING, Number(max));
    advance(SLOW_MS);
    res.on('close', () => res.emit(REQUEST_WAITED, 10 * SLOW_MS));
    res.writeHead(200);
    res.write('a');
  }

  @Get('hold')
  hold(@Res() res: Response): void {
    res.writeHead(200);
    res.write('a');
  }

  @Post()
  create(@Body() _body: unknown): { ok: boolean } {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

describe('the record of the request time', () => {
  let app: INestApplication;
  let lines: string[];

  beforeAll(async () => {
    app = await NestFactory.create(ProbeModule, { bodyParser: false, logger: false });
    configureWalletApp(app, 'prd', undefined);
    app.getHttpAdapter().get(/^\/pattern$/ as unknown as string, (_req: unknown, res: Response) => res.end());
    await app.listen(0, '127.0.0.1');
  });

  afterAll(() => app.close());

  beforeEach(() => {
    lines = [];
    jest.spyOn(Logger.prototype, 'log').mockImplementation((line: string) => void lines.push(line));
  });

  afterEach(() => jest.restoreAllMocks());

  function send(method: string, path: string, options: { body?: string; leave?: boolean } = {}): Promise<void> {
    const { port } = app.getHttpServer().address() as AddressInfo;
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': SECRET };
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
        res.on('error', () => undefined);
        res.on('close', resolve);
        if (options.leave) req.destroy();
        else res.resume();
      });
      req.on('error', reject);
      req.end(options.body);
    });
  }

  // The response closes on the server a moment after the client has the last byte. The wait has no deadline of its own
  // and ends with the test (test/support/poll.ts).
  async function records(count: number): Promise<{ ms: number; rest: string }[]> {
    await pollUntil(() => lines.length >= count);
    expect(lines).toHaveLength(count);
    return lines.map((line) => {
      expect(line).not.toContain(SECRET);
      const match = /^response-time \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z (\d+\.\d{3})ms (.+)$/.exec(line);
      return { ms: Number(match?.[1]), rest: match?.[2] ?? '' };
    });
  }

  const record = async () => (await records(1))[0];

  it('names the route by its pattern and ends with the last byte, not with the head', async () => {
    await send('GET', `/v1/wallet/probe/${SECRET}/receipt?q=${SECRET}`);

    const { ms, rest } = await record();
    expect(rest).toBe('200 GET /v1/wallet/probe/{id}/receipt');
    expect(ms).toBeGreaterThanOrEqual(SLOW_MS - 5);
  });

  it.each([
    ['ended by itself', 'events', false],
    ['its client left', 'open-events', true],
  ])('marks the time an event stream stayed open that %s', async (_what, path, leave) => {
    await send('GET', `/v1/wallet/probe/${path}`, { leave });

    expect((await record()).rest).toBe(`200 GET /v1/wallet/probe/${path} stream`);
  });

  it('records the time to the first event of a stream before the time it stayed open', async () => {
    await send('GET', '/v1/wallet/probe/opened-events');

    const [opened, closed] = await records(2);
    expect([opened.rest, closed.rest]).toEqual([
      '200 GET /v1/wallet/probe/opened-events opened',
      '200 GET /v1/wallet/probe/opened-events stream',
    ]);
    expect(closed.ms - opened.ms).toBeGreaterThanOrEqual(SLOW_MS - 5);
  });

  it('leaves the time a long poll waited on purpose out of its time and names it at the end', async () => {
    jest.spyOn(process.hrtime, 'bigint').mockImplementation(() => clock.ns);
    await send('GET', '/v1/wallet/probe/waited');

    const { ms, rest } = await record();
    expect(rest).toBe(`200 GET /v1/wallet/probe/waited waited ${(2 * SLOW_MS).toFixed(3)}ms`);
    // 2 × SLOW_MS + WORK_MS passed on the clock; the line logs only the work.
    expect(ms).toBe(WORK_MS);
  });

  it('leaves a pause that still runs when the client leaves out of its time, up to the close', async () => {
    jest.spyOn(process.hrtime, 'bigint').mockImplementation(() => clock.ns);
    await send('GET', `/v1/wallet/probe/waiting/${10 * SLOW_MS}`, { leave: true });

    const { ms, rest } = await record();
    // The pause reported after the close is not counted again.
    expect(rest).toBe(`200 GET /v1/wallet/probe/waiting/{max} aborted waited ${SLOW_MS.toFixed(3)}ms`);
    expect(ms).toBe(WORK_MS);
  });

  it('leaves out of an aborted line no more than the longest the running pause could last', async () => {
    jest.spyOn(process.hrtime, 'bigint').mockImplementation(() => clock.ns);
    // The pause could last 20 ms (its deadline); the client leaves SLOW_MS after it began.
    await send('GET', '/v1/wallet/probe/waiting/20', { leave: true });

    const { ms, rest } = await record();
    expect(rest).toBe('200 GET /v1/wallet/probe/waiting/{max} aborted waited 20.000ms');
    expect(ms).toBe(WORK_MS + SLOW_MS - 20);
  });

  it('marks a connection that closed before the last byte', async () => {
    await send('GET', '/v1/wallet/probe/hold', { leave: true });

    expect((await record()).rest).toBe('200 GET /v1/wallet/probe/hold aborted');
  });

  it.each([
    ['a body', 'POST', '/v1/wallet/probe', '{}', '201 POST /v1/wallet/probe'],
    ['a body the parser refuses', 'POST', '/v1/wallet/probe', '{', '400 POST unmatched'],
    ['a path no route takes', 'GET', `/v1/wallet/${SECRET}`, undefined, '404 GET unmatched'],
    ['a CORS preflight', 'OPTIONS', '/v1/wallet/probe', undefined, '204 OPTIONS unmatched'],
    ['a route whose path is a pattern', 'GET', '/pattern', undefined, '200 GET unmatched'],
    ['the API documentation', 'GET', '/v1/wallet/docs-json', undefined, '200 GET /v1/wallet/docs-json'],
  ])('records a request with %s', async (_what, method, path, body, expected) => {
    await send(method, path, { body });

    expect((await record()).rest).toBe(expected);
  });
});
