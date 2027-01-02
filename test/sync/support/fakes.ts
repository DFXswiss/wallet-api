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
import {
  RequestClaim,
  SOURCE_CACHE_MS,
  SOURCE_REQUEST_MS,
  SourceRequests,
  requestKey,
} from '../../../src/sync/prices/source-requests';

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

/**
 * The record of the requests to the price source in memory, by the clock `now`: the rules of `SourceRequestStore`
 * without a database, for the tests of the jobs. `clock` may stand for the clock of the database where a test lets it
 * differ from the clock of the jobs.
 */
export class MemoryRequests implements SourceRequests {
  private readonly rows = new Map<string, { askedAt: string | null; answeredAt: number | null }>();
  private claims = 0;
  /** The URL of every request that was begun, in order. */
  readonly begun: string[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  async begin(url: URL): Promise<RequestClaim> {
    const request = requestKey(url);
    this.claims += 1;
    const askedAt = `${this.now()}#${this.claims}`;
    this.rows.set(request, { askedAt, answeredAt: this.rows.get(request)?.answeredAt ?? null });
    this.begun.push(url.toString());
    return { request, askedAt };
  }

  async beginFresh(url: URL): Promise<RequestClaim | null> {
    const row = this.rows.get(requestKey(url));
    const isCached = row && row.answeredAt !== null && this.now() - row.answeredAt < SOURCE_CACHE_MS;
    const isUnderWay =
      row && row.askedAt !== null && this.now() - Number(row.askedAt.split('#')[0]) < SOURCE_REQUEST_MS;
    return isCached || isUnderWay ? null : this.begin(url);
  }

  async answered({ request, askedAt }: RequestClaim): Promise<Date> {
    const row = this.rows.get(request);
    const at = this.now();
    this.rows.set(request, { askedAt: row?.askedAt === askedAt ? null : (row?.askedAt ?? null), answeredAt: at });
    return new Date(at);
  }

  async failed({ request, askedAt }: RequestClaim): Promise<void> {
    const row = this.rows.get(request);
    if (row && row.askedAt === askedAt) {
      row.askedAt = null;
    }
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
