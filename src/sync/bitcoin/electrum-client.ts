import { EventEmitter } from 'node:events';
import { connect as netConnect } from 'node:net';
import type { ElectrumEndpoint } from './bitcoin-config';

/** The part of a socket the client uses. */
export interface ElectrumSocket {
  write(data: string): unknown;
  destroy(): void;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export type Connector = (endpoint: ElectrumEndpoint, timeoutMs: number) => Promise<ElectrumSocket>;

/** Opens the TCP connection to the Electrum server (electrs speaks plain TCP; it runs in DFX's own network). */
export const socketConnector: Connector = (endpoint, timeoutMs) => connectWith(netConnect, endpoint, timeoutMs);

export function connectWith(
  open: typeof netConnect,
  endpoint: ElectrumEndpoint,
  timeoutMs: number,
): Promise<ElectrumSocket> {
  return new Promise((resolve, reject) => {
    const socket = open({ host: endpoint.host, port: endpoint.port, timeout: timeoutMs }, () => done());
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    const timeout = () => fail(new Error('Electrum connect timed out'));
    const done = () => {
      socket.off('error', fail);
      socket.off('timeout', timeout);
      socket.setTimeout(0);
      socket.setKeepAlive(true, 30_000);
      resolve(socket);
    };
    socket.once('error', fail);
    socket.once('timeout', timeout);
  });
}

export class ElectrumError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'ElectrumError';
  }
}

/**
 * A request that failed because the connection is gone (closed, or not connected), not because of what it asked. A
 * timeout or an error answer of the server is an `ElectrumError` only: it belongs to the request that caused it.
 */
export class ElectrumDisconnectedError extends ElectrumError {
  constructor(message: string) {
    super(message);
    this.name = 'ElectrumDisconnectedError';
  }
}

/** A request the server did not answer within the request timeout; it closed the connection. */
export class ElectrumTimeoutError extends ElectrumError {
  constructor(method: string) {
    super(`Electrum ${method} timed out`);
    this.name = 'ElectrumTimeoutError';
  }
}

/** Longest line the client accepts; a longer answer closes the connection. */
export const MAX_LINE_BYTES = 64 * 1024 * 1024;

type Pending = {
  method: string;
  /** The parameters of the request; of a batch, those of all its calls in a row. */
  params: readonly unknown[];
  /** Only of a batch: the ids of its calls, in their order. It is kept in `pending` under the first one. */
  ids?: readonly number[];
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
};

type Answer = { id?: unknown; result?: unknown; error?: unknown; method?: unknown; params?: unknown };

/** The error of an answer, or its result. */
function outcome({ error, result }: Answer): unknown {
  if (error === undefined || error === null) {
    return result;
  }
  const { message, code } = error as { message?: unknown; code?: unknown };
  return new ElectrumError(
    typeof message === 'string' ? message : 'Electrum error',
    typeof code === 'number' ? code : undefined,
  );
}

/**
 * One Electrum connection (protocol 1.4): newline-delimited JSON-RPC. Answers resolve their request; notifications
 * (`blockchain.scripthash.subscribe`, `blockchain.headers.subscribe`) are emitted as `notification`. A request that
 * times out is emitted as `timeout` (method, params) before it fails, and closes the connection, since an Electrum
 * server answers in order and a silent one is broken; its time is
 * counted from its turn, when every request before it is answered. A batch (`requestBatch`) is one request in all of
 * this: one line, one turn, one timer, one timeout. On close
 * every open request fails and `close` is emitted once.
 */
export class ElectrumClient extends EventEmitter {
  private buffer = '';
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly socket: ElectrumSocket,
    private readonly requestTimeoutMs: number,
  ) {
    super();
    socket.on('data', (chunk) => this.receive(chunk.toString()));
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    if (this.closed) {
      return Promise.reject(new ElectrumDisconnectedError('Electrum connection closed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, params, resolve: resolve as (value: unknown) => void, reject });
      this.socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      this.startHeadTimer();
    });
  }

  /**
   * One JSON-RPC batch: a call of `method` per entry of `calls` (its parameters, at least one entry), sent as one line
   * and answered by the server as one line. Answers per call, in their order, its result or the `ElectrumError` the
   * server gave for it. Fails as a whole on a timeout and when the connection closes: which call was slow is not known.
   */
  requestBatch<T>(method: string, calls: readonly (readonly unknown[])[]): Promise<(T | ElectrumError)[]> {
    if (this.closed) {
      return Promise.reject(new ElectrumDisconnectedError('Electrum connection closed'));
    }
    const ids = calls.map(() => this.nextId++);
    return new Promise((resolve, reject) => {
      this.pending.set(ids[0], {
        method,
        params: calls.flat(),
        ids,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      const batch = calls.map((params, index) => ({ jsonrpc: '2.0', id: ids[index], method, params }));
      this.socket.write(`${JSON.stringify(batch)}\n`);
      this.startHeadTimer();
    });
  }

  /**
   * An Electrum server answers a connection in order, so only the oldest open request is the one the server works on:
   * its timer starts at its turn, and a request is never blamed for the time of the ones before it.
   */
  private startHeadTimer(): void {
    const head = this.pending.entries().next();
    if (head.done || head.value[1].timer) {
      return;
    }
    const [id, pending] = head.value;
    pending.timer = setTimeout(() => {
      this.pending.delete(id);
      // Before the request fails: also a timeout whose caller ignores the answer (a ping, an unsubscribe) is reported.
      this.emit('timeout', pending.method, pending.params);
      pending.reject(new ElectrumTimeoutError(pending.method));
      this.close();
    }, this.requestTimeoutMs);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.socket.destroy();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new ElectrumDisconnectedError('Electrum connection closed'));
      this.pending.delete(id);
    }
    this.emit('close');
  }

  private receive(text: string): void {
    this.buffer += text;
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.close();
      return;
    }
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        this.handle(line);
      }
      newline = this.buffer.indexOf('\n');
    }
  }

  private handle(line: string): void {
    let message: Answer | Answer[];
    try {
      message = JSON.parse(line);
    } catch {
      this.close();
      return;
    }
    if (Array.isArray(message)) {
      this.handleBatch(message);
      return;
    }
    if (typeof message.method === 'string') {
      this.emit('notification', message.method, Array.isArray(message.params) ? message.params : []);
      return;
    }
    const pending = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
    if (!pending || pending.ids) {
      return;
    }
    this.answered(message.id as number, pending);
    const result = outcome(message);
    if (result instanceof ElectrumError) {
      pending.reject(result);
      return;
    }
    pending.resolve(result);
  }

  /** The answers of a batch, matched by their ids (the server may give them in any order). */
  private handleBatch(answers: readonly Answer[]): void {
    const byId = new Map(answers.map((answer) => [answer?.id, answer]));
    const pending = [...this.pending.values()].find((request) => request.ids?.some((id) => byId.has(id)));
    if (!pending) {
      return;
    }
    const ids = pending.ids as readonly number[];
    this.answered(ids[0], pending);
    pending.resolve(
      ids.map((id) => {
        const answer = byId.get(id);
        return answer ? outcome(answer) : new ElectrumError('Electrum gave no answer to a call of a batch');
      }),
    );
  }

  /** A request is answered: its timer ends, and the next one has its turn. */
  private answered(id: number, pending: Pending): void {
    this.pending.delete(id);
    clearTimeout(pending.timer);
    this.startHeadTimer();
  }
}
