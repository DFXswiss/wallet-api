import { Client } from 'pg';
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

export type ListenOptions = { minBackoffMs: number; maxBackoffMs: number };

export const DEFAULT_LISTEN_OPTIONS: ListenOptions = { minBackoffMs: 1_000, maxBackoffMs: 30_000 };

const CHANNEL_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

export type NotificationHandler = (payload: string | undefined) => void;

/** Ends a client; a client that never connected or is gone already may refuse, which changes nothing. */
async function close(client: ListenClient): Promise<void> {
  await client.end().catch(() => undefined);
}

/**
 * Wakes jobs when wallet-api writes a request (docs/sync-migration-plan.md, 2.1): one database connection that
 * `LISTEN`s on the registered channels and hands each `NOTIFY` payload to the channel's handlers. A lost connection is
 * opened again with backoff. Notifications sent while no connection listened are lost, so after every connect each
 * handler runs once without a payload; the jobs also poll, so a lost notification only delays.
 */
export class DatabaseListener {
  private readonly handlers = new Map<string, NotificationHandler[]>();
  private client: ListenClient | undefined;
  private stopped = true;
  private backoffMs: number;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly url: string,
    private readonly log: SyncLogger,
    private readonly metrics: SyncMetrics,
    private readonly options: ListenOptions = DEFAULT_LISTEN_OPTIONS,
    private readonly createClient: ListenClientFactory = pgListenClient,
  ) {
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
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    const client = this.client;
    this.client = undefined;
    if (client) {
      await close(client);
    }
  }

  private async connect(): Promise<void> {
    const client = this.createClient(this.url);
    client.on('error', (error) => this.lost(client, error));
    client.on('end', () => this.lost(client));
    client.on('notification', (message) => this.deliver(message.channel, message.payload));
    try {
      await client.connect();
      for (const channel of this.handlers.keys()) {
        await client.query(`LISTEN "${channel}"`);
      }
    } catch (error) {
      this.log.warn('database listener connect failed', { error });
      await close(client);
      this.schedule();
      return;
    }
    if (this.stopped) {
      await close(client);
      return;
    }
    this.client = client;
    this.backoffMs = this.options.minBackoffMs;
    this.metrics.set('wallet_sync_database_listening', 'The LISTEN connection is up (1) or down (0).', {}, 1);
    this.log.info('database listener connected', { channels: [...this.handlers.keys()] });
    for (const channel of this.handlers.keys()) {
      this.deliver(channel, undefined);
    }
  }

  private lost(client: ListenClient, error?: Error): void {
    if (this.client !== client) {
      return;
    }
    this.client = undefined;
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
      void this.connect();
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
