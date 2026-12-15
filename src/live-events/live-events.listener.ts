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

/**
 * Takes one connection of the database connection the service already has (TypeORM's Postgres pool): the endpoint
 * reaches nothing but its own database (docs/architecture-rule.md), and no client of its own is opened. The connection
 * leaves the pool for as long as it listens.
 */
export function poolConnectionSource(source: DataSource): LiveConnectionSource {
  return {
    async open() {
      const driver = source.driver as unknown as MasterConnectionDriver;
      const [client, release] = await driver.obtainMasterConnection();
      return { client, release: (error) => release(error) };
    },
  };
}

export type LiveListenOptions = { minBackoffMs: number; maxBackoffMs: number };

export const DEFAULT_LIVE_LISTEN_OPTIONS: LiveListenOptions = { minBackoffMs: 1_000, maxBackoffMs: 30_000 };

/**
 * The one `LISTEN wallet_account_changed` connection of the process. It hands every payload to `deliver`. A lost
 * connection is opened again with backoff; notifications sent while none listened are lost, so after every connect but
 * the first `resync` runs, and the streams answer it with `ready` (the client reloads everything).
 */
export class LiveEventsListener {
  private connection: LiveConnection | undefined;
  private stopped = true;
  private connectedBefore = false;
  private backoffMs: number;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly source: LiveConnectionSource,
    private readonly deliver: (payload: string | undefined) => void,
    private readonly resync: () => void,
    private readonly options: LiveListenOptions = DEFAULT_LIVE_LISTEN_OPTIONS,
    private readonly log: Pick<Logger, 'log' | 'warn'> = new Logger('LiveEvents'),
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
    const connection = this.connection;
    this.connection = undefined;
    connection?.release(new Error('live events listener stopped'));
  }

  private async connect(): Promise<void> {
    let connection: LiveConnection;
    try {
      connection = await this.source.open();
    } catch (error) {
      this.log.warn(`live events listener could not connect: ${String(error)}`);
      this.schedule();
      return;
    }
    const { client } = connection;
    client.on('error', (error) => this.lost(connection, error));
    client.on('end', () => this.lost(connection, new Error('connection ended')));
    client.on('notification', (message) => {
      if (this.connection === connection && message.channel === LIVE_EVENTS_CHANNEL) {
        this.deliver(message.payload);
      }
    });
    try {
      await client.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    } catch (error) {
      this.log.warn(`live events listener could not listen: ${String(error)}`);
      connection.release(error as Error);
      this.schedule();
      return;
    }
    if (this.stopped) {
      connection.release(new Error('live events listener stopped'));
      return;
    }
    this.connection = connection;
    this.backoffMs = this.options.minBackoffMs;
    this.log.log('live events listener connected');
    if (this.connectedBefore) {
      this.resync();
    }
    this.connectedBefore = true;
  }

  private lost(connection: LiveConnection, error: Error): void {
    if (this.connection !== connection) {
      return;
    }
    this.connection = undefined;
    this.log.warn(`live events listener lost: ${error.message}`);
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
