import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { ChainIdentity, ElectrumEndpoint } from './bitcoin-config';
import { parseHeader } from './chain-data';
import {
  Connector,
  ElectrumClient,
  ElectrumDisconnectedError,
  ElectrumError,
  socketConnector,
} from './electrum-client';

export type ElectrumHandlers = {
  /** The status hash of a scripthash: from a (re)subscription or a notification. */
  onStatus(scripthash: string, status: string | null): void;
  /** The newest header the server knows, at connect and on every new block. */
  onHeader(height: number, hex: string): void;
  /**
   * A scripthash whose subscription the server refused or did not answer in time (not one lost with the connection). It
   * is no longer watched, on this connection or after a reconnect, until `subscribe` names it again.
   */
  onSubscribeFailed(scripthash: string, error: Error): void;
  /**
   * A request of this connection that the server did not answer in time (it closed the connection), before its caller
   * learns of it: every request, also the handshake of a connect, a resubscription, a ping, and an unsubscribe, whose
   * answers nobody waits for.
   */
  onTimeout?(method: string, params: readonly unknown[]): void;
};

/**
 * What a connection carries: the tip, fees, broadcasts, and the control request (`chain`), the confirmed addresses
 * with their subscriptions (`addresses`), or the reads of addresses on probation, without subscriptions (`probe`).
 */
export type ElectrumRole = 'chain' | 'addresses' | 'probe';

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

/**
 * How many subscriptions (or unsubscriptions) of one `subscribe`, `unsubscribe`, or resubscription after a connect are
 * open at the server at once: one, the next is sent when the previous one is answered. electrs 0.12 takes every request
 * that has reached it so far, from all connections, as one batch and answers all of them before it returns to its main
 * loop, where it indexes new blocks, syncs its mempool, and handles a stop signal. A subscription reads the whole history
 * of its address, seconds for a long one, so many sent at once would block electrs for all of them together. The sync
 * starts no batch subscription and no expiry while a connection resubscribes (`resubscribing`).
 */
export const SUBSCRIPTIONS_AT_ONCE = 1;

/** A stop check that never stops: a reconnect resubscribes every wanted scripthash. */
const NEVER = (): boolean => false;

export const CLIENT_NAME = 'wallet-sync';
export const PROTOCOL_VERSION = '1.4';

/**
 * An Electrum connection of a blockchain (docs/sync-migration-plan.md, 2.2): `server.version`, the genesis header of
 * the configured network (a server of another chain is never used), then `server.ping` as keep-alive. On a lost
 * connection it reconnects with exponential backoff, subscribes every wanted scripthash again, and hands each status
 * hash to `onStatus`, so the caller can compare it with the stored one. A scripthash counts as subscribed only once the
 * server answered its subscription on the current connection. A subscription the server refuses fails only its
 * scripthash (`onSubscribeFailed`, no longer wanted), and the connection stays. One it does not answer in time fails its
 * scripthash the same way, but the timeout closes the connection: the subscriptions still open on it count as lost
 * (`subscribe` throws), and the next connect subscribes every wanted scripthash again, without that one. The backoff
 * starts again from its minimum once a connect has resubscribed without losing the connection.
 */
export class ElectrumConnection {
  private client: ElectrumClient | undefined;
  private connecting = false;
  private resubscribingNow = false;
  private stopped = true;
  private backoffMs: number;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  /** Every scripthash to watch, subscribed again after each connect. */
  private readonly wanted = new Set<string>();
  /** The scripthashes the server confirmed on the current connection. */
  private readonly subscriptions = new Set<string>();
  /** The newest header of the server, `undefined` before the first connect. */
  tip: { height: number; hex: string } | undefined;
  /** The chain this connection accepts a server of. */
  private readonly identity: ChainIdentity;

  constructor(
    private readonly blockchain: string,
    private readonly endpoint: ElectrumEndpoint,
    /**
     * The identity of the configured network, checked on every connect: the hash of its genesis block, or the genesis
     * hash with the checkpoint of a chain that shares its genesis block (`ChainIdentity`).
     */
    identity: string | ChainIdentity,
    private readonly handlers: ElectrumHandlers,
    private readonly log: SyncLogger,
    private readonly metrics: SyncMetrics,
    private readonly options: ElectrumConnectionOptions = DEFAULT_ELECTRUM_OPTIONS,
    private readonly connector: Connector = socketConnector,
    private readonly role: ElectrumRole = 'chain',
  ) {
    this.backoffMs = options.minBackoffMs;
    this.identity = typeof identity === 'string' ? { genesisHash: identity } : identity;
  }

  get connected(): boolean {
    return this.client !== undefined;
  }

  /**
   * Whether a connect is still subscribing every wanted scripthash again (one at a time, `SUBSCRIPTIONS_AT_ONCE`).
   * electrs serves all its connections in one queue, so a request of another connection sent now may wait behind the
   * subscription open at the server while its timer already runs.
   */
  get resubscribing(): boolean {
    return this.resubscribingNow;
  }

  get subscribed(): number {
    return this.subscriptions.size;
  }

  isSubscribed(scripthash: string): boolean {
    return this.subscriptions.has(scripthash);
  }

  /** Every scripthash this connection keeps (subscribed now, or again at the next connect). */
  watched(): string[] {
    return [...this.wanted];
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
      return Promise.reject(new ElectrumDisconnectedError(`${this.blockchain} Electrum not connected`));
    }
    return this.client.request<T>(method, params);
  }

  /**
   * Subscribes the scripthashes (wanted for every later reconnect) and answers the status hashes of those the server
   * confirmed. While there is no connection it only keeps them; the next connect subscribes them. A scripthash the
   * server refused or did not answer in time goes to `onSubscribeFailed` and is not wanted any more. Throws when the
   * connection was lost meanwhile: the scripthashes it took stay wanted and are subscribed on the next connect. Sends one
   * subscription at a time (`SUBSCRIPTIONS_AT_ONCE`) and no further one once `stop` answers true (checked before each):
   * the scripthashes not sent stay wanted but are not subscribed, and the next connect or a later call subscribes them.
   */
  async subscribe(scripthashes: readonly string[], stop: () => boolean = NEVER): Promise<Map<string, string | null>> {
    scripthashes.forEach((scripthash) => this.wanted.add(scripthash));
    const client = this.client;
    if (!client) {
      return new Map();
    }
    const { statuses, lost } = await this.subscribeOn(client, scripthashes, stop);
    if (lost > 0) {
      throw new ElectrumDisconnectedError(
        `${lost} of ${scripthashes.length} scripthash subscriptions lost with the connection`,
      );
    }
    return statuses;
  }

  /** Stops watching a scripthash: no longer counted as subscribed, and not subscribed again after a reconnect. */
  unwatch(scripthash: string): void {
    this.wanted.delete(scripthash);
    this.subscriptions.delete(scripthash);
    this.reportSubscriptions();
  }

  /**
   * Stops watching the scripthashes (`unwatch`), and asks the server to stop sending their notifications
   * (`blockchain.scripthash.unsubscribe`, protocol 1.4.2). Its answer is not needed: a server without the method keeps
   * notifying until the next reconnect, and the sync ignores scripthashes it does not watch. Sends one unsubscription at
   * a time (`SUBSCRIPTIONS_AT_ONCE`) and no further one once `stop` answers true (checked before each): the scripthashes
   * not sent are unwatched all the same, like a server without the method.
   */
  async unsubscribe(scripthashes: readonly string[], stop: () => boolean = NEVER): Promise<void> {
    scripthashes.forEach((scripthash) => this.unwatch(scripthash));
    const client = this.client;
    if (!client) {
      return;
    }
    for (let start = 0; start < scripthashes.length && !stop(); start += SUBSCRIPTIONS_AT_ONCE) {
      const batch = scripthashes.slice(start, start + SUBSCRIPTIONS_AT_ONCE);
      await Promise.allSettled(
        batch.map((scripthash) => client.request('blockchain.scripthash.unsubscribe', [scripthash])),
      );
    }
  }

  /**
   * Subscribes one at a time (`SUBSCRIPTIONS_AT_ONCE`) until `stop` answers true; only the confirmed scripthashes count
   * as subscribed. A failure of
   * the connection is counted as `lost`; any other failure belongs to its scripthash, which is no longer watched.
   */
  private async subscribeOn(
    client: ElectrumClient,
    scripthashes: readonly string[],
    stop: () => boolean = NEVER,
  ): Promise<{ statuses: Map<string, string | null>; lost: number }> {
    const statuses = new Map<string, string | null>();
    let lost = 0;
    for (let start = 0; start < scripthashes.length && !stop(); start += SUBSCRIPTIONS_AT_ONCE) {
      const batch = scripthashes.slice(start, start + SUBSCRIPTIONS_AT_ONCE);
      const answers = await Promise.allSettled(
        batch.map((scripthash) => client.request<string | null>('blockchain.scripthash.subscribe', [scripthash])),
      );
      batch.forEach((scripthash, index) => {
        const answer = answers[index];
        if (answer.status === 'fulfilled') {
          this.subscriptions.add(scripthash);
          statuses.set(scripthash, answer.value ?? null);
        } else if (answer.reason instanceof ElectrumDisconnectedError) {
          lost++;
        } else {
          this.unwatch(scripthash);
          this.log.warn('Electrum subscription failed', { blockchain: this.blockchain, error: answer.reason });
          this.handlers.onSubscribeFailed(scripthash, answer.reason);
        }
      });
    }
    this.reportSubscriptions();
    return { statuses, lost };
  }

  private reportSubscriptions(): void {
    this.metrics.set(
      'wallet_sync_electrum_subscriptions',
      'Scripthashes subscribed at the Electrum server.',
      this.labels,
      this.subscriptions.size,
    );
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
      opened.on('timeout', (method: string, params: readonly unknown[]) => this.handlers.onTimeout?.(method, params));
      await opened.request('server.version', [CLIENT_NAME, PROTOCOL_VERSION]);
      await this.checkIdentity(opened);
      const header = await opened.request<{ height: number; hex: string }>('blockchain.headers.subscribe');
      if (this.stopped) {
        opened.close();
        return;
      }
      this.subscriptions.clear();
      this.client = opened;
      this.header(header);
      this.metrics.set('wallet_sync_electrum_connected', 'Electrum connection is up (1) or down (0).', this.labels, 1);
      this.metrics.inc('wallet_sync_electrum_connects_total', 'Successful Electrum connects.', this.labels);
      this.log.info('Electrum connected', { blockchain: this.blockchain, subscriptions: this.wanted.size });
      this.pingTimer = setInterval(
        () => void opened.request('server.ping').catch(() => undefined),
        this.options.pingIntervalMs,
      ).unref();
      // A failed subscription fails its scripthash; a refusal keeps the connection, a timeout closes it (see below).
      this.resubscribingNow = true;
      let statuses: Map<string, string | null>;
      try {
        ({ statuses } = await this.subscribeOn(opened, [...this.wanted]));
      } finally {
        this.resubscribingNow = false;
      }
      statuses.forEach((status, scripthash) => this.handlers.onStatus(scripthash, status));
      if (this.client === opened) {
        // Lost during the resubscription (a timeout closes it), the backoff keeps growing: `closed` reconnects.
        this.backoffMs = this.options.minBackoffMs;
      }
    } catch (error) {
      // Only the handshake throws; the connection is not active yet.
      this.log.warn('Electrum connect failed', { blockchain: this.blockchain, error });
      client?.close();
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  /**
   * Refuses a server of another chain: the genesis header, then the header at the checkpoint where the chain has one.
   * A checkpoint the server cannot answer (above its tip, an error, or no answer in time) refuses the server as well:
   * the connect fails and is tried again with the backoff, and nothing is synced from it meanwhile.
   */
  private async checkIdentity(client: ElectrumClient): Promise<void> {
    const genesis = parseHeader(await client.request<string>('blockchain.block.header', [0])).hash;
    if (genesis !== this.identity.genesisHash) {
      throw new ElectrumError(`Electrum serves another chain than ${this.blockchain} (genesis ${genesis})`);
    }
    const checkpoint = this.identity.checkpoint;
    if (!checkpoint) {
      return;
    }
    let hash: string;
    try {
      hash = parseHeader(await client.request<string>('blockchain.block.header', [checkpoint.height])).hash;
    } catch (error) {
      throw new ElectrumError(
        `Electrum cannot show block ${checkpoint.height} of ${this.blockchain}: ${(error as Error).message}`,
      );
    }
    if (hash !== checkpoint.hash) {
      throw new ElectrumError(
        `Electrum serves another chain than ${this.blockchain} (block ${checkpoint.height} ${hash})`,
      );
    }
  }

  private get labels() {
    return { blockchain: this.blockchain, connection: this.role };
  }

  private closed(client: ElectrumClient): void {
    if (this.client !== client) {
      return;
    }
    this.client = undefined;
    this.subscriptions.clear();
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
