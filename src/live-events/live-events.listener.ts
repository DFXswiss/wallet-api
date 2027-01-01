import { randomUUID } from 'node:crypto';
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
  /** An attempt to connect (the connection and its `LISTEN`), and a `resync`, without an answer within this time failed. */
  connectTimeoutMs: number;
  /** A ping on the listening connection this often, so a half-open connection is noticed. */
  pingMs: number;
  /** A ping without an answer within this time counts as a lost connection. */
  pingTimeoutMs: number;
  /**
   * The ping is a notification the listener sends to itself and has to receive, instead of a `SELECT 1`: so a connection
   * that answers statements and delivers no notification is noticed too.
   */
  pingByNotification: boolean;
};

export const DEFAULT_LIVE_LISTEN_OPTIONS: LiveListenOptions = {
  minBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  connectTimeoutMs: 10_000,
  pingMs: 30_000,
  pingTimeoutMs: 10_000,
  pingByNotification: false,
};

/** The payloads of the pings by notification; every process that listens gets them, and none delivers them. */
const ECHO_PREFIX = 'ping:';

/** One attempt to connect: its connection once it has one, and why it ended without listening. */
type Attempt = { connection?: LiveConnection; ended?: Error };

/** The answer of `work`, or an error once it took longer than `ms`. */
async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a listener listens to, and how its log lines name it. */
export type LiveListenSubject = { channel: string; name: string };

const LIVE_EVENTS_SUBJECT: LiveListenSubject = { channel: LIVE_EVENTS_CHANNEL, name: 'live events' };

/**
 * One `LISTEN` connection of the process for one channel: by default `wallet_account_changed` for the live account
 * events; the waiting `GET /v1/wallet/spark/send/:id` have one of their own (`SparkSendEvents`). It hands every payload
 * to `deliver`. A lost connection is opened again with backoff; a connection that answers no ping (every `pingMs`, at
 * most `pingTimeoutMs`) counts as lost, so a half-open one is noticed too. An attempt to connect that has no answer
 * within `connectTimeoutMs`, be it the connection or its `LISTEN`, is given up like one that failed: its connection is
 * given back, also one that arrives later, and the next attempt follows with the same backoff. `stop` gives back the
 * connection of a running attempt as well. Notifications sent while none listened are lost, so after every connect, also the first, `resync` runs. The live events streams answer it with
 * `ready` (the client reloads everything): a stream may have opened while the listener was still connecting. A `resync`
 * that fails or has no answer within `connectTimeoutMs` counts as a lost connection, so it runs again after the next connect.
 */
export class LiveEventsListener {
  private connection: LiveConnection | undefined;
  /** The attempt to connect that runs now. */
  private attempt: Attempt | undefined;
  /** The payload of this listener's own pings, and what takes its arrival. */
  private readonly echo = `${ECHO_PREFIX}${randomUUID()}`;
  private echoed: (() => void) | undefined;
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
    const reason = new Error(`${this.subject.name} listener stopped`);
    this.endAttempt(reason);
    const connection = this.connection;
    this.connection = undefined;
    connection?.release(reason);
  }

  private async connect(): Promise<void> {
    const attempt: Attempt = {};
    this.attempt = attempt;
    let connection: LiveConnection;
    try {
      connection = await within(this.listen(attempt), this.options.connectTimeoutMs, 'no answer in time');
    } catch (error) {
      if (attempt.ended) {
        return;
      }
      this.endAttempt(error as Error);
      this.log.warn(
        `${this.subject.name} listener could not ${attempt.connection ? 'listen' : 'connect'}: ${String(error)}`,
      );
      this.schedule();
      return;
    }
    if (attempt.ended) {
      return;
    }
    this.attempt = undefined;
    this.connection = connection;
    this.log.log(`${this.subject.name} listener connected`);
    this.startPing(connection);
    try {
      await within(Promise.resolve(this.resync()), this.options.connectTimeoutMs, 'resync timed out');
      this.backoffMs = this.options.minBackoffMs;
    } catch (error) {
      this.lost(connection, error as Error);
    }
  }

  /** Opens the connection of an attempt and listens on it; one that arrives after the attempt ended is given back. */
  private async listen(attempt: Attempt): Promise<LiveConnection> {
    const connection = await this.source.open();
    if (attempt.ended) {
      connection.release(attempt.ended);
      throw attempt.ended;
    }
    attempt.connection = connection;
    const { client } = connection;
    client.on('error', (error) => this.lost(connection, error));
    client.on('end', () => this.lost(connection, new Error('connection ended')));
    client.on('notification', ({ channel, payload }) => {
      if (this.connection !== connection || channel !== this.subject.channel) {
        return;
      }
      if (payload === this.echo) {
        this.echoed?.();
      } else if (!payload?.startsWith(ECHO_PREFIX)) {
        this.deliver(payload);
      }
    });
    await client.query(`LISTEN "${this.subject.channel}"`);
    return connection;
  }

  /** Ends the running attempt to connect, if any, and gives its connection back, also while its `LISTEN` runs. */
  private endAttempt(error: Error): void {
    const attempt = this.attempt;
    this.attempt = undefined;
    if (attempt) {
      attempt.ended = error;
      attempt.connection?.release(error);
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
      within(this.ping(connection.client), this.options.pingTimeoutMs, 'ping timed out')
        .catch((error: Error) => this.lost(connection, error))
        .finally(() => {
          busy = false;
        });
    }, this.options.pingMs);
    this.pingTimer.unref();
  }

  private ping(client: ListenClient): Promise<unknown> {
    if (!this.options.pingByNotification) {
      return client.query('SELECT 1');
    }
    const echoed = new Promise<void>((resolve) => (this.echoed = resolve));
    return Promise.all([client.query(`SELECT pg_notify('${this.subject.channel}', '${this.echo}')`), echoed]);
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
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.connect();
    }, delay);
    this.timer.unref();
  }
}
