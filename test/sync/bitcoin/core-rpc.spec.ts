import { createServer } from 'node:http';
import { CORE_RPC_METHODS, CoreRpcClient } from '../../../src/sync/bitcoin/core-rpc';

const password = { kind: 'password' as const, user: 'sync', password: 'secret' };

function answering(status: number, body: string) {
  return jest.fn(async () => ({ status, text: async () => body }));
}

describe('CoreRpcClient', () => {
  it('calls only the whitelisted methods', () => {
    expect(CORE_RPC_METHODS).toEqual(['getblockchaininfo', 'estimatesmartfee', 'sendrawtransaction']);
  });

  it('posts JSON-RPC with basic authentication and answers the result', async () => {
    const fetch = answering(200, JSON.stringify({ result: { chain: 'regtest', blocks: 5 }, error: null, id: 1 }));
    const client = new CoreRpcClient({ url: 'http://node:8332', host: 'node', auth: password }, 1000, fetch);
    await expect(client.getBlockchainInfo()).resolves.toEqual({ chain: 'regtest', blocks: 5 });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://node:8332/');
    expect(JSON.parse(init.body as string)).toEqual({ jsonrpc: '1.0', id: 1, method: 'getblockchaininfo', params: [] });
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('sync:secret').toString('base64')}`,
    );
  });

  it('reads the cookie file on every call', async () => {
    const fetch = answering(200, JSON.stringify({ result: { feerate: 0.0001, blocks: 2 } }));
    const read = jest.fn().mockResolvedValueOnce('__cookie__:one\n').mockResolvedValueOnce('__cookie__:two');
    const client = new CoreRpcClient(
      { url: 'http://node:8332', host: 'node', auth: { kind: 'cookie', file: '/c' } },
      1000,
      fetch,
      read,
    );
    await client.estimateSmartFee(2);
    await client.estimateSmartFee(6);
    const auth = (call: number) =>
      ((fetch.mock.calls[call] as unknown as [string, RequestInit])[1].headers as Record<string, string>).authorization;
    expect(auth(0)).toBe(`Basic ${Buffer.from('__cookie__:one').toString('base64')}`);
    expect(auth(1)).toBe(`Basic ${Buffer.from('__cookie__:two').toString('base64')}`);
    expect(JSON.parse((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body as string).params).toEqual([6]);
  });

  it.each([
    [
      'an RPC error',
      answering(500, JSON.stringify({ result: null, error: { code: -8, message: 'bad target' } })),
      'Bitcoin Core estimatesmartfee: bad target',
    ],
    [
      'an RPC error without message',
      answering(500, JSON.stringify({ error: { code: -1 } })),
      'estimatesmartfee: error',
    ],
    ['a refused login', answering(401, ''), 'Bitcoin Core refused estimatesmartfee (HTTP 401)'],
    ['a forbidden method', answering(403, ''), 'refused estimatesmartfee (HTTP 403)'],
    ['an answer without JSON', answering(502, '<html>'), 'answered HTTP 502 without JSON'],
    ['an answer without result', answering(200, '{}'), 'answered HTTP 200 without a result'],
    ['an error status with an empty body', answering(500, '{"result":1}'), 'answered HTTP 500 without a result'],
  ])('fails on %s', async (_name, fetch, message) => {
    const client = new CoreRpcClient({ url: 'http://node:1', host: 'node', auth: password }, 1000, fetch);
    await expect(client.estimateSmartFee(1)).rejects.toThrow(message);
  });

  it('keeps the error code', async () => {
    const fetch = answering(500, JSON.stringify({ error: { code: -8, message: 'x' } }));
    const client = new CoreRpcClient({ url: 'http://node:1', host: 'node', auth: password }, 1000, fetch);
    await expect(client.estimateSmartFee(1)).rejects.toMatchObject({ name: 'CoreRpcError', code: -8 });
  });

  it('fails without the URL or credentials when the network fails', async () => {
    const fetch = jest.fn(async () => {
      throw new TypeError('fetch failed for http://sync:secret@node');
    });
    const client = new CoreRpcClient({ url: 'http://node:1', host: 'node', auth: password }, 1000, fetch);
    const error = await client.getBlockchainInfo().catch((caught) => caught);
    expect(error.message).toBe('Bitcoin Core getblockchaininfo failed: TypeError');
  });

  it('fails when the cookie file cannot be read', async () => {
    const client = new CoreRpcClient(
      { url: 'http://node:1', host: 'node', auth: { kind: 'cookie', file: '/nonexistent/cookie' } },
      1000,
    );
    await expect(client.getBlockchainInfo()).rejects.toThrow('Bitcoin Core cookie file not readable');
  });

  it('talks to a real HTTP server with the default fetch and times out', async () => {
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        const { method } = JSON.parse(body);
        if (method === 'estimatesmartfee') {
          return; // never answers
        }
        response.end(JSON.stringify({ result: { chain: 'regtest' }, error: null }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const client = new CoreRpcClient({ url: `http://127.0.0.1:${port}`, host: '127.0.0.1', auth: password }, 200);
      await expect(client.getBlockchainInfo()).resolves.toEqual({ chain: 'regtest' });
      await expect(client.estimateSmartFee(1)).rejects.toThrow('Bitcoin Core estimatesmartfee failed: TimeoutError');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
