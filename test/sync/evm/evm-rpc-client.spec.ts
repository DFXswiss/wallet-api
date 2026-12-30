import { SYNC_USER_AGENT } from '../../../src/sync/prices/http-json';
import { ComputeBudget } from '../../../src/sync/evm/compute-budget';
import { EvmBudgetUsedUp, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import { EVM_METHOD_COSTS, EvmRpcClient, EvmRpcOptions } from '../../../src/sync/evm/evm-rpc-client';

const KEY = 'provider-key-that-must-not-leak';
const ADDRESS = `0x${'a1'.repeat(20)}`;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function client(answer: () => Response | Promise<Response>, options: Partial<EvmRpcOptions> = {}) {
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
      return answer();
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
  expect(error).toBeInstanceOf(EvmProviderUnavailable);
  const text = `${error.stack} ${JSON.stringify(error)} ${error.cause}`;
  for (const secret of [KEY, 'provider.example', ADDRESS]) {
    expect(text).not.toContain(secret);
  }
  return error;
}

describe('the JSON-RPC client of the EVM provider', () => {
  it('sends the key in the header only, follows no redirect and counts the compute units', async () => {
    const { rpc, requests, units } = client(() => json({ jsonrpc: '2.0', id: 1, result: '0x5' }));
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
    const { rpc, requests } = client(() => json({ result: null }), { key: undefined, onUnits: undefined });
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

  it.each([
    ['a broken connection', () => Promise.reject(new Error(`connect provider.example ${KEY}`)), 'no answer'],
    ['a server error', () => json({ error: { code: 1, message: 'x' } }, 503), 'status 503'],
    ['a refused key', () => json({ error: { code: -32600, message: `bad key ${KEY}` } }, 401), 'status 401'],
    ['an empty answer', () => new Response('', { status: 200 }), 'status 200'],
    ['no JSON', () => new Response('<html>', { status: 200 }), 'malformed answer'],
    ['null', () => json(null), 'malformed answer'],
    ['neither result nor error', () => json({ jsonrpc: '2.0', id: 1 }), 'malformed answer'],
    ['an answer that is too large', () => new Response('x'.repeat(4 * 1024 * 1024 + 1)), 'no answer'],
    [
      'an error of the node',
      () => json({ error: { code: -32000, message: `${ADDRESS} header not found` } }),
      'error -32000',
    ],
  ])('treats %s as unavailable', async (_name, answer, reason) => {
    const { rpc } = client(answer);
    const error = await errorOf(rpc.result('eth_getTransactionCount', [ADDRESS, '0x1']));
    expect(error.message).toBe(`Ethereum eth_getTransactionCount: ${reason}`);
  });

  it('hands the error of the node to a method that reads it, also with status 400', async () => {
    const error = { code: 3, message: 'execution reverted' };
    for (const status of [200, 400]) {
      const { rpc } = client(() => json({ jsonrpc: '2.0', id: 1, error }, status));
      expect(await rpc.request('eth_estimateGas', [{}])).toEqual({ error });
    }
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
    const { rpc, requests, units } = client(() => json({ result: 1 }), {
      budget: { take } as unknown as ComputeBudget,
      use: 'history',
    });
    await expect(rpc.result('eth_sendRawTransaction', ['0x'])).rejects.toThrow('used up');
    expect(take).toHaveBeenCalledWith('Ethereum', { units: 40, throughput: 50 }, 'history');
    expect(requests).toEqual([]);
    expect(units).toEqual([]);
  });

  it('knows the compute units of every method it may call', () => {
    expect(EVM_METHOD_COSTS).toMatchObject({
      eth_chainId: { units: 0, throughput: 5 },
      eth_call: { units: 26, throughput: 26 },
      eth_getLogs: { units: 60, throughput: 60 },
      alchemy_getAssetTransfers: { units: 120, throughput: 120 },
    });
  });
});
