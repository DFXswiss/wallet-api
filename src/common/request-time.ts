import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

const logger = new Logger('RequestTime');

/** What a route emits on its response once it handed the first event of a stream to the transport. */
export const STREAM_OPENED = 'streamOpened';

/** What a long poll emits on its response, with the milliseconds of each pause it waited on purpose. */
export const REQUEST_WAITED = 'requestWaited';

/**
 * What a long poll emits on its response when a pause begins that it will report with `REQUEST_WAITED`, with the
 * longest the pause can last in milliseconds.
 */
export const REQUEST_WAITING = 'requestWaiting';

/**
 * Logs one line per request when its response closes: the time from the request line and headers received to the last
 * byte of the answer handed to the transport (docs/response-time-rule.md, section 2). It names the route by its pattern
 * (`GET /v1/wallet/history/{id}/receipt`), never by the path of the request, so the line carries nothing the client
 * sent but the method; `unmatched` is a request no route took (a CORS preflight, a refused body, an unknown path).
 *
 * `aborted`: the connection closed before the last byte. `stream`: the time an event stream stayed open, whoever closed
 * it, which is no answer time. Such a stream has a line before that one, `opened`: the time to its first event.
 * `waited`: the time a long poll paused on purpose (`REQUEST_WAITED`), which is no part of what the rule measures
 * (docs/response-time-rule.md, section 2); the line's time leaves it out, and it follows at the end of the line. A pause
 * that still runs when the line is written (`REQUEST_WAITING`, the client went during it) counts up to that moment, at
 * most as long as it can last.
 */
export function recordRequestTime(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  let endedAt: bigint | undefined;
  let waitedMs = 0;
  let waitingSince: bigint | undefined;
  let waitingMaxMs = 0;
  const log = (at: bigint, end: string) => {
    if (waitingSince !== undefined) {
      // Never past the end the pause can have: what follows it is the request's own time.
      waitedMs += Math.min(Number(at - waitingSince) / 1e6, waitingMaxMs);
      waitingSince = undefined;
    }
    const duration = Number(at - startedAt) / 1e6 - waitedMs;
    // Express also takes a pattern or a list as a path; an error thrown here would end the process.
    const path: unknown = req.route?.path;
    const route = typeof path === 'string' ? path.replace(/:(\w+)/g, '{$1}') : 'unmatched';
    const waited = waitedMs > 0 ? ` waited ${waitedMs.toFixed(3)}ms` : '';
    logger.log(
      `response-time ${new Date().toISOString()} ${duration.toFixed(3)}ms ${res.statusCode} ${req.method} ${route}${end}${waited}`,
    );
  };
  res.on(REQUEST_WAITING, (maxMs: number) => {
    waitingSince = process.hrtime.bigint();
    waitingMaxMs = maxMs;
  });
  let closed = false;
  res.on(REQUEST_WAITED, (ms: number) => {
    // A pause that ends after the line was written was counted there up to that moment.
    if (!closed) {
      waitingSince = undefined;
      waitedMs += ms;
    }
  });
  res.once(STREAM_OPENED, () => log(process.hrtime.bigint(), ' opened'));
  res.once('finish', () => {
    endedAt = process.hrtime.bigint();
  });
  res.once('close', () => {
    closed = true;
    // `writeHead` keeps its headers readable only when one was set before it; Express sets `X-Powered-By`.
    const isStream = String(res.getHeader('content-type')).startsWith('text/event-stream');
    log(endedAt ?? process.hrtime.bigint(), isStream ? ' stream' : endedAt === undefined ? ' aborted' : '');
  });
  next();
}
