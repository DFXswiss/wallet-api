import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { LIVE_EVENTS_CHANNEL } from './live-events.channel';

/** The part of a `pg` client the listener uses: the pooled client of TypeORM's own connection pool. */
export type ListenClient = {
  query(sql: string): Promise<unknown>;
  on(event: 'notification', listener: (message: { channel: string; payload?: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
};

/** A connection held for `LISTEN`; `release` gives it back with an error, so the pool closes it instead of reusing it. */
export type LiveConnection = { client: ListenClient; release(error: Error): void };

/** Where the listener takes its connection from (TypeORM's pool in the service, a fake in the tests). */
export abstract class LiveConnectionSource {
  abstract open(): Promise<LiveConnection>;
}

type MasterConnectionDriver = {
  obtainMasterConnection(): Promise<[ListenClient, (error?: Error) => void]>;
};

/** The socket of a `pg` client (`client.connection.stream`), where TCP keepalive is switched on. */
type PgSocketHolder = { connection?: { stream?: { setKeepAlive?(enable: boolean, initialDelayMs: number): unknown } } };

/** The idle time after which the operating system starts probing the `LISTEN` connection (TCP keepalive). */
export const LIVE_LISTEN_KEEPALIVE_MS = 10_000;

/**
 * Takes one connection of the database connection the service already has (TypeORM's Postgres pool): the endpoint
 * reaches nothing but its own database (docs/architecture-rule.md), and no client of its own is opened. The connection
 * leaves the pool for as long as it listens. TCP keepalive is switched on for its socket, so the operating system
 * notices a peer that went away; the listener's own ping (`LiveListenOptions.pingMs`) covers the rest.
 */
export function poolConnectionSource(source: DataSource): LiveConnectionSource {
  return {
    async open() {
      const driver = source.driver as unknown as MasterConnectionDriver;
      const [client, release] = await driver.obtainMasterConnection();
      (client as PgSocketHolder).connection?.stream?.setKeepAlive?.(true, LIVE_LISTEN_KEEPALIVE_MS);
      return { client, release: (error) => release(error) };
    },
  };
}

export type LiveListenOptions = {
  minBackoffMs: number;
  maxBackoffMs: number;
  /** A `SELECT 1` on the listening connection this often, so a half-open connection is noticed. */
  pingMs: number;
  /** A ping without an answer within this time counts as a lost connection. */
  pingTimeoutMs: number;
};

export const DEFAULT_LIVE_LISTEN_OPTIONS: LiveListenOptions = {
  minBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  pingMs: 30_000,
  pingTimeoutMs: 10_000,
};

/** What a listener listens to, and how its log lines name it. */
export type LiveListenSubject = { channel: string; name: string };

const LIVE_EVENTS_SUBJECT: LiveListenSubject = { channel: LIVE_EVENTS_CHANNEL, name: 'live events' };

/**
 * One `LISTEN` connection of the process for one channel: by default `wallet_account_changed` for the live account
 * events; the waiting `GET /v1/wallet/spark/send/:id` have one of their own (`SparkSendEvents`). It hands every payload
 * to `deliver`. A lost connection is opened again with backoff; a connection that answers no ping (`SELECT 1` every
 * `pingMs`, at most `pingTimeoutMs`) counts as lost, so a half-open one is noticed too. Notifications sent while none
 * listened are lost, so after every connect, also the first, `resync` runs. The live events streams answer it with
 * `ready` (the client reloads everything): a stream may have opened while the listener was still connecting. A `resync`
 * that fails counts as a lost connection, so it runs again after the next connect.
 */
export class LiveEventsListener {
  private connection: LiveConnection | undefined;
  private stopped = true;
  private backoffMs: number;
  private timer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly source: LiveConnectionSource,
    private readonly deliver: (payload: string | undefined) => void,
    private readonly resync: () => void | Promise<void>,
    private readonly options: LiveListenOptions = DEFAULT_LIVE_LISTEN_OPTIONS,
    private readonly log: Pick<Logger, 'log' | 'warn'> = new Logger('LiveEvents'),
    private readonly subject: LiveListenSubject = LIVE_EVENTS_SUBJECT,
  ) {
    this.backoffMs = options.minBackoffMs;
  }

  get listening(): boolean {
    return this.connection !== undefined;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stopPing();
    const connection = this.connection;
    this.connection = undefined;
    connection?.release(new Error(`${this.subject.name} listener stopped`));
  }

  private async connect(): Promise<void> {
    let connection: LiveConnection;
    try {
      connection = await this.source.open();
    } catch (error) {
      this.log.warn(`${this.subject.name} listener could not connect: ${String(error)}`);
      this.schedule();
      return;
    }
    const { client } = connection;
    client.on('error', (error) => this.lost(connection, error));
    client.on('end', () => this.lost(connection, new Error('connection ended')));
    client.on('notification', (message) => {
      if (this.connection === connection && message.channel === this.subject.channel) {
        this.deliver(message.payload);
      }
    });
    try {
      await client.query(`LISTEN "${this.subject.channel}"`);
    } catch (error) {
      this.log.warn(`${this.subject.name} listener could not listen: ${String(error)}`);
      connection.release(error as Error);
      this.schedule();
      return;
    }
    if (this.stopped) {
      connection.release(new Error(`${this.subject.name} listener stopped`));
      return;
    }
    this.connection = connection;
    this.log.log(`${this.subject.name} listener connected`);
    this.startPing(connection);
    try {
      await this.resync();
      this.backoffMs = this.options.minBackoffMs;
    } catch (error) {
      this.lost(connection, error as Error);
    }
  }

  private startPing(connection: LiveConnection): void {
    this.stopPing();
    let busy = false;
    this.pingTimer = setInterval(() => {
      if (busy || this.connection !== connection) {
        return;
      }
      busy = true;
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('ping timed out')), this.options.pingTimeoutMs);
      });
      const query = connection.client.query('SELECT 1');
      query.catch(() => undefined);
      Promise.race([query, deadline])
        .then(
          () => undefined,
          (error: Error) => this.lost(connection, error),
        )
        .finally(() => {
          clearTimeout(timeout);
          busy = false;
        });
    }, this.options.pingMs);
    this.pingTimer.unref();
  }

  private stopPing(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private lost(connection: LiveConnection, error: Error): void {
    if (this.connection !== connection) {
      return;
    }
    this.connection = undefined;
    this.stopPing();
    this.log.warn(`${this.subject.name} listener lost: ${error.message}`);
    connection.release(error);
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.timer) {
      return;
    }
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.connect();
    }, delay);
    this.timer.unref();
  }
}
