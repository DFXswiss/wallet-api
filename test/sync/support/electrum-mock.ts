import { AddressInfo, Server, Socket, createServer } from 'node:net';
import { parseHeader } from '../../../src/sync/bitcoin/chain-data';

type Handler = (params: unknown[], socket: Socket) => unknown;

/** The genesis header the mock serves by default, and its hash. */
export const MOCK_GENESIS_HEX = '00'.repeat(80);
export const MOCK_GENESIS_HASH = parseHeader(MOCK_GENESIS_HEX).hash;

/**
 * An Electrum server for tests: newline-delimited JSON-RPC over TCP on 127.0.0.1. Methods answer from `handlers`;
 * `notify` sends a notification to every client that subscribed the scripthash; `dropAll` cuts every connection.
 */
export class ElectrumMock {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  readonly subscribers = new Map<string, Set<Socket>>();
  readonly calls: { method: string; params: unknown[] }[] = [];
  /** Methods that get no answer at all (for timeouts). */
  readonly silent = new Set<string>();
  connections = 0;
  tip = { height: 100, hex: '00'.repeat(80) };
  handlers: Record<string, Handler> = {
    'server.version': () => ['mock', '1.4'],
    'server.ping': () => null,
    'blockchain.block.header': () => MOCK_GENESIS_HEX,
    'blockchain.headers.subscribe': () => this.tip,
    'blockchain.scripthash.subscribe': ([hash], socket) => {
      const set = this.subscribers.get(hash as string) ?? new Set<Socket>();
      set.add(socket);
      this.subscribers.set(hash as string, set);
      return this.statuses.get(hash as string) ?? null;
    },
  };
  readonly statuses = new Map<string, string | null>();

  constructor() {
    this.server = createServer((socket) => {
      this.connections++;
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => undefined);
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          this.handle(line, socket);
          newline = buffer.indexOf('\n');
        }
      });
    });
  }

  /**
   * Serves every connection in one queue, like electrs 0.12, which answers the requests of all its connections one
   * after the other and finishes a request even when its connection is gone.
   */
  serial = false;

  /**
   * Answers in order per connection, like electrs: a handler may answer with a promise (a slow request), and every
   * later request of the same connection waits for it. Other connections are held up only when `serial` is set.
   */
  private handle(line: string, socket: Socket): void {
    const { id, method, params } = JSON.parse(line) as { id: number; method: string; params: unknown[] };
    this.calls.push({ method, params });
    if (this.silent.has(method)) {
      return;
    }
    const key = this.serial ? this : socket;
    const previous = this.queues.get(key);
    const run = () => this.answer(id, method, params, socket);
    const next = previous ? previous.then(run) : run();
    if (next) {
      this.queues.set(key, next);
      void next.then(() => {
        if (this.queues.get(key) === next) {
          this.queues.delete(key);
        }
      });
    }
  }

  private readonly queues = new Map<Socket | ElectrumMock, Promise<unknown>>();

  /** Whether a slow answer is still open, also one whose connection is gone. */
  get busy(): boolean {
    return this.queues.size > 0;
  }

  /** Writes the answer; answers a promise while a handler's promise is still open. */
  private answer(id: number, method: string, params: unknown[], socket: Socket): Promise<void> | undefined {
    const write = (body: Record<string, unknown>) => {
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
      }
    };
    const fail = (error: unknown) => write({ error: { code: 1, message: (error as Error).message } });
    const handler = this.handlers[method];
    if (!handler) {
      write({ error: { code: -32601, message: `unknown ${method}` } });
      return undefined;
    }
    let result: unknown;
    try {
      result = handler(params, socket);
    } catch (error) {
      fail(error);
      return undefined;
    }
    if (result instanceof Promise) {
      return result.then((value) => write({ result: value }), fail);
    }
    write({ result });
    return undefined;
  }

  async listen(port = 0): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  /** Sends a raw line to every client. */
  broadcast(line: string): void {
    this.sockets.forEach((socket) => socket.write(line));
  }

  notify(scripthash: string, status: string | null): void {
    this.statuses.set(scripthash, status);
    const line = `${JSON.stringify({ jsonrpc: '2.0', method: 'blockchain.scripthash.subscribe', params: [scripthash, status] })}\n`;
    this.subscribers.get(scripthash)?.forEach((socket) => socket.write(line));
  }

  newTip(height: number, hex: string): void {
    this.tip = { height, hex };
    this.broadcast(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'blockchain.headers.subscribe', params: [this.tip] })}\n`,
    );
  }

  dropAll(): void {
    this.subscribers.clear();
    this.sockets.forEach((socket) => socket.destroy());
  }

  get openConnections(): number {
    return this.sockets.size;
  }

  async close(): Promise<void> {
    this.dropAll();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
