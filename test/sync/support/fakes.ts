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
  ReadStatus,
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

  /** Whether a request to the URL is under way: its note is there and not given up yet. */
  private isUnderWay(request: string): boolean {
    const askedAt = this.rows.get(request)?.askedAt ?? null;
    return askedAt !== null && this.now() - Number(askedAt.split('#')[0]) < SOURCE_REQUEST_MS;
  }

  async begin(url: URL): Promise<RequestClaim> {
    const request = requestKey(url);
    this.begun.push(url.toString());
    // The note of a request that is under way stays: this one has none of its own.
    const begunAt = new Date(this.now());
    if (this.isUnderWay(request)) {
      return { request, askedAt: null, recorded: true, begunAt };
    }
    this.claims += 1;
    const askedAt = `${this.now()}#${this.claims}`;
    this.rows.set(request, { askedAt, answeredAt: this.rows.get(request)?.answeredAt ?? null });
    return { request, askedAt, recorded: true, begunAt };
  }

  async beginFresh(url: URL): Promise<RequestClaim | null> {
    const request = requestKey(url);
    const answeredAt = this.rows.get(request)?.answeredAt ?? null;
    const isCached = answeredAt !== null && this.now() - answeredAt < SOURCE_CACHE_MS;
    return isCached || this.isUnderWay(request) ? null : this.begin(url);
  }

  async answered({ request, askedAt }: RequestClaim, cache: ReadStatus): Promise<Date | null> {
    const row = this.rows.get(request);
    const at = this.now();
    const noted = row?.answeredAt ?? null;
    const note = row?.askedAt === askedAt ? null : (row?.askedAt ?? null);
    // A hit notes no answer, and is read when the cache was filled; a fill that is not noted has no time.
    this.rows.set(request, { askedAt: note, answeredAt: cache === 'fresh' ? at : noted });
    if (cache === 'fresh') {
      return new Date(at);
    }
    return noted !== null && at - noted < SOURCE_CACHE_MS ? new Date(noted) : null;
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
