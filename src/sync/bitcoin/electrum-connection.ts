import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { ChainIdentity, ElectrumEndpoint } from './bitcoin-config';
import { parseHeader } from './chain-data';
import {
  Connector,
  ElectrumClient,
  ElectrumDisconnectedError,
  ElectrumError,
  ElectrumTimeoutError,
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
   * answers nobody waits for. `role` names the connection.
   */
  onTimeout?(method: string, params: readonly unknown[], role: ElectrumRole): void;
  /**
   * The server confirmed further subscriptions: how many this connection (`connects`, the number of the connect) has
   * now. Called after every group.
   */
  onSubscribed?(connects: number, subscribed: number): void;
};

/**
 * What a connection carries: the tip, fees, broadcasts, and the control request (`chain`), the confirmed addresses
 * with their subscriptions (`addresses`), the reads of addresses on probation, without subscriptions (`probe`), or the
 * lowest fee rate the node relays (`relayFee`).
 */
export type ElectrumRole = 'chain' | 'addresses' | 'probe' | 'relayFee';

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
 * How many subscriptions of one `subscribe`, or of the resubscription after a connect, go to the server together, as one
 * JSON-RPC batch; the next group is sent when the previous one is answered. electrs 0.12 answers what has reached it and
 * returns to its main loop, where it indexes new blocks, syncs its mempool, checks every subscribed address again, and
 * handles a stop signal: each group costs one such round (about 0.45 s on Production), whatever its size, so one
 * subscription per group costs 100,000 addresses as many rounds. A batch of subscriptions is one line and one round, and
 * electrs works on its addresses in parallel. The bound of the group is the history: a subscription reads the whole
 * history of its address, and electrs serves nobody else until the group is done. One address took 0.34 s on
 * Production, its share of the round included; even if all of that were work electrs did one address after the other, 50
 * take 17 s, within the request timeout of 30 s of this group and of a request of another connection that waits behind
 * it. An address whose history takes longer makes its group time out and is then sent alone (`alone`).
 */
export const SUBSCRIPTIONS_AT_ONCE = 50;

/**
 * How many groups one stage sends: the resubscription of a connect sends one stage, and each pass of the address job
 * one more, so that a pass reads the newly requested addresses between two stages (about 5 s each).
 */
export const GROUPS_PER_STAGE = 10;

/** A stop check that never stops. */
const NEVER = (): boolean => false;

export const CLIENT_NAME = 'wallet-sync';
export const PROTOCOL_VERSION = '1.4';

/**
 * An Electrum connection of a blockchain (docs/sync-migration-plan.md, 2.2): `server.version`, the genesis header of
 * the configured network (a server of another chain is never used), then `server.ping` as keep-alive. On a lost
 * connection it reconnects with exponential backoff, subscribes the first stage of the wanted scripthashes again
 * (`GROUPS_PER_STAGE`), and hands each status hash to `onStatus`, so the caller can compare it with the stored one. What
 * is wanted beyond that stage stays not subscribed until the caller, which sees the new connection in `connects`,
 * subscribes it. A scripthash counts as subscribed only once the server answered its subscription on the current
 * connection. A subscription the server refuses fails only its scripthash (`onSubscribeFailed`, no longer wanted), and
 * the connection stays. One sent alone that it does not answer in time fails its scripthash the same way, but the
 * timeout closes the connection: the subscriptions still open on it count as lost (`subscribe` throws), and the next
 * connect subscribes the wanted ones again, without that one. A group of several that it does not answer in time names
 * no scripthash: all of the group count as lost, stay wanted, and are sent alone from then on (`alone`), before any
 * other at the next connect, so the slow one fails then and the others are subscribed. The backoff starts again from its
 * minimum once a connect has resubscribed without losing the connection.
 */
export class ElectrumConnection {
  private client: ElectrumClient | undefined;
  private connecting = false;
  private resubscribingNow = false;
  private stopped = true;
  private backoffMs: number;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private connectCount = 0;
  /** Every scripthash to watch. */
  private readonly wanted = new Set<string>();
  /**
   * The wanted scripthashes whose group timed out: each is sent alone, for as long as it is wanted. Putting them back
   * into groups after an answer could have two slow groups time out in turns, one per connect, without end.
   */
  private readonly alone = new Set<string>();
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

  /** The number of the current (or last) connection: how many connects succeeded so far. */
  get connects(): number {
    return this.connectCount;
  }

  /**
   * Whether a connect is still subscribing its stage of the wanted scripthashes again. electrs serves all its
   * connections in one queue, so a request of another connection sent now may wait behind the group open at the server
   * while its timer already runs.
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

  /** Every scripthash this connection keeps (subscribed now, or to be subscribed again). */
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
   * server refused, or did not answer in time when it was sent alone, goes to `onSubscribeFailed` and is not wanted any
   * more. Throws when the connection was lost meanwhile, also by the timeout of a group: the scripthashes it took stay
   * wanted. Sends one group at a time (`SUBSCRIPTIONS_AT_ONCE`) and no further one once `stop` answers true (checked
   * before each): the scripthashes not sent stay wanted but are not subscribed. The next connect (its first stage) or a
   * later call subscribes what is wanted and not subscribed.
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
    this.alone.delete(scripthash);
    this.subscriptions.delete(scripthash);
    this.reportSubscriptions();
  }

  /**
   * Stops watching the scripthashes (`unwatch`), and asks the server to stop sending their notifications
   * (`blockchain.scripthash.unsubscribe`, protocol 1.4.2). Its answer is not needed: a server without the method keeps
   * notifying until the next reconnect, and the sync ignores scripthashes it does not watch. Sends one unsubscription at
   * a time and no further one once `stop` answers true (checked before each): the scripthashes
   * not sent are unwatched all the same, like a server without the method.
   */
  async unsubscribe(scripthashes: readonly string[], stop: () => boolean = NEVER): Promise<void> {
    scripthashes.forEach((scripthash) => this.unwatch(scripthash));
    const client = this.client;
    if (!client) {
      return;
    }
    for (const scripthash of scripthashes) {
      if (stop()) {
        return;
      }
      await client.request('blockchain.scripthash.unsubscribe', [scripthash]).catch(() => undefined);
    }
  }

  /**
   * Subscribes in groups (`SUBSCRIPTIONS_AT_ONCE`) until `stop` answers true, first each scripthash that goes alone;
   * only the confirmed scripthashes count as subscribed. A failure of the connection is counted as `lost`, and so is
   * the timeout of a group of several, whose scripthashes go alone from then on; any other failure belongs to its
   * scripthash, which is no longer watched.
   */
  private async subscribeOn(
    client: ElectrumClient,
    scripthashes: readonly string[],
    stop: () => boolean = NEVER,
  ): Promise<{ statuses: Map<string, string | null>; lost: number }> {
    const statuses = new Map<string, string | null>();
    let lost = 0;
    const groups = scripthashes.filter((scripthash) => this.alone.has(scripthash)).map((scripthash) => [scripthash]);
    const together = scripthashes.filter((scripthash) => !this.alone.has(scripthash));
    for (let start = 0; start < together.length; start += SUBSCRIPTIONS_AT_ONCE) {
      groups.push(together.slice(start, start + SUBSCRIPTIONS_AT_ONCE));
    }
    for (const group of groups) {
      if (stop()) {
        break;
      }
      const answers = await this.subscribeGroup(client, group);
      const before = this.subscriptions.size;
      group.forEach((scripthash, index) => {
        const answer = answers[index];
        if (!(answer instanceof ElectrumError)) {
          this.subscriptions.add(scripthash);
          statuses.set(scripthash, answer ?? null);
        } else if (answer instanceof ElectrumDisconnectedError) {
          lost++;
        } else if (answer instanceof ElectrumTimeoutError && group.length > 1) {
          this.alone.add(scripthash);
          lost++;
        } else {
          this.unwatch(scripthash);
          this.log.warn('Electrum subscription failed', { blockchain: this.blockchain, error: answer });
          this.handlers.onSubscribeFailed(scripthash, answer);
        }
      });
      this.reportSubscriptions();
      if (this.subscriptions.size > before) {
        this.handlers.onSubscribed?.(this.connectCount, this.subscriptions.size);
      }
    }
    return { statuses, lost };
  }

  /** Sends one group; answers per scripthash its status hash or why it is not subscribed. Never throws. */
  private async subscribeGroup(
    client: ElectrumClient,
    group: readonly string[],
  ): Promise<(string | null | ElectrumError)[]> {
    const method = 'blockchain.scripthash.subscribe';
    try {
      return group.length === 1
        ? [await client.request<string | null>(method, group)]
        : await client.requestBatch<string | null>(
            method,
            group.map((scripthash) => [scripthash]),
          );
    } catch (error) {
      if (error instanceof ElectrumTimeoutError && group.length > 1) {
        this.log.warn('Electrum subscriptions timed out together, sent alone from now on', {
          blockchain: this.blockchain,
          scripthashes: group.length,
        });
      }
      // The client rejects with an `ElectrumError` only.
      return group.map(() => error as ElectrumError);
    }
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
      opened.on('timeout', (method: string, params: readonly unknown[]) =>
        this.handlers.onTimeout?.(method, params, this.role),
      );
      await opened.request('server.version', [CLIENT_NAME, PROTOCOL_VERSION]);
      await this.checkIdentity(opened);
      const header = await opened.request<{ height: number; hex: string }>('blockchain.headers.subscribe');
      if (this.stopped) {
        opened.close();
        return;
      }
      this.subscriptions.clear();
      this.client = opened;
      this.connectCount++;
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
        // One stage, and before it the scripthashes of a group that timed out, each alone: their slow one is found
        // before the others are subscribed, so its timeout costs none of them a further subscription.
        let left = GROUPS_PER_STAGE + Math.min(this.alone.size, SUBSCRIPTIONS_AT_ONCE);
        ({ statuses } = await this.subscribeOn(opened, [...this.wanted], () => left-- <= 0));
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
