import { SYNC_USER_AGENT } from '../../../src/sync/prices/http-json';
import { ComputeBudget } from '../../../src/sync/evm/compute-budget';
import { EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import {
  EVM_METHOD_COSTS,
  EvmRpcClient,
  EvmRpcOptions,
  REQUEST_START_MS,
  UNITS_PER_EVENT_BYTE,
  WHOLE_BLOCK_BYTES,
} from '../../../src/sync/evm/evm-rpc-client';
import type { EvmSocket } from '../../../src/sync/evm/evm-socket';
import { observe, pollUntil } from '../../support/poll';

const KEY = 'provider-key-that-must-not-leak';
const ADDRESS = `0x${'a1'.repeat(20)}`;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** The well-formed answer to the request with this id. */
const reply =
  (outcome: { result: unknown } | { error: unknown }, status = 200) =>
  (id: number) =>
    json({ jsonrpc: '2.0', id, ...outcome }, status);

function client(answer: (id: number) => Response | Promise<Response>, options: Partial<EvmRpcOptions> = {}) {
  const requests: { url: string; init: RequestInit }[] = [];
  const budget = new ComputeBudget();
  const units: number[] = [];
  const rpc = new EvmRpcClient({
    network: 'Ethereum',
    url: 'https://provider.example/v2',
    key: KEY,
    use: 'payment',
    budget,
    onUnits: (count) => units.push(count),
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return answer(JSON.parse(String(init.body)).id);
    },
    ...options,
  });
  return { rpc, requests, budget, units };
}

/** The error of a call, which must name neither the key, the endpoint nor a parameter. */
async function errorOf(work: Promise<unknown>): Promise<EvmProviderUnavailable> {
  const error = await work.then(
    () => undefined,
    (reason) => reason,
  );
  return withoutSecrets(error);
}

function withoutSecrets(error: EvmProviderUnavailable): EvmProviderUnavailable {
  expect(error).toBeInstanceOf(EvmProviderUnavailable);
  const text = `${error.stack} ${JSON.stringify(error)} ${error.cause}`;
  for (const secret of [KEY, 'provider.example', ADDRESS]) {
    expect(text).not.toContain(secret);
  }
  return error;
}

/** A socket the test speaks for. */
class FakeSocket implements EvmSocket {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners: { event: string; listener: (message: { data: unknown }) => void }[] = [];

  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>>,
  ) {}

  send(text: string): void {
    this.sent.push(text);
  }

  close(): void {
    this.closed = true;
  }

  addEventListener(event: string, listener: (message: { data: unknown }) => void): void {
    this.listeners.push({ event, listener });
  }

  emit(event: 'open' | 'error' | 'close' | 'message', data?: unknown): void {
    this.listeners.filter((entry) => entry.event === event).forEach(({ listener }) => listener({ data }));
  }

  answer(message: unknown): void {
    this.emit('message', JSON.stringify(message));
  }

  event(subscription: string, result: unknown): void {
    this.answer({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription, result } });
  }
}

describe('the JSON-RPC client of the EVM provider', () => {
  it('sends the key in the header only, follows no redirect and counts the compute units', async () => {
    const { rpc, requests, units } = client(reply({ result: '0x5' }));
    expect(await rpc.result('eth_getTransactionCount', [ADDRESS, '0x1'])).toBe('0x5');
    expect(await rpc.result('eth_chainId', [])).toBe('0x5');
    const [{ url, init }, second] = requests;
    expect(url).toBe('https://provider.example/v2');
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${KEY}`,
        'content-type': 'application/json',
        'user-agent': SYNC_USER_AGENT,
      },
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getTransactionCount',
      params: [ADDRESS, '0x1'],
    });
    expect(JSON.parse(String(second.init.body)).id).toBe(2);
    expect(units).toEqual([20, 0]);
  });

  it('sends no authorization without a key', async () => {
    const { rpc, requests } = client(reply({ result: null }), { key: undefined, onUnits: undefined });
    expect(await rpc.result('eth_getBlockByNumber', ['latest', false])).toBeNull();
    expect(Object.keys(requests[0].init.headers)).not.toContain('authorization');
  });

  it('uses fetch by default and ends a request after its time', async () => {
    const { rpc } = client(() => json({}), {
      fetchImpl: undefined,
      url: 'http://127.0.0.1:1/provider.example',
      timeoutMs: 1_000,
    });
    expect((await errorOf(rpc.result('eth_chainId', []))).message).toBe('Ethereum eth_chainId: no answer');
  });

  it.each<[string, (id: number) => Response | Promise<Response>, string]>([
    ['a broken connection', () => Promise.reject(new Error(`connect provider.example ${KEY}`)), 'no answer'],
    ['a server error', () => json({ error: { code: 1, message: 'x' } }, 503), 'status 503'],
    ['a refused key', () => json({ error: { code: -32600, message: `bad key ${KEY}` } }, 401), 'status 401'],
    ['an empty answer', () => new Response('', { status: 200 }), 'status 200'],
    ['no JSON', () => new Response('<html>', { status: 200 }), 'malformed answer'],
    ['null', () => json(null), 'malformed answer'],
    ['neither result nor error', (id) => json({ jsonrpc: '2.0', id }), 'malformed answer'],
    ['an answer that is too large', () => new Response('x'.repeat(4 * 1024 * 1024 + 1)), 'no answer'],
    [
      'an error of the node',
      reply({ error: { code: -32000, message: `${ADDRESS} header not found` } }),
      'error -32000',
    ],
  ])('treats %s as unavailable', async (_name, answer, reason) => {
    const { rpc } = client(answer);
    const error = await errorOf(rpc.result('eth_getTransactionCount', [ADDRESS, '0x1']));
    expect(error.message).toBe(`Ethereum eth_getTransactionCount: ${reason}`);
  });

  it('takes a longer answer where whole blocks have to be read', async () => {
    const block = 'x'.repeat(4 * 1024 * 1024 + 1);
    const { rpc } = client(reply({ result: block }), { maxAnswerBytes: WHOLE_BLOCK_BYTES });
    expect((await rpc.result('eth_getBlockByNumber', ['0x1', true])) === block).toBe(true);
  });

  it('hands the error of the node to a method that reads it, and says so when its status was 400', async () => {
    const error = { code: 3, message: 'execution reverted' };
    for (const [status, rest] of [
      [200, {}],
      [400, { isBadRequest: true }],
    ] as const) {
      const { rpc } = client(reply({ error }, status));
      expect(await rpc.request('eth_estimateGas', [{}])).toEqual({ error, ...rest });
    }
  });

  // An answer counts only as the one outcome of exactly the request that was made.
  const error = { code: -32000, message: 'invalid sender' };
  it.each<[string, (id: number) => unknown]>([
    ['another id', (id) => ({ jsonrpc: '2.0', id: id + 1, error })],
    ['its id as text', (id) => ({ jsonrpc: '2.0', id: String(id), error })],
    ['an id of null', () => ({ jsonrpc: '2.0', id: null, error })],
    ['no id', () => ({ jsonrpc: '2.0', error })],
    ['another protocol', (id) => ({ jsonrpc: '1.0', id, error })],
    ['no protocol', (id) => ({ id, error })],
    ['both outcomes', (id) => ({ jsonrpc: '2.0', id, result: '0x1', error })],
    ['an empty result beside its error', (id) => ({ jsonrpc: '2.0', id, result: null, error })],
    ['an empty error beside its result', (id) => ({ jsonrpc: '2.0', id, result: '0x1', error: null })],
    ['a list around it', (id) => [{ jsonrpc: '2.0', id, error }]],
    ['an error without a code', (id) => ({ jsonrpc: '2.0', id, error: { message: error.message } })],
    ['an error whose code is a text', (id) => ({ jsonrpc: '2.0', id, error: { ...error, code: '-32000' } })],
    ['an error without a text', (id) => ({ jsonrpc: '2.0', id, error: { code: -32000 } })],
    ['an error that is only a text', (id) => ({ jsonrpc: '2.0', id, error: error.message })],
  ])('takes an answer with %s for none', async (_name, body) => {
    const { rpc } = client((id) => json(body(id)));
    const failure = await errorOf(rpc.request('eth_sendRawTransaction', ['0x02']));
    expect(failure.message).toBe('Ethereum eth_sendRawTransaction: malformed answer');
  });

  it('keeps the answers of two requests at the same time apart', async () => {
    const open: (() => void)[] = [];
    const { rpc } = client(
      (id) => new Promise((resolve) => open.push(() => resolve(json({ jsonrpc: '2.0', id, result: `0x${id}` })))),
    );
    const answers = [rpc.result('eth_chainId', []), rpc.result('eth_chainId', [])];
    await pollUntil(() => open.length === 2);
    open.reverse().forEach((answer) => answer());
    expect(await Promise.all(answers)).toEqual(['0x1', '0x2']);
  });

  it.each([
    ['status 429', () => json({}, 429)],
    ['error 429', () => json({ error: { code: 429, message: 'exceeded' } })],
  ])('asks nothing for a minute after %s', async (reason, answer) => {
    const { rpc, requests } = client(answer);
    // Both count as a budget that is used up, never as a failure of what was asked.
    const errors = [await errorOf(rpc.request('eth_call', [])), await errorOf(rpc.request('eth_call', []))];
    expect(errors.map(({ message }) => message)).toEqual([
      `Ethereum eth_call: ${reason}`,
      'Ethereum: the provider asked to wait',
    ]);
    expect(errors.every((error) => error instanceof EvmBudgetUsedUp)).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('takes the budget before it sends, with the units of the method', async () => {
    const take = jest.fn(async () => {
      throw new EvmProviderUnavailable('used up');
    });
    const charge = () => undefined;
    const { rpc, requests, units } = client(reply({ result: 1 }), {
      budget: { take } as unknown as ComputeBudget,
      use: 'history',
      charge,
    });
    await expect(rpc.result('eth_sendRawTransaction', ['0x'])).rejects.toThrow('used up');
    expect(take).toHaveBeenCalledWith('Ethereum', { units: 40, throughput: 50 }, 'history', charge);
    expect(requests).toEqual([]);
    expect(units).toEqual([]);
  });

  it('asks whether a request is still wanted after the wait for the budget, and sends nothing when it is not', async () => {
    for (const isWanted of [true, false]) {
      const { rpc, requests, units, budget } = client(reply({ result: '0x1' }));
      const steps: string[] = [];
      let free: () => void;
      jest.spyOn(budget, 'take').mockReturnValue(new Promise<void>((resolve) => (free = resolve)));
      const answer = rpc.requestIf('eth_sendRawTransaction', ['0x02'], async () => {
        steps.push(`asked with ${requests.length} sent`);
        return isWanted;
      });
      await Promise.resolve();
      expect([steps, requests]).toEqual([[], []]);
      free();
      expect(await answer).toEqual(isWanted ? { result: '0x1' } : null);
      expect(steps).toEqual(['asked with 0 sent']);
      expect([requests.length, units.length]).toEqual(isWanted ? [1, 1] : [0, 0]);
    }
  });

  it.each([
    [REQUEST_START_MS, 1],
    [REQUEST_START_MS + 1, 0],
  ])('sends nothing anymore when the yes came %i ms after the question', async (passed, count) => {
    const { rpc, requests } = client(reply({ result: '0x1' }));
    let now = 1_000;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
    const answer = await rpc.requestIf('eth_sendRawTransaction', ['0x02'], async () => {
      now += passed;
      return true;
    });
    clock.mockRestore();
    expect(answer).toEqual(count === 1 ? { result: '0x1' } : null);
    expect(requests).toHaveLength(count);
  });

  it('knows the compute units of every method it may call', () => {
    expect(EVM_METHOD_COSTS).toMatchObject({
      eth_chainId: { units: 0, throughput: 5 },
      eth_call: { units: 26, throughput: 26 },
      eth_getLogs: { units: 60, throughput: 60 },
      alchemy_getAssetTransfers: { units: 120, throughput: 120 },
      eth_subscribe: { units: 10, throughput: 10 },
    });
  });
});

describe('a subscription of the EVM provider', () => {
  let sockets: FakeSocket[];
  let told: string[];
  let errors: EvmProviderUnavailable[];

  beforeEach(() => {
    sockets = [];
    told = [];
    errors = [];
  });

  /** Subscribes; the socket comes after the budget. An event is the number `n` of its content. */
  function subscribe(options: Partial<EvmRpcOptions> = {}) {
    const started = client(reply({ result: '0x1' }), {
      openSocket: (url, headers) => {
        sockets.push(new FakeSocket(url, headers));
        return sockets.at(-1);
      },
      ...options,
    });
    const parse = (event: { n: number }) => event.n.toFixed();
    const close = started.rpc.subscribe('newHeads', parse, {
      onOpen: () => told.push('open'),
      onEvent: (event) => told.push(event),
      onEnd: (error) => {
        told.push('end');
        errors.push(withoutSecrets(error));
      },
    });
    return { ...started, close };
  }

  async function opened(options: Partial<EvmRpcOptions> = {}) {
    const started = subscribe(options);
    await pollUntil(() => sockets.length === 1);
    sockets[0].emit('open');
    return { ...started, socket: sockets[0] };
  }

  it('opens a WebSocket of the same endpoint with the key in the header only, and hands on its own events', async () => {
    const { socket, units, requests } = await opened();
    expect(socket.url).toBe('wss://provider.example/v2');
    expect(socket.headers).toEqual({ authorization: `Bearer ${KEY}`, 'user-agent': SYNC_USER_AGENT });
    expect(socket.sent.map((text) => JSON.parse(text))).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['newHeads'] },
    ]);
    // Before the answer it belongs to no subscription that is known.
    socket.event('0xaa', { n: 1 });
    expect(told).toEqual([]);
    socket.answer({ jsonrpc: '2.0', id: 1, result: '0xaa' });
    socket.event('0xaa', { n: 2 });
    socket.event('0xbb', { n: 3 });
    socket.event('0xaa', { n: 4 });
    expect(told).toEqual(['open', '2', '4']);
    // Every event is paid for by its bytes, whether it is used or not.
    const bytes = JSON.stringify({
      jsonrpc: '2.0',
      method: 'eth_subscription',
      params: { subscription: '0xaa', result: { n: 1 } },
    }).length;
    expect(units).toEqual([10, ...Array(4).fill(bytes * UNITS_PER_EVENT_BYTE)]);
    expect(requests).toEqual([]);
  });

  it('sends no authorization without a key and counts for nobody who does not ask', async () => {
    const { socket } = await opened({ key: undefined, onUnits: undefined, url: 'http://10.0.0.1:8545/Base' });
    expect(socket.url).toBe('ws://10.0.0.1:8545/Base');
    expect(Object.keys(socket.headers)).toEqual(['user-agent']);
    socket.answer({ jsonrpc: '2.0', id: 1, result: '0xaa' });
    socket.event('0xaa', { n: 1 });
    expect(told).toEqual(['open', '1']);
  });

  it.each<[string, (socket: FakeSocket) => void, string]>([
    ['a connection that breaks', (socket) => socket.emit('close'), 'connection closed'],
    ['a refused connection', (socket) => socket.emit('error', KEY), 'no connection'],
    [
      'a refusal',
      (socket) => socket.answer({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `no ${KEY}` } }),
      'error -32601',
    ],
    [
      'an answer without a name of the subscription',
      (socket) => socket.answer({ jsonrpc: '2.0', id: 1, result: null }),
      'malformed answer',
    ],
    [
      'an answer to another request',
      (socket) => socket.answer({ jsonrpc: '2.0', id: 2, result: '0xaa' }),
      'malformed answer',
    ],
    ['no JSON', (socket) => socket.emit('message', `<html>${KEY}`), 'malformed event'],
    ['null', (socket) => socket.answer(null), 'malformed event'],
    [
      'an event it cannot read',
      (socket) => {
        socket.answer({ jsonrpc: '2.0', id: 1, result: '0xaa' });
        socket.event('0xaa', { [ADDRESS]: KEY });
      },
      'malformed event',
    ],
  ])('ends once at %s, and says nothing after it', async (_name, act, reason) => {
    const { socket } = await opened();
    act(socket);
    expect(errors.map(({ message }) => message)).toEqual([`Ethereum eth_subscribe: ${reason}`]);
    expect(socket.closed).toBe(true);
    const before = [...told];
    socket.emit('error');
    socket.emit('close');
    socket.answer({ jsonrpc: '2.0', id: 1, result: '0xaa' });
    socket.event('0xaa', { n: 9 });
    expect(told).toEqual(before);
  });

  it('ends without an answer in time', async () => {
    const { socket } = await opened({ timeoutMs: 1 });
    await pollUntil(() => errors.length > 0);
    expect(errors[0].message).toBe('Ethereum eth_subscribe: no answer');
    expect(socket.closed).toBe(true);
  });

  it('lets the whole network wait when the provider asks for it', async () => {
    const { socket, rpc } = await opened();
    socket.answer({ error: { code: 429, message: 'exceeded' } });
    expect(errors[0].message).toBe('Ethereum eth_subscribe: error 429');
    await expect(rpc.result('eth_chainId', [])).rejects.toThrow('asked to wait');
  });

  it('takes the budget of its use before it connects, and opens nothing without it', async () => {
    const take = jest.fn(async () => {
      throw new EvmBudgetUsedUp('used up');
    });
    const { units } = subscribe({ budget: { take } as unknown as ComputeBudget, use: 'head' });
    await pollUntil(() => errors.length > 0);
    expect(take).toHaveBeenCalledWith('Ethereum', { units: 10, throughput: 10 }, 'head');
    expect(errors[0].message).toBe('Ethereum eth_subscribe: no budget');
    expect({ sockets, units }).toEqual({ sockets: [], units: [] });
  });

  it('tells nothing once its owner ended it, before and after it is open', async () => {
    const early = subscribe();
    early.close();
    await observe(20);
    expect(sockets).toEqual([]);
    const { socket, close, units } = await opened();
    close();
    expect(socket.closed).toBe(true);
    socket.answer({ jsonrpc: '2.0', id: 1, result: '0xaa' });
    socket.emit('close');
    expect(told).toEqual([]);
    const connecting = subscribe();
    await pollUntil(() => sockets.length === 2);
    connecting.close();
    sockets[1].emit('open');
    expect(sockets[1].sent).toEqual([]);
    expect({ told, units, unitsOfConnecting: connecting.units }).toEqual({
      told: [],
      units: [10],
      unitsOfConnecting: [],
    });
  });
});
