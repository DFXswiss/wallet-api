import { errorText } from './job-state.store';

export type LogFields = Record<string, unknown>;

export interface SyncLogger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

/** One JSON line per entry on stdout (info) or stderr (warn, error). Errors are reduced to their name and message. */
export class JsonLogger implements SyncLogger {
  constructor(
    private readonly write: (level: string, line: string) => void = (level, line) =>
      (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`),
    private readonly now: () => Date = () => new Date(),
  ) {}

  info(message: string, fields: LogFields = {}): void {
    this.entry('info', message, fields);
  }

  warn(message: string, fields: LogFields = {}): void {
    this.entry('warn', message, fields);
  }

  error(message: string, fields: LogFields = {}): void {
    this.entry('error', message, fields);
  }

  private entry(level: string, message: string, fields: LogFields): void {
    const clean = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [key, value instanceof Error ? errorText(value) : value]),
    );
    this.write(
      level,
      JSON.stringify({ time: this.now().toISOString(), level, service: 'wallet-sync', message, ...clean }),
    );
  }
}
