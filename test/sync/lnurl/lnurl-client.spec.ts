import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { LnurlHostList } from '../../../src/config/lnurl-hosts';
import {
  LNURL_MAX_BYTES,
  LNURL_REFUSAL_MAX_BYTES,
  LnurlClient,
  LnurlRequestError,
} from '../../../src/sync/lnurl/lnurl-client';

type Call = { url: string; init: RequestInit };

function client(answer: () => Response | Promise<Response>, hosts = LnurlHostList.forEnvironment('prd', undefined)) {
  const calls: Call[] = [];
  const fetchImpl = jest.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  });
  return { client: new LnurlClient(hosts, fetchImpl, 1000), calls, fetchImpl };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function reason(promise: Promise<unknown>): Promise<{ reason: string; status?: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LnurlRequestError) {
      return { reason: error.reason, ...(error.status === undefined ? {} : { status: error.status }) };
    }
    throw error;
  }
  throw new Error('no error');
}

describe('the LNURL client of the sync service', () => {
  it('sends one GET without credentials or redirects to a listed host and parses the JSON', async () => {
    const { client: lnurl, calls } = client(() => json({ tag: 'payRequest' }));
    await expect(lnurl.getJson(new URL('https://api.dfx.swiss/v1/lnurlp/pl_1'))).resolves.toEqual({
      tag: 'payRequest',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.dfx.swiss/v1/lnurlp/pl_1');
    expect(calls[0].init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
    expect(calls[0].init.headers).toEqual({
      accept: 'application/json',
      'user-agent': expect.stringMatching(/^DFX-wallet-sync\//),
    });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends nothing to a host that is not listed', async () => {
    const { client: lnurl, fetchImpl } = client(() => json({}));
    for (const url of ['https://evil.example/lnurlp/x', 'http://api.dfx.swiss/x', 'https://dev.api.dfx.swiss/x']) {
      expect(await reason(lnurl.getJson(new URL(url)))).toEqual({ reason: 'hostNotAllowed' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends nothing to a listed host outside its public lnurlp routes', async () => {
    const { client: lnurl, fetchImpl } = client(() => json({}));
    for (const url of [
      'https://api.dfx.swiss/x',
      'https://api.dfx.swiss/v1/auth',
      'https://api.dfx.swiss/v1/user?x=1',
      'https://api.dfx.swiss/v1/lnurlp/wait/pl_1',
      'https://api.dfx.swiss/.well-known/lnurlp/bob',
    ]) {
      expect([url, await reason(lnurl.getJson(new URL(url)))]).toEqual([url, { reason: 'hostNotAllowed' }]);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('hands a transaction only to the transaction route of a listed host, and never names it in an error', async () => {
    const url = new URL('https://api.dfx.swiss/v1/lnurlp/tx/pl_1?quote=q&hex=deadbeef');
    const { client: lnurl, calls } = client(() => json({ txId: 'x' }));
    await expect(lnurl.handOver(url)).resolves.toEqual({ txId: 'x' });
    expect(calls.map((call) => call.url)).toEqual([url.toString()]);
    expect(await reason(lnurl.getJson(url))).toEqual({ reason: 'hostNotAllowed' });
    expect(await reason(lnurl.handOver(new URL('https://api.dfx.swiss/v1/lnurlp/pl_1')))).toEqual({
      reason: 'hostNotAllowed',
    });
    expect(calls).toHaveLength(1);
    const refused = client(() => json({ message: 'no' }, 400)).client.handOver(url);
    await expect(refused).rejects.toMatchObject({ status: 400, answerMessage: 'no', notSent: false });
    await expect(refused).rejects.not.toThrow(/deadbeef/);
  });

  it('knows that a request was never sent only when no connection was made', async () => {
    const url = new URL('https://api.dfx.swiss/v1/lnurlp/tx/pl_1?hex=00');
    for (const [cause, notSent] of [
      [{ code: 'ECONNREFUSED' }, true],
      [{ code: 'ENOTFOUND' }, true],
      [{ code: 'EAI_AGAIN' }, true],
      [{ code: 'ECONNRESET' }, false],
      [{ code: 'UND_ERR_SOCKET' }, false],
      [undefined, false],
    ] as const) {
      const failing = client(() => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause })));
      await expect(failing.client.handOver(url)).rejects.toMatchObject({ reason: 'unreachable', notSent });
    }
    await expect(client(() => json({}, 502)).client.handOver(url)).rejects.toMatchObject({ notSent: false });
    await expect(client(() => new Response('<html>')).client.handOver(url)).rejects.toMatchObject({ notSent: false });
  });

  it('connects to the mapped origin of a local link', async () => {
    const hosts = LnurlHostList.forEnvironment('loc', 'http://localhost:3000=http://api:3000');
    const { client: lnurl, calls } = client(() => json({ ok: true }), hosts);
    await lnurl.getJson(new URL('http://localhost:3000/v1/lnurlp/cb/pl_1?amount=1000'));
    expect(calls[0].url).toBe('http://api:3000/v1/lnurlp/cb/pl_1?amount=1000');
  });

  it('keeps the status of a 4xx answer and calls everything else unreachable', async () => {
    const url = new URL('https://api.dfx.swiss/v1/lnurlp/pl_1');
    expect(await reason(client(() => json({}, 404)).client.getJson(url))).toEqual({ reason: 'status', status: 404 });
    expect(await reason(client(() => json({}, 499)).client.getJson(url))).toEqual({ reason: 'status', status: 499 });
    expect(await reason(client(() => json({}, 500)).client.getJson(url))).toEqual({
      reason: 'unreachable',
      status: 500,
    });
    expect(await reason(client(() => json({}, 302)).client.getJson(url))).toEqual({
      reason: 'unreachable',
      status: 302,
    });
    expect(await reason(client(() => json({}, 201)).client.getJson(url))).toEqual({
      reason: 'unreachable',
      status: 201,
    });
    expect(await reason(client(() => json({}, 399)).client.getJson(url))).toEqual({
      reason: 'unreachable',
      status: 399,
    });
    const thrown = client(() => Promise.reject(new TypeError('fetch failed')));
    expect(await reason(thrown.client.getJson(url))).toEqual({ reason: 'unreachable' });
    const notJson = client(() => new Response('<html>', { status: 200 }));
    expect(await reason(notJson.client.getJson(url))).toEqual({ reason: 'unreachable' });
  });

  it('keeps the message of the JSON body of a 4xx answer, and only a text message of a body within its limit', async () => {
    const url = new URL('https://api.dfx.swiss/v1/lnurlp/pl_1');
    const refusal = async (answer: () => Response) => {
      try {
        await client(answer).client.getJson(url);
      } catch (error) {
        return error as LnurlRequestError;
      }
      throw new Error('no error');
    };
    const dfx = { statusCode: 404, message: 'No BTC transfer amount found', error: 'Not Found' };
    const kept = await refusal(() => json(dfx, 404));
    expect([kept.reason, kept.status, kept.answerMessage]).toEqual(['status', 404, 'No BTC transfer amount found']);
    expect((await refusal(() => json({ message: 'Too many' }, 429))).answerMessage).toBe('Too many');
    for (const answer of [
      () => json({ message: ['a', 'b'] }, 400),
      () => json({ statusCode: 404 }, 404),
      () => json('No BTC transfer amount found', 404),
      () => json(null, 404),
      () => new Response('<html>No BTC transfer amount found</html>', { status: 404 }),
      () => new Response(null, { status: 404 }),
      () => json({ message: 'No BTC transfer amount found', pad: 'x'.repeat(LNURL_REFUSAL_MAX_BYTES) }, 404),
    ]) {
      const error = await refusal(answer);
      expect([error.reason, error.status, error.answerMessage]).toEqual(['status', expect.any(Number), undefined]);
    }
    // 4 KiB: a refusal is small, and a body that is not is no refusal to read.
    expect(LNURL_REFUSAL_MAX_BYTES).toBe(4096);
    expect((await refusal(() => json({ message: 'big', pad: 'x'.repeat(5000) }, 404))).answerMessage).toBeUndefined();
    const fits = { message: 'm', pad: 'x'.repeat(LNURL_REFUSAL_MAX_BYTES - 24) };
    expect(JSON.stringify(fits).length).toBe(LNURL_REFUSAL_MAX_BYTES);
    expect((await refusal(() => json(fits, 404))).answerMessage).toBe('m');
  });

  it('reads at most its size limit', async () => {
    const url = new URL('https://api.dfx.swiss/v1/lnurlp/pl_1');
    const big = JSON.stringify({ pad: 'x'.repeat(LNURL_MAX_BYTES) });
    expect(await reason(client(() => new Response(big)).client.getJson(url))).toEqual({ reason: 'unreachable' });
    const fits = JSON.stringify({ pad: 'x'.repeat(LNURL_MAX_BYTES - 10) });
    expect(fits.length).toBe(LNURL_MAX_BYTES);
    await expect(client(() => new Response(fits)).client.getJson(url)).resolves.toMatchObject({});
  });

  it('names the reason and the status in its message', () => {
    expect(new LnurlRequestError('status', 404).message).toBe('LNURL request failed: status 404');
    expect(new LnurlRequestError('hostNotAllowed').message).toBe('LNURL request failed: hostNotAllowed');
  });

  it('uses the global fetch by default', async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ path: request.url }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    try {
      const hosts = LnurlHostList.forEnvironment('loc', `http://localhost:3000=http://127.0.0.1:${port}`);
      await expect(new LnurlClient(hosts).getJson(new URL('http://localhost:3000/v1/lnurlp/pl_1'))).resolves.toEqual({
        path: '/v1/lnurlp/pl_1',
      });
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
});
