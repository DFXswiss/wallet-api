import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

const logger = new Logger('RequestTime');

/** What a route emits on its response once it handed the first event of a stream to the transport. */
export const STREAM_OPENED = 'streamOpened';

/**
 * Logs one line per request when its response closes: the time from the request line and headers received to the last
 * byte of the answer handed to the transport (docs/100-ms-rule.md, section 2). It names the route by its pattern
 * (`GET /v1/wallet/history/{id}/receipt`), never by the path of the request, so the line carries nothing the client
 * sent but the method; `unmatched` is a request no route took (a CORS preflight, a refused body, an unknown path).
 *
 * `aborted`: the connection closed before the last byte. `stream`: the time an event stream stayed open, whoever closed
 * it, which is no answer time. Such a stream has a line before that one, `opened`: the time to its first event.
 */
export function recordRequestTime(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  let endedAt: bigint | undefined;
  const log = (at: bigint, end: string) => {
    const duration = Number(at - startedAt) / 1e6;
    // Express also takes a pattern or a list as a path; an error thrown here would end the process.
    const path: unknown = req.route?.path;
    const route = typeof path === 'string' ? path.replace(/:(\w+)/g, '{$1}') : 'unmatched';
    logger.log(
      `response-time ${new Date().toISOString()} ${duration.toFixed(3)}ms ${res.statusCode} ${req.method} ${route}${end}`,
    );
  };
  res.once(STREAM_OPENED, () => log(process.hrtime.bigint(), ' opened'));
  res.once('finish', () => {
    endedAt = process.hrtime.bigint();
  });
  res.once('close', () => {
    // `writeHead` keeps its headers readable only when one was set before it; Express sets `X-Powered-By`.
    const isStream = String(res.getHeader('content-type')).startsWith('text/event-stream');
    log(endedAt ?? process.hrtime.bigint(), isStream ? ' stream' : endedAt === undefined ? ' aborted' : '');
  });
  next();
}
