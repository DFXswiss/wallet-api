import { appendFileSync } from 'node:fs';
import type { LoggerService } from '@nestjs/common';

/**
 * The logger of an application a test starts: none, or, when RESPONSE_TIMES_FILE names a file
 * (scripts/response-times/measure.js), one that writes only the records of `src/common/request-time.ts` into it.
 */
export function responseTimeLogger(file = process.env.RESPONSE_TIMES_FILE): LoggerService | false {
  if (!file) {
    return false;
  }
  const ignore = () => undefined;
  return {
    log: (message: unknown, context?: unknown) => {
      if (context === 'RequestTime') {
        appendFileSync(file, `${String(message)}\n`);
      }
    },
    warn: ignore,
    error: ignore,
  };
}
