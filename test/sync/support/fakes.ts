import { EventEmitter } from 'node:events';
import type { Queryable } from '../../../src/sync/database';
import type { ListenClient } from '../../../src/sync/database-listener';

/** A `pg` client for the database listener: records its statements; the test emits its events. */
export class FakeListenClient extends EventEmitter implements ListenClient {
  readonly queries: string[] = [];
  connected = false;
  ended = false;
  failConnect: Error | undefined;
  failQuery: Error | undefined;
  failEnd: Error | undefined;
  /** The time of the database, for a listener that asks for it once its channels listen. */
  time = '0';

  async connect(): Promise<void> {
    if (this.failConnect) {
      throw this.failConnect;
    }
    this.connected = true;
  }

  async query(sql: string): Promise<unknown> {
    if (this.failQuery) {
      throw this.failQuery;
    }
    this.queries.push(sql);
    return { rows: [{ time: this.time }] };
  }

  async end(): Promise<void> {
    this.ended = true;
    if (this.failEnd) {
      throw this.failEnd;
    }
  }
}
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
