import type { Queryable } from '../../../src/sync/database';
import type { LogFields, SyncLogger } from '../../../src/sync/logger';

export type Call = { sql: string; params: readonly unknown[] };

/** A Queryable that records every statement and answers from a handler. */
export class RecordingDb implements Queryable {
  readonly calls: Call[] = [];

  constructor(private readonly answer: (sql: string, params: readonly unknown[]) => unknown[] = () => []) {}

  async query<R>(sql: string, params: readonly unknown[] = []): Promise<R[]> {
    this.calls.push({ sql, params });
    return this.answer(sql, params) as R[];
  }
}

export class MemoryLogger implements SyncLogger {
  readonly entries: { level: string; message: string; fields: LogFields }[] = [];

  info(message: string, fields: LogFields = {}): void {
    this.entries.push({ level: 'info', message, fields });
  }

  warn(message: string, fields: LogFields = {}): void {
    this.entries.push({ level: 'warn', message, fields });
  }

  error(message: string, fields: LogFields = {}): void {
    this.entries.push({ level: 'error', message, fields });
  }

  messages(level?: string): string[] {
    return this.entries.filter((entry) => !level || entry.level === level).map((entry) => entry.message);
  }
}
