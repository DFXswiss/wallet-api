import { EventEmitter } from 'node:events';
import type { LiveEventAccounts } from '../../src/live-events/live-event-accounts';
import type { LiveConnection, LiveConnectionSource } from '../../src/live-events/live-events.listener';
import type { AssetRows, AssetStateStore } from '../../src/prices/asset-states';
import { pollUntil } from '../support/poll';

/** A `pg` client stand-in: `LISTEN` resolves (or fails), notifications and losses are emitted by the test. */
export class FakeListenClient extends EventEmitter {
  readonly queries: string[] = [];
  failQuery: Error | undefined;
  /** Leaves every query unanswered (a half-open connection). */
  hang = false;
  /** Answers statements but delivers no notification. */
  silent = false;

  query(sql: string): Promise<unknown> {
    this.queries.push(sql);
    if (this.hang) {
      return new Promise(() => undefined);
    }
    if (this.failQuery) {
      return Promise.reject(this.failQuery);
    }
    // Postgres hands a session its own notification before the answer of the statement ends.
    const [, channel, payload] = /^SELECT pg_notify\('([^']+)', '([^']+)'\)$/.exec(sql) ?? [];
    if (payload) {
      this.notify(payload, channel);
    }
    return Promise.resolve([]);
  }

  notify(payload: string | undefined, channel = 'wallet_account_changed'): void {
    if (!this.silent) {
      this.emit('notification', { channel, payload });
    }
  }
}

/** Hands out fake connections and records how each was released. */
export class FakeConnectionSource implements LiveConnectionSource {
  readonly clients: FakeListenClient[] = [];
  readonly released: (Error | undefined)[] = [];
  failures: Error[] = [];
  /** Changes each new connection before it is handed out. */
  prepare: (client: FakeListenClient) => void = () => undefined;
  /** Waits before handing a connection out, so a test can stop the listener meanwhile. */
  gate: Promise<void> | undefined;

  async open(): Promise<LiveConnection> {
    await this.gate;
    const failure = this.failures.shift();
    if (failure) {
      throw failure;
    }
    const client = new FakeListenClient();
    this.prepare(client);
    this.clients.push(client);
    return { client, release: (error) => this.released.push(error) };
  }

  get last(): FakeListenClient {
    return this.clients[this.clients.length - 1];
  }
}

/** The accounts of changed addresses where a test names no address: none. */
export const NO_ACCOUNTS = { having: async () => [] } as unknown as LiveEventAccounts;

/** The store of the asset prices with these rows; without any, time changes nothing. */
export const stateStore = (rows: AssetRows[] = []) =>
  ({ read: jest.fn(async () => rows) }) as unknown as AssetStateStore & { read: jest.Mock };

/** An asset with one price that was synced at `synced` and has just that source time. */
export function priced(asset: string, synced: number, { simulated = false, testValue = false } = {}): AssetRows {
  const time = new Date(synced);
  return {
    asset,
    listed: { priceAsset: asset, source: 'market', quoteAsset: null, testValue },
    quotes: [{ currency: 'chf', price: 1, sourceTime: time, syncedAt: time, simulated }],
    contract: null,
    series: [],
  };
}

/** Lets pending promise callbacks run. */
export async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** A reader of an SSE response: collects its text in the background. */
export type SseReader = {
  status: number;
  headers: Headers;
  text(): string;
  /**
   * Waits until the text satisfies the predicate or the stream ended; `until(() => false)` waits for the end. It has no
   * deadline of its own (A38: a test never fails for a time): a stream that never gets there ends the test by its jest
   * timeout.
   */
  until(predicate: (text: string) => boolean): Promise<string>;
  ended(): boolean;
  close(): void;
};

export async function openSse(url: string, token: string | undefined): Promise<SseReader> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: controller.signal,
  });
  let text = '';
  let done = false;
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader!.read();
        if (chunk.done) {
          break;
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
    } catch {
      // aborted by the test
    }
    done = true;
  })();
  return {
    status: response.status,
    headers: response.headers,
    text: () => text,
    ended: () => done,
    async until(predicate) {
      await pollUntil(() => predicate(text) || done);
      return text;
    },
    close: () => controller.abort(),
  };
}

/** The events of an SSE text, without comments. */
export function events(text: string): { event: string; data: unknown }[] {
  return text
    .split('\n\n')
    .filter((block) => block.startsWith('event: '))
    .map((block) => {
      const [eventLine, dataLine] = block.split('\n');
      return { event: eventLine.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) };
    });
}
