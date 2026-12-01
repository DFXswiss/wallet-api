import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { ElectrumEndpoint } from './bitcoin-config';
import { Connector, ElectrumClient, ElectrumError, socketConnector } from './electrum-client';

export type ElectrumHandlers = {
  /** The status hash of a scripthash: from a (re)subscription or a notification. */
  onStatus(scripthash: string, status: string | null): void;
  /** The newest header the server knows, at connect and on every new block. */
  onHeader(height: number, hex: string): void;
};

export type ElectrumConnectionOptions = {
  requestTimeoutMs: number;
  pingIntervalMs: number;
  minBackoffMs: number;
  maxBackoffMs: number;
};

export const DEFAULT_ELECTRUM_OPTIONS: ElectrumConnectionOptions = {
  requestTimeoutMs: 30_000,
  pingIntervalMs: 60_000,
  minBackoffMs: 1_000,
  maxBackoffMs: 60_000,
};

/** How many subscriptions are sent at once after a reconnect. */
export const RESUBSCRIBE_BATCH = 100;

export const CLIENT_NAME = 'wallet-sync';
export const PROTOCOL_VERSION = '1.4';

/**
 * The one Electrum connection of a blockchain (docs/sync-migration-plan.md, 2.2): `server.version`, then
 * `server.ping` as keep-alive; on a lost connection it reconnects with exponential backoff, subscribes every known
 * scripthash again, and hands each status hash to `onStatus`, so the caller can compare it with the stored one.
 */
export class ElectrumConnection {
  private client: ElectrumClient | undefined;
  private connecting = false;
  private stopped = true;
  private backoffMs: number;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private readonly subscriptions = new Set<string>();
  /** The newest header of the server, `undefined` before the first connect. */
  tip: { height: number; hex: string } | undefined;

  constructor(
    private readonly blockchain: string,
    private readonly endpoint: ElectrumEndpoint,
    private readonly handlers: ElectrumHandlers,
    private readonly log: SyncLogger,
    private readonly metrics: SyncMetrics,
    private readonly options: ElectrumConnectionOptions = DEFAULT_ELECTRUM_OPTIONS,
    private readonly connector: Connector = socketConnector,
  ) {
    this.backoffMs = options.minBackoffMs;
  }

  get connected(): boolean {
    return this.client !== undefined;
  }

  get subscribed(): number {
    return this.subscriptions.size;
  }

  isSubscribed(scripthash: string): boolean {
    return this.subscriptions.has(scripthash);
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const client = this.client;
    this.client = undefined;
    client?.close();
  }

  /** A request on the current connection; fails at once while there is none. */
  request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    if (!this.client) {
      return Promise.reject(new ElectrumError(`${this.blockchain} Electrum not connected`));
    }
    return this.client.request<T>(method, params);
  }

  /**
   * Subscribes the scripthashes (kept for every later reconnect) and answers their status hashes. While there is no
   * connection it only keeps them; the next connect subscribes them.
   */
  async subscribe(scripthashes: readonly string[]): Promise<Map<string, string | null>> {
    scripthashes.forEach((scripthash) => this.subscriptions.add(scripthash));
    this.metrics.set(
      'wallet_sync_electrum_subscriptions',
      'Scripthashes subscribed at the Electrum server.',
      { blockchain: this.blockchain },
      this.subscriptions.size,
    );
    const client = this.client;
    return client ? this.subscribeOn(client, scripthashes) : new Map();
  }

  private async subscribeOn(
    client: ElectrumClient,
    scripthashes: readonly string[],
  ): Promise<Map<string, string | null>> {
    const statuses = new Map<string, string | null>();
    for (let start = 0; start < scripthashes.length; start += RESUBSCRIBE_BATCH) {
      const batch = scripthashes.slice(start, start + RESUBSCRIBE_BATCH);
      const answers = await Promise.all(
        batch.map((scripthash) => client.request<string | null>('blockchain.scripthash.subscribe', [scripthash])),
      );
      batch.forEach((scripthash, index) => statuses.set(scripthash, answers[index] ?? null));
    }
    return statuses;
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting || this.client) {
      return;
    }
    this.connecting = true;
    let client: ElectrumClient | undefined;
    try {
      const socket = await this.connector(this.endpoint, this.options.requestTimeoutMs);
      client = new ElectrumClient(socket, this.options.requestTimeoutMs);
      const opened = client;
      opened.on('notification', (method: string, params: unknown[]) => this.notification(method, params));
      opened.on('close', () => this.closed(opened));
      await opened.request('server.version', [CLIENT_NAME, PROTOCOL_VERSION]);
      const header = await opened.request<{ height: number; hex: string }>('blockchain.headers.subscribe');
      if (this.stopped) {
        opened.close();
        return;
      }
      this.client = opened;
      this.header(header);
      this.backoffMs = this.options.minBackoffMs;
      this.metrics.set('wallet_sync_electrum_connected', 'Electrum connection is up (1) or down (0).', this.labels, 1);
      this.metrics.inc('wallet_sync_electrum_connects_total', 'Successful Electrum connects.', this.labels);
      this.log.info('Electrum connected', { blockchain: this.blockchain, subscriptions: this.subscriptions.size });
      this.pingTimer = setInterval(
        () => void opened.request('server.ping').catch(() => undefined),
        this.options.pingIntervalMs,
      ).unref();
      const statuses = await this.subscribeOn(opened, [...this.subscriptions]);
      statuses.forEach((status, scripthash) => this.handlers.onStatus(scripthash, status));
    } catch (error) {
      this.log.warn('Electrum connect failed', { blockchain: this.blockchain, error });
      // A failure after the handshake is a lost connection, and `closed` reconnects; before it, this does.
      if (!client || this.client !== client) {
        client?.close();
        this.scheduleReconnect();
      }
    } finally {
      this.connecting = false;
    }
  }

  private get labels() {
    return { blockchain: this.blockchain };
  }

  private closed(client: ElectrumClient): void {
    if (this.client !== client) {
      return;
    }
    this.client = undefined;
    clearInterval(this.pingTimer);
    this.metrics.set('wallet_sync_electrum_connected', 'Electrum connection is up (1) or down (0).', this.labels, 0);
    this.metrics.inc('wallet_sync_electrum_disconnects_total', 'Lost Electrum connections.', this.labels);
    this.log.warn('Electrum connection lost', { blockchain: this.blockchain });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay).unref();
  }

  private notification(method: string, params: unknown[]): void {
    if (method === 'blockchain.scripthash.subscribe' && typeof params[0] === 'string') {
      this.handlers.onStatus(params[0], typeof params[1] === 'string' ? params[1] : null);
    } else if (method === 'blockchain.headers.subscribe') {
      this.header(params[0] as { height: number; hex: string });
    }
  }

  private header(header: { height: number; hex: string } | undefined): void {
    if (!header || typeof header.height !== 'number' || typeof header.hex !== 'string') {
      return;
    }
    this.tip = { height: header.height, hex: header.hex };
    this.metrics.set(
      'wallet_sync_bitcoin_tip_height',
      'Newest block height by source.',
      { blockchain: this.blockchain, source: 'electrum' },
      header.height,
    );
    this.handlers.onHeader(header.height, header.hex);
  }
}
