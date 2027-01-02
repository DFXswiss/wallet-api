import type { EvmNetworkId } from '../../evm/evm-networks';
import { FetchLike, SYNC_USER_AGENT, discard, readLimited } from '../prices/http-json';
import { ComputeBudget, ComputeCost, ComputeUse } from './compute-budget';
import { EvmBudgetUsedUp, EvmProviderUnavailable } from './evm-provider';
import { EvmSocket, EvmSocketFactory, openEvmSocket } from './evm-socket';

const cost = (units: number, throughput = units): ComputeCost => ({ units, throughput });

/**
 * The JSON-RPC methods the sync service uses, with Alchemy's compute units
 * (https://www.alchemy.com/docs/reference/compute-unit-costs). A method that is not listed cannot be called.
 */
export const EVM_METHOD_COSTS = {
  eth_chainId: cost(0, 5),
  eth_feeHistory: cost(10),
  eth_gasPrice: cost(20),
  eth_getBlockByNumber: cost(20),
  eth_getTransactionCount: cost(20),
  eth_getTransactionByHash: cost(20),
  eth_getTransactionReceipt: cost(20),
  eth_estimateGas: cost(20),
  eth_call: cost(26),
  eth_sendRawTransaction: cost(40, 50),
  eth_getLogs: cost(60),
  alchemy_getAssetTransfers: cost(120),
  /** Over the WebSocket only. */
  eth_subscribe: cost(10),
} as const;

/** What a byte of an event of a subscription costs. The chain decides how many come, so no budget can refuse them. */
export const UNITS_PER_EVENT_BYTE = 0.04;

export type EvmMethod = keyof typeof EVM_METHOD_COSTS;

/** An answer of the node about the request itself, for example a revert. */
export type EvmRpcError = { code: number; message: string };

export type EvmRpcAnswer = { result: unknown } | { error: EvmRpcError };

/** Nothing is told after `onEnd`, nor once the subscription was ended by its owner. */
export type EvmSubscriptionListener<T> = {
  onOpen(): void;
  onEvent(event: T): void;
  onEnd(error: EvmProviderUnavailable): void;
};

export type EvmRpcOptions = {
  network: EvmNetworkId;
  /** The endpoint, without a key. */
  url: string;
  /** Sent in the `Authorization` header only; none for the simulator. */
  key?: string;
  use: ComputeUse;
  budget: ComputeBudget;
  /** Counts each request against a cap of its own at the moment it is sent, and refuses it by throwing. */
  charge?: () => void;
  /** Told the compute units of every request that was sent, and of every event that came. */
  onUnits?: (units: number) => void;
  fetchImpl?: FetchLike;
  openSocket?: EvmSocketFactory;
  timeoutMs?: number;
};

const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** A request without an answer for this long is given up. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** A request that was allowed but did not start within this time does not start anymore (`requestIf`). */
export const REQUEST_START_MS = 5_000;

/**
 * JSON-RPC to one network of the provider, requests over HTTP and subscriptions over a WebSocket of the same endpoint:
 * no redirect, a time limit, a size limit, and the budget before every request. An error names the network, the method
 * and a code, never the URL, the key or a parameter: parameters hold customer addresses.
 */
export class EvmRpcClient {
  private id = 0;

  constructor(private readonly options: EvmRpcOptions) {}

  /** The result of a request; an error of the node is no answer here. */
  async result(method: EvmMethod, params: readonly unknown[]): Promise<unknown> {
    const answer = await this.request(method, params);
    if ('error' in answer) {
      throw this.unavailable(method, `error ${answer.error.code}`);
    }
    return answer.result;
  }

  /** The result of a request, or the node's own error, for the methods where it says something. */
  async request(method: EvmMethod, params: readonly unknown[]): Promise<EvmRpcAnswer> {
    await this.take(method);
    return this.send(method, params);
  }

  /**
   * As `request`, for one whose reason can end while it waits for the budget: `isWanted` is asked after that wait, and
   * the request goes out at once when it says yes. Null, and nothing sent, when it says no, or when its yes is older than
   * {@link REQUEST_START_MS}, as after a pause of the process: what it was given for can be over by then.
   */
  async requestIf(
    method: EvmMethod,
    params: readonly unknown[],
    isWanted: () => Promise<boolean>,
  ): Promise<EvmRpcAnswer | null> {
    await this.take(method);
    const askedAt = performance.now();
    const isGiven = await isWanted();
    // Nothing may wait between this look at the clock and the request.
    return isGiven && performance.now() - askedAt <= REQUEST_START_MS ? this.send(method, params) : null;
  }

  private take(method: EvmMethod): Promise<void> {
    const { network, use, budget, charge } = this.options;
    return budget.take(network, EVM_METHOD_COSTS[method], use, charge);
  }

  private async send(method: EvmMethod, params: readonly unknown[]): Promise<EvmRpcAnswer> {
    const { network, url, key, onUnits } = this.options;
    onUnits?.(EVM_METHOD_COSTS[method].units);
    this.id += 1;
    let status: number;
    let text: string;
    try {
      const response = await (this.options.fetchImpl ?? fetch)(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': SYNC_USER_AGENT,
          ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.id, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      // A node may send its answer about a request with status 400; every other status is about the access.
      if (status !== 200 && status !== 400) {
        await discard(response.body);
        text = '';
      } else {
        text = await readLimited(response, MAX_ANSWER_BYTES, network);
      }
    } catch {
      throw this.unavailable(method, 'no answer');
    }
    if (status === 429) {
      throw this.askedToWait(method, 'status 429');
    }
    if (text === '') {
      throw this.unavailable(method, `status ${status}`);
    }
    return this.parse(method, text);
  }

  /**
   * Subscribes to events of this type on a connection of its own, and answers how to end it. A connection that breaks, a
   * refusal, and an event that cannot be read end it; whoever wants it back subscribes again.
   */
  subscribe<T>(type: 'newHeads', parse: (event: any) => T, listener: EvmSubscriptionListener<T>): () => void {
    const { network, url, key, use, budget, onUnits } = this.options;
    const method = 'eth_subscribe';
    const price = EVM_METHOD_COSTS[method];
    let socket: EvmSocket | undefined;
    let timer: NodeJS.Timeout | undefined;
    let subscription: string | undefined;
    let ended = false;
    const close = () => {
      ended = true;
      clearTimeout(timer);
      socket?.close();
    };
    const end = (reason: string) => {
      if (!ended) {
        close();
        listener.onEnd(this.unavailable(method, reason));
      }
    };
    const read = (data: unknown) => {
      if (ended) {
        return;
      }
      let message: any;
      let event: T;
      try {
        message = JSON.parse(data as string);
        if (message.method === 'eth_subscription') {
          onUnits?.(Buffer.byteLength(data as string) * UNITS_PER_EVENT_BYTE);
          if (subscription === undefined || message.params.subscription !== subscription) {
            return;
          }
          event = parse(message.params.result);
        }
      } catch {
        end('malformed event');
        return;
      }
      if (event !== undefined) {
        listener.onEvent(event);
      } else if (message.error) {
        if (Number(message.error.code) === 429) {
          budget.block(network);
        }
        end(`error ${Number(message.error.code)}`);
      } else if (typeof message.result !== 'string') {
        end('malformed answer');
      } else {
        subscription = message.result;
        clearTimeout(timer);
        listener.onOpen();
      }
    };
    const open = () => {
      if (ended) {
        return;
      }
      timer = setTimeout(() => end('no answer'), this.options.timeoutMs ?? REQUEST_TIMEOUT_MS).unref();
      socket = (this.options.openSocket ?? openEvmSocket)(url.replace(/^http/, 'ws'), {
        'user-agent': SYNC_USER_AGENT,
        ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
      });
      socket.addEventListener('open', () => {
        if (!ended) {
          onUnits?.(price.units);
          socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [type] }));
        }
      });
      socket.addEventListener('message', ({ data }) => read(data));
      socket.addEventListener('error', () => end('no connection'));
      socket.addEventListener('close', () => end('connection closed'));
    };
    budget.take(network, price, use).then(open, () => end('no budget'));
    return close;
  }

  unavailable(method: EvmMethod, reason: string): EvmProviderUnavailable {
    return new EvmProviderUnavailable(`${this.options.network} ${method}: ${reason}`);
  }

  private askedToWait(method: EvmMethod, reason: string): EvmBudgetUsedUp {
    const { network, budget } = this.options;
    budget.block(network);
    return new EvmBudgetUsedUp(`${network} ${method}: ${reason}`);
  }

  private parse(method: EvmMethod, text: string): EvmRpcAnswer {
    let body: { result?: unknown; error?: { code?: unknown; message?: unknown } } | null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (body?.error) {
      const code = Number(body.error.code);
      if (code === 429) {
        throw this.askedToWait(method, 'error 429');
      }
      return { error: { code, message: String(body.error.message) } };
    }
    if (body?.result === undefined) {
      throw this.unavailable(method, 'malformed answer');
    }
    return { result: body.result };
  }
}
