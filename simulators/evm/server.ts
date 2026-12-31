import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { EVM_NETWORKS, EVM_NETWORK_IDS, EvmNetworkId } from '../../src/evm/evm-networks';
import { ChainState, LostAnswer, NodeError, SimulatedChain, emptyState } from './chain';
import { registryTokens } from './registry';
import { answer, headerOf } from './rpc';
import { ServerSocket } from './socket';

const MAX_BODY_BYTES = 1024 * 1024;

type States = Record<EvmNetworkId, ChainState>;

export type SimulatorOptions = {
  /** The file that keeps the chains over a restart; without it they live in memory. */
  storage?: string;
  /** For tests: the clock stands still and blocks are mined by `chain(...).mine()`. */
  manual?: boolean;
  now?: () => number;
  /** For tests: every request is kept in `requests`. A hosted simulator runs for months and keeps none. */
  record?: boolean;
};

export type SimulatorRequest = {
  network: EvmNetworkId;
  method: string;
  params: any[];
  headers: IncomingMessage['headers'];
};

/** What a test lets the next request of a network get instead of its answer. */
export type Failure = 'noAnswer' | { status: number; body?: string };

const BIG = /^bigint:(\d+)$/;

const encode = (states: States): string =>
  JSON.stringify(states, (_key, value) => (typeof value === 'bigint' ? `bigint:${value}` : value));

const decode = (text: string): States =>
  JSON.parse(text, (_key, value) => {
    const match = typeof value === 'string' ? BIG.exec(value) : null;
    return match ? BigInt(match[1]) : value;
  });

/**
 * The EVM simulator (docs/evm-foundation.md, section 5): JSON-RPC over HTTP, one path per network
 * (`POST /<network id>`), without a key, and `GET /health`. A WebSocket on the same path takes `eth_subscribe` for
 * `newHeads`. It connects to nothing.
 */
export class EvmSimulator {
  /** Every request that reached a chain, with the option `record` alone. */
  readonly requests: SimulatorRequest[] = [];
  private readonly states: States;
  private readonly chains: Readonly<Record<EvmNetworkId, SimulatedChain>>;
  private readonly failures: { network: EvmNetworkId; failure: Failure }[] = [];
  private readonly server: Server;
  private readonly sockets = new Map<ServerSocket, EvmNetworkId>();
  /** Networks whose subscriptions stay open and say nothing. */
  private readonly silent = new Set<EvmNetworkId>();
  private subscriptions = 0;
  private saved = '';

  constructor(private readonly options: SimulatorOptions = {}) {
    this.states = this.load();
    this.chains = Object.fromEntries(
      EVM_NETWORK_IDS.map((id) => [
        id,
        new SimulatedChain(EVM_NETWORKS[id], this.states[id], options, () => this.save()),
      ]),
    ) as Record<EvmNetworkId, SimulatedChain>;
    this.server = createServer((request, response) => {
      // The socket: a request whose body was read is destroyed already, and destroying it again closes nothing.
      this.handle(request, response).catch(() => request.socket.destroy());
    });
    this.server.on('upgrade', (request, _socket, first) => this.connect(request, first));
  }

  chain(network: EvmNetworkId): SimulatedChain {
    return this.chains[network];
  }

  failNext(network: EvmNetworkId, failure: Failure): void {
    this.failures.push({ network, failure });
  }

  /** How many connections for subscriptions a network has. */
  connections(network: EvmNetworkId): number {
    return [...this.sockets.values()].filter((id) => id === network).length;
  }

  /** Breaks every connection for subscriptions of a network. */
  cut(network: EvmNetworkId): void {
    this.sockets.forEach((id, socket) => id === network && socket.destroy());
  }

  /** Lets the subscriptions of a network stay open without an event, or speak again. */
  silence(network: EvmNetworkId, silent: boolean): void {
    if (silent) {
      this.silent.add(network);
    } else {
      this.silent.delete(network);
    }
  }

  /** Puts the tokens of the registry on their chains, then listens and returns the port; 0 takes a free one. */
  async listen(port: number, host: string): Promise<number> {
    for (const { network, contract, decimals } of await registryTokens()) {
      this.chains[network].addToken(contract, decimals);
    }
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve((this.server.address() as { port: number }).port));
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
      // The server no longer counts these as its own.
      this.sockets.forEach((_network, socket) => socket.destroy());
    });
  }

  private connect(request: IncomingMessage, first: Buffer): void {
    const network = EVM_NETWORK_IDS.find((id) => `/${id}` === request.url);
    if (!network) {
      request.socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const chain = this.chains[network];
    const ends: (() => void)[] = [];
    const connected = new ServerSocket(
      request,
      first,
      ({ id, method, params }, socket) => {
        this.record({ network, method, params, headers: request.headers });
        if (method !== 'eth_subscribe' || params?.[0] !== 'newHeads') {
          const error = { code: -32601, message: 'only the subscription newHeads is available here' };
          socket.send({ jsonrpc: '2.0', id, error });
          return;
        }
        this.subscriptions += 1;
        const subscription = `0x${this.subscriptions.toString(16).padStart(32, '0')}`;
        socket.send({ jsonrpc: '2.0', id, result: subscription });
        ends.push(
          chain.onBlock((block) => {
            if (!this.silent.has(network)) {
              const event = { subscription, result: headerOf(chain, block) };
              socket.send({ jsonrpc: '2.0', method: 'eth_subscription', params: event });
            }
          }),
        );
      },
      () => {
        ends.forEach((end) => end());
        this.sockets.delete(connected);
      },
    );
    this.sockets.set(connected, network);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? '/').slice(1);
    if (request.method === 'GET' && path === 'health') {
      this.send(response, 200, { status: 'ok' });
      return;
    }
    const network = EVM_NETWORK_IDS.find((id) => id === path);
    if (request.method !== 'POST' || !network) {
      this.send(response, 404, { error: 'not found' });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        this.send(response, 413, { error: 'too large' });
        return;
      }
      chunks.push(chunk);
    }
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    this.record({ network, method, params, headers: request.headers });
    const at = this.failures.findIndex((entry) => entry.network === network);
    if (at >= 0) {
      const [{ failure }] = this.failures.splice(at, 1);
      if (failure === 'noAnswer') {
        request.socket.destroy();
      } else {
        response.writeHead(failure.status, { 'content-type': 'application/json' }).end(failure.body ?? '');
      }
      return;
    }
    try {
      const result = answer(this.chains[network], method, params);
      this.save();
      this.send(response, 200, { jsonrpc: '2.0', id, result });
    } catch (error) {
      this.save();
      if (error instanceof LostAnswer) {
        request.socket.destroy();
        return;
      }
      const { code, message } = error instanceof NodeError ? error : { code: -32602, message: 'invalid params' };
      this.send(response, 200, { jsonrpc: '2.0', id, error: { code, message } });
    }
  }

  private record(request: SimulatorRequest): void {
    if (this.options.record) {
      this.requests.push(request);
    }
  }

  private send(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  private load(): States {
    const empty = Object.fromEntries(EVM_NETWORK_IDS.map((id) => [id, emptyState()])) as States;
    if (!this.options.storage) {
      return empty;
    }
    try {
      return { ...empty, ...decode(readFileSync(this.options.storage, 'utf8')) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return empty;
      }
      throw error;
    }
  }

  /** Writes the file beside and renames it, so a stop in between never leaves half of it. */
  private save(): void {
    const { storage } = this.options;
    if (!storage) {
      return;
    }
    const text = encode(this.states);
    if (text !== this.saved) {
      writeFileSync(`${storage}.tmp`, text);
      renameSync(`${storage}.tmp`, storage);
      this.saved = text;
    }
  }
}
