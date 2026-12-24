import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

const logger = new Logger('RequestTime');

/**
 * Logs one line per request when its response closes: the time from the request line and headers received to the last
 * byte of the answer handed to the transport (docs/100-ms-rule.md, section 2). It names the route by its pattern
 * (`GET /v1/wallet/history/{id}/receipt`), never by the path of the request, so the line carries nothing the client
 * sent but the method; `unmatched` is a request no route took (a CORS preflight, a refused body, an unknown path).
 *
 * `aborted`: the connection closed before the last byte. `stream`: the time an event stream stayed open, whoever closed
 * it, which is no answer time.
 */
export function recordRequestTime(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  let endedAt: bigint | undefined;
  res.once('finish', () => {
    endedAt = process.hrtime.bigint();
  });
  res.once('close', () => {
    const duration = Number((endedAt ?? process.hrtime.bigint()) - startedAt) / 1e6;
    // Express also takes a pattern or a list as a path; an error thrown here would end the process.
    const path: unknown = req.route?.path;
    const route = typeof path === 'string' ? path.replace(/:(\w+)/g, '{$1}') : 'unmatched';
    // `writeHead` keeps its headers readable only when one was set before it; Express sets `X-Powered-By`.
    const isStream = String(res.getHeader('content-type')).startsWith('text/event-stream');
    const end = isStream ? ' stream' : endedAt === undefined ? ' aborted' : '';
    logger.log(
      `response-time ${new Date().toISOString()} ${duration.toFixed(3)}ms ${res.statusCode} ${req.method} ${route}${end}`,
    );
  });
  next();
}
