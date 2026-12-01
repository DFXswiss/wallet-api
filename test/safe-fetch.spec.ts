import { SafeFetchService } from '../src/outbound/safe-fetch.service';

// SafeFetchService has no endpoint user since steps 4 and 7 of docs/sync-migration-plan.md; it moves into the sync
// service with step 9 and keeps its checks until then.
function safeFetchWith(resolver: { resolve: jest.Mock }, transport?: { request: jest.Mock }): SafeFetchService {
  return new SafeFetchService((transport ?? { request: jest.fn() }) as any, resolver as any);
}

const JSON_ONLY = { allowedContentTypes: ['application/json'] };

describe('SafeFetchService', () => {
  it('refuses a redirect onto a host outside the allowlist', async () => {
    const transport = {
      request: jest.fn(async () => ({
        status: 302,
        headers: { location: 'https://other.example/rates' },
        body: Buffer.alloc(0),
      })),
    };
    const resolver = { resolve: jest.fn(async () => ['8.8.8.8']) };
    const fetch = safeFetchWith(resolver, transport);
    await expect(
      fetch.fetch('https://prices.example.com/v1/rates', { allowedHosts: new Set(['prices.example.com']) }),
    ).rejects.toMatchObject({ status: 400 });
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect that stays on an allowed host', async () => {
    const transport = {
      request: jest
        .fn()
        .mockResolvedValueOnce({
          status: 302,
          headers: { location: 'https://Prices.Example.com/v2' },
          body: Buffer.alloc(0),
        })
        .mockResolvedValueOnce({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{"ok":true}'),
        }),
    };
    const resolver = { resolve: jest.fn(async () => ['8.8.8.8']) };
    const fetch = safeFetchWith(resolver, transport);
    await expect(
      fetch.fetchJson('https://prices.example.com/v1', { ...JSON_ONLY, allowedHosts: new Set(['prices.example.com']) }),
    ).resolves.toEqual({ ok: true });
    expect(transport.request).toHaveBeenCalledTimes(2);
  });

  it.each(['http://example.com/lnurl', 'https://127.0.0.1/lnurl'])(
    'refuses %s without opening a socket',
    async (url) => {
      const transport = { request: jest.fn() };
      await expect(safeFetchWith({ resolve: jest.fn() }, transport).fetchJson(url, JSON_ONLY)).rejects.toMatchObject({
        status: 400,
      });
      expect(transport.request).not.toHaveBeenCalled();
    },
  );

  it('allows a public IP literal without DNS', async () => {
    const transport = {
      request: jest.fn(async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
      })),
    };
    const resolver = { resolve: jest.fn() };
    await expect(safeFetchWith(resolver, transport).fetchJson('https://8.8.8.8/lnurl', JSON_ONLY)).resolves.toEqual({});
    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(transport.request).toHaveBeenCalledTimes(1);
  });
});
