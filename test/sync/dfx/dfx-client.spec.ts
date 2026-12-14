import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DFX_CREDENTIAL_HEADER,
  DFX_HISTORY_MAX_BYTES,
  DfxHistoryClient,
  DfxHttpError,
} from '../../../src/sync/dfx/dfx-client';

const CREDENTIAL = `dfxh_${'B'.repeat(43)}`;
const API = new URL('https://dev.api.dfx.swiss');

type Call = { url: string; init: RequestInit };

function client(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  };
  return { calls, client: new DfxHistoryClient(API, fetchImpl) };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('DFX history client', () => {
  it('reads the history with the credential in its header, without redirects', async () => {
    const { calls, client: dfx } = client(() => json({ transactions: [], unassigned: [] }));
    expect(await dfx.history(CREDENTIAL)).toEqual({ body: { transactions: [], unassigned: [] } });
    expect(calls).toHaveLength(1);
    // The route of the DFX API (DFXswiss/backend, history-grant.controller.ts: @Controller('historyGrant')).
    expect(calls[0].url).toBe('https://dev.api.dfx.swiss/v1/historyGrant/transactions');
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.redirect).toBe('error');
    // The header the DFX API reads (DFX-HISTORY-TOKEN), pinned by its literal name.
    expect(DFX_CREDENTIAL_HEADER.toLowerCase()).toBe('dfx-history-token');
    expect((calls[0].init.headers as Record<string, string>)[DFX_CREDENTIAL_HEADER]).toBe(CREDENTIAL);
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([401, 403])('answers a refused credential (%i) as undefined', async (status) => {
    const { client: dfx } = client(() => json({ message: 'no' }, status));
    expect(await dfx.history(CREDENTIAL)).toBeUndefined();
  });

  it('fails on another status, on no JSON, and on a body over the limit, never with the credential', async () => {
    const failing = [
      client(() => json({}, 500)).client,
      client(() => new Response('<html>', { status: 200 })).client,
      client(() => new Response('x'.repeat(DFX_HISTORY_MAX_BYTES + 1), { status: 200 })).client,
    ];
    const errors = await Promise.all(failing.map((dfx) => dfx.history(CREDENTIAL).catch((error: Error) => error)));
    expect(errors[0]).toBeInstanceOf(DfxHttpError);
    expect((errors[0] as DfxHttpError).status).toBe(500);
    expect((errors[1] as Error).message).toBe('DFX history answer malformed: no JSON');
    expect((errors[2] as Error).message).toContain('more than');
    for (const error of errors) {
      expect(String(error)).not.toContain(CREDENTIAL);
    }
  });

  it('revokes the credential; one the API does not know counts as revoked', async () => {
    for (const status of [200, 204, 401, 403]) {
      const { calls, client: dfx } = client(() => new Response(null, { status }));
      await expect(dfx.revoke(CREDENTIAL)).resolves.toBeUndefined();
      expect(calls[0].url).toBe('https://dev.api.dfx.swiss/v1/historyGrant/current');
      expect(calls[0].init.method).toBe('DELETE');
    }
    const { client: failing } = client(() => new Response('down', { status: 503 }));
    await expect(failing.revoke(CREDENTIAL)).rejects.toThrow('DFX API answered 503');
  });

  it('does not count a 404 as revoked: the route is missing or switched off, and the grant stays active', async () => {
    const { client: dfx } = client(() => new Response('Cannot DELETE', { status: 404 }));
    await expect(dfx.revoke(CREDENTIAL)).rejects.toThrow('DFX API answered 404');
  });

  // A stand-in of the DFX API with exactly the routes of its history-grant controller (DFXswiss/backend,
  // @Controller('historyGrant') under the version prefix v1: GET transactions and DELETE current with the header
  // DFX-HISTORY-TOKEN) and the framework's 404 for every other path. A client on any other path fails here: the
  // history with DfxHttpError 404, the revocation with 'DFX API answered 404'.
  it('reaches the routes the DFX API serves', async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      const token = request.headers['dfx-history-token'];
      const route = `${request.method} ${request.url}`;
      if (route !== 'GET /v1/historyGrant/transactions' && route !== 'DELETE /v1/historyGrant/current') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ statusCode: 404, message: `Cannot ${route}` }));
        return;
      }
      if (token !== CREDENTIAL) {
        response.writeHead(401).end();
        return;
      }
      if (request.method === 'DELETE') {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"transactions":[],"unassigned":[]}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const dfx = new DfxHistoryClient(new URL(`http://127.0.0.1:${port}`));
      expect(await dfx.history(CREDENTIAL)).toEqual({ body: { transactions: [], unassigned: [] } });
      await expect(dfx.revoke(CREDENTIAL)).resolves.toBeUndefined();
      expect(seen).toEqual(['GET /v1/historyGrant/transactions', 'DELETE /v1/historyGrant/current']);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('uses the global fetch by default', async () => {
    const seen: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      seen.push(request.headers[DFX_CREDENTIAL_HEADER.toLowerCase()] as string | undefined);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"transactions":[],"unassigned":[]}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const dfx = new DfxHistoryClient(new URL(`http://127.0.0.1:${port}`));
      expect(await dfx.history(CREDENTIAL)).toEqual({ body: { transactions: [], unassigned: [] } });
      expect(seen).toEqual([CREDENTIAL]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
