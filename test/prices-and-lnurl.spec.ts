import { allFamiliesOn } from './wallet-families.fixtures';
import { LnurlService } from '../src/lnurl/lnurl.service';
import { SafeFetchService } from '../src/outbound/safe-fetch.service';

function safeFetchWith(resolver: { resolve: jest.Mock }, transport?: { request: jest.Mock }): SafeFetchService {
  return new SafeFetchService((transport ?? { request: jest.fn() }) as any, resolver as any);
}

describe('safe fetch and LNURL configuration', () => {
  it('refuses a price redirect onto a host outside the allowlist', async () => {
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

  it('follows a redirect that stays on an allowed price host', async () => {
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
      fetch.fetchJson('https://prices.example.com/v1', {
        allowedContentTypes: ['application/json'],
        allowedHosts: new Set(['prices.example.com']),
      }),
    ).resolves.toEqual({ ok: true });
    expect(transport.request).toHaveBeenCalledTimes(2);
  });

  it('refuses an LNURL http URL without opening a socket', async () => {
    const transport = { request: jest.fn() };
    const service = new LnurlService(safeFetchWith({ resolve: jest.fn() }, transport), allFamiliesOn());
    await expect(service.resolve('http://example.com/lnurl')).rejects.toMatchObject({ status: 400 });
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('refuses a loopback LNURL URL without opening a socket', async () => {
    const transport = { request: jest.fn() };
    const service = new LnurlService(safeFetchWith({ resolve: jest.fn() }, transport), allFamiliesOn());
    await expect(service.resolve('https://127.0.0.1/lnurl')).rejects.toMatchObject({ status: 400 });
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('allows a public IP literal without DNS', async () => {
    const transport = {
      request: jest.fn(async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
      })),
    };
    const resolver = { resolve: jest.fn() };
    const service = new LnurlService(safeFetchWith(resolver, transport), allFamiliesOn());
    await expect(service.resolve('https://8.8.8.8/lnurl')).resolves.toEqual({});
    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it('refuses a lightning address local part containing a slash', async () => {
    const transport = { request: jest.fn() };
    const service = new LnurlService(safeFetchWith({ resolve: jest.fn() }, transport), allFamiliesOn());
    await expect(service.lightningAddress('a/b@example.com')).rejects.toMatchObject({ status: 400 });
    expect(transport.request).not.toHaveBeenCalled();
  });
});
