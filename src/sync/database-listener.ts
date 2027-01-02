import { Client } from 'pg';
import { microsecondsOf } from '../database/microseconds';
import type { SyncLogger } from './logger';
import type { SyncMetrics } from './metrics';

/** The part of a `pg` client the listener uses. */
export type ListenClient = {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: 'notification', listener: (message: { channel: string; payload?: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
};

export type ListenClientFactory = (url: string) => ListenClient;

/** A connection of its own: `LISTEN` holds it for as long as the listener runs. */
export const pgListenClient: ListenClientFactory = (url) =>
  new Client({ connectionString: url, application_name: 'wallet-sync-listen' });

export type ListenOptions = {
  minBackoffMs: number;
  maxBackoffMs: number;
  /** A `SELECT 1` on the listening connection this often, so a half-open connection is noticed. */
  pingMs?: number;
  /** A ping, or a connect with its `LISTEN`s, without an answer within this time counts as a lost connection. */
  pingTimeoutMs?: number;
};

export const DEFAULT_LISTEN_OPTIONS: Required<ListenOptions> = {
  minBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  pingMs: 30_000,
  pingTimeoutMs: 10_000,
};

const CHANNEL_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/** Not the time of the transaction or the statement, but of the moment the database answers. */
const DATABASE_TIME = `SELECT ${microsecondsOf('clock_timestamp()')} AS "time"`;

/** A notification of the listening connection to itself (`caughtUp`), on a channel without a handler. */
const CATCH_UP = 'LISTEN "wallet_sync_caught_up"; NOTIFY "wallet_sync_caught_up"';

/**
 * Takes the payload of a notification, a text that may be empty; `undefined` comes only from the listener itself, after a
 * connect, so no sender of a `NOTIFY` can pass for one.
 */
export type NotificationHandler = (payload: string | undefined) => void;

/** Ends a client; a client that never connected or is gone already may refuse, which changes nothing. */
async function close(client: ListenClient): Promise<void> {
  await client.end().catch(() => undefined);
}

/** Fails once the time is over: on a half-open connection no answer and no error comes. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('the database did not answer in time')), ms).unref();
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wakes jobs when wallet-api writes a request (docs/sync-migration-plan.md, 2.1): one database connection that
 * `LISTEN`s on the registered channels and hands each `NOTIFY` payload to the channel's handlers. A lost connection is
 * logged and opened again with backoff; one that answers no ping (`SELECT 1` every `pingMs`, at most `pingTimeoutMs`)
 * counts as lost, so a half-open one is noticed too. Notifications sent while no connection listened are lost, so after
 * every connect each handler runs once without a payload; the jobs also poll, so a lost notification only delays.
 */
export class DatabaseListener {
  private readonly handlers = new Map<string, NotificationHandler[]>();
  private client: ListenClient | undefined;
  private stopped = true;
  private backoffMs: number;
  /** The connect under way, or the last one; it never fails. */
  private connecting: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private readonly options: Required<ListenOptions>;

  /**
   * Set before `start` by a module that has to know which requests may have come before the connection: called after
   * every connect, before the handlers run, with the time of the database (`microsecondsOf`). The `LISTEN` connection
   * itself reads it after its last `LISTEN`, so every notification of a later transaction reaches this connection.
   */
  onListening: ((time: string) => void) | undefined;

  constructor(
    private readonly url: string,
    private readonly log: SyncLogger,
    private readonly metrics: SyncMetrics,
    options: ListenOptions = DEFAULT_LISTEN_OPTIONS,
    private readonly createClient: ListenClientFactory = pgListenClient,
  ) {
    this.options = { ...DEFAULT_LISTEN_OPTIONS, ...options };
    this.backoffMs = options.minBackoffMs;
  }

  get listening(): boolean {
    return this.client !== undefined;
  }

  /** Registers a handler; only before `start`. */
  on(channel: string, handler: NotificationHandler): void {
    if (!CHANNEL_PATTERN.test(channel)) {
      throw new Error(`invalid notification channel ${channel}`);
    }
    this.handlers.set(channel, [...(this.handlers.get(channel) ?? []), handler]);
  }

  start(): void {
    if (this.handlers.size === 0) {
      return;
    }
    this.stopped = false;
    this.connecting = this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearInterval(this.pingTimer);
    const client = this.client;
    this.client = undefined;
    if (client) {
      await close(client);
    }
  }

  /**
   * Ends once every notification of a transaction whose changes were visible before the call has reached its handlers:
   * Postgres delivers the notifications in the order of the commits, and a connection its own one before the end of the
   * query that sent it. Waits for a connect under way, whose handlers then ran; ends at once while no connection listens,
   * and with the loss of one that does not answer.
   */
  async caughtUp(): Promise<void> {
    await this.connecting;
    const { client } = this;
    if (client) {
      try {
        await within(this.options.pingTimeoutMs, client.query(CATCH_UP));
      } catch (error) {
        this.lost(client, error as Error);
      }
    }
  }

  private async connect(): Promise<void> {
    const client = this.createClient(this.url);
    client.on('error', (error) => this.lost(client, error));
    client.on('end', () => this.lost(client));
    client.on('notification', (message) => this.deliver(message.channel, message.payload ?? ''));
    let tellTime: () => void;
    try {
      tellTime = await within(this.options.pingTimeoutMs, this.listen(client));
    } catch (error) {
      this.log.warn('database listener connect failed', { error });
      // Not awaited: a connection that does not answer may never end.
      void close(client);
      this.schedule();
      return;
    }
    if (this.stopped) {
      void close(client);
      return;
    }
    this.client = client;
    this.backoffMs = this.options.minBackoffMs;
    this.metrics.set('wallet_sync_database_listening', 'The LISTEN connection is up (1) or down (0).', {}, 1);
    this.log.info('database listener connected', { channels: [...this.handlers.keys()] });
    this.pingTimer = setInterval(() => void this.ping(client), this.options.pingMs).unref();
    tellTime();
    for (const channel of this.handlers.keys()) {
      this.deliver(channel, undefined);
    }
  }

  /** Answers what tells `onListening` the time at which every channel listened; nothing is asked while it is not set. */
  private async listen(client: ListenClient): Promise<() => void> {
    await client.connect();
    for (const channel of this.handlers.keys()) {
      await client.query(`LISTEN "${channel}"`);
    }
    const { onListening } = this;
    if (onListening === undefined) {
      return () => undefined;
    }
    const { rows } = (await client.query(DATABASE_TIME)) as { rows: { time: string }[] };
    if (rows.length === 0) {
      throw new Error('the database did not tell its time');
    }
    return () => onListening(rows[0].time);
  }

  private async ping(client: ListenClient): Promise<void> {
    try {
      await within(this.options.pingTimeoutMs, client.query('SELECT 1'));
    } catch (error) {
      this.lost(client, error as Error);
    }
  }

  private lost(client: ListenClient, error?: Error): void {
    if (this.client !== client) {
      return;
    }
    this.client = undefined;
    clearInterval(this.pingTimer);
    this.metrics.set('wallet_sync_database_listening', 'The LISTEN connection is up (1) or down (0).', {}, 0);
    this.log.warn('database listener lost', { error });
    void close(client);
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
      this.connecting = this.connect();
    }, delay).unref();
  }

  private deliver(channel: string, payload: string | undefined): void {
    for (const handler of this.handlers.get(channel) ?? []) {
      try {
        handler(payload);
      } catch (error) {
        this.log.warn('notification handler failed', { channel, error });
      }
    }
  }
}
