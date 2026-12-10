import { DFX_CREDENTIAL_HEADER } from '../../../src/sync/dfx/dfx-client';
import { DFX_MAX_ANSWER_BYTES, DfxApiError, DfxFiatClient } from '../../../src/sync/dfx/dfx-fiat-client';
import { SYNC_USER_AGENT } from '../../../src/sync/prices/http-json';

const BASE = new URL('https://api.example/prefix/');
const CREDENTIAL = 'read-credential';

function json(body: unknown, status = 200, contentType = 'application/json; charset=utf-8'): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DfxApiError);
    expect((error as Error).message).not.toContain(CREDENTIAL);
    return (error as DfxApiError).code;
  }
  throw new Error('expected a failure');
}

describe('DFX API fiat client', () => {
  it('reads the balances with the credential, no redirect, and a time limit', async () => {
    const fetch = jest.fn(async () =>
      json({
        balances: [{ currency: 'EUR', available: '1.00', reserved: '0', pending: '0' }],
        updated: '2026-12-08T10:00:00Z',
      }),
    );
    const client = new DfxFiatClient(BASE, fetch);
    const answer = await client.balances(CREDENTIAL);
    expect(answer.balances.EUR.available).toBe(100n);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example/prefix/v1/fiat-balance');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
    // The header of the DFX link credential, as the DFX link job sends it; nothing else of the account.
    expect(init.headers).toEqual({
      accept: 'application/json',
      'user-agent': SYNC_USER_AGENT,
      [DFX_CREDENTIAL_HEADER]: CREDENTIAL,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('reads a page of the history of one currency from a time', async () => {
    const fetch = jest.fn(async () => json([]));
    const page = await new DfxFiatClient(BASE, fetch).history(CREDENTIAL, 'CHF', new Date('2026-12-01T00:00:00Z'), 100);
    expect(page).toEqual({ movements: [], entries: 0, newest: null });
    const [url] = fetch.mock.calls[0] as unknown as [string];
    expect(url).toBe(
      'https://api.example/prefix/v1/fiat-balance/history?currency=CHF&from=2026-12-01T00%3A00%3A00.000Z&limit=100',
    );
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [404, 'http-404'],
    [503, 'http-503'],
  ])('names an answer %i %s', async (status, expected) => {
    const client = new DfxFiatClient(BASE, async () => json({ message: 'no' }, status));
    expect(await code(client.balances(CREDENTIAL))).toBe(expected);
  });

  it('names a failure without an answer, an answer without JSON, malformed JSON, and a malformed document', async () => {
    const failing = new DfxFiatClient(BASE, async () => {
      throw new TypeError('fetch failed');
    });
    expect(await code(failing.balances(CREDENTIAL))).toBe('unreachable');
    expect(await code(new DfxFiatClient(BASE, async () => json('<html>', 200, 'text/html')).balances(CREDENTIAL))).toBe(
      'no-json',
    );
    const noType = new Response('{}', { status: 200 });
    noType.headers.delete('content-type');
    expect(await code(new DfxFiatClient(BASE, async () => noType).balances(CREDENTIAL))).toBe('no-json');
    expect(await code(new DfxFiatClient(BASE, async () => json('{not json')).balances(CREDENTIAL))).toBe('malformed');
    expect(await code(new DfxFiatClient(BASE, async () => json({ balances: 1 })).balances(CREDENTIAL))).toBe(
      'malformed',
    );
    expect(
      await code(new DfxFiatClient(BASE, async () => json([{}])).history(CREDENTIAL, 'EUR', new Date(0), 10)),
    ).toBe('malformed');
  });

  it('stops reading an answer that is too large', async () => {
    const big = json(`[${'0,'.repeat(DFX_MAX_ANSWER_BYTES / 2)}0]`);
    expect(await code(new DfxFiatClient(BASE, async () => big).history(CREDENTIAL, 'EUR', new Date(0), 10))).toBe(
      'too-large',
    );
  });

  it('names a body that breaks off while it is read, and reads an answer without a body', async () => {
    const broken = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('reset'));
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    expect(await code(new DfxFiatClient(BASE, async () => broken).balances(CREDENTIAL))).toBe('unreachable');
    const empty = new Response(null, { status: 200, headers: { 'content-type': 'application/json' } });
    expect(await code(new DfxFiatClient(BASE, async () => empty).balances(CREDENTIAL))).toBe('malformed');
  });

  it('uses the global fetch by default', async () => {
    const original = global.fetch;
    const fetch = jest.fn(async () => json([]));
    global.fetch = fetch as unknown as typeof global.fetch;
    try {
      await new DfxFiatClient(BASE).history(CREDENTIAL, 'EUR', new Date(0), 1);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = original;
    }
  });
});
