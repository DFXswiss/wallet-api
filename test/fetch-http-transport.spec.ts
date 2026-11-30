jest.mock('node:https', () => ({ request: jest.fn() }));

import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import { request as httpsRequest } from 'node:https';
import packageJson from '../package.json';
import { FetchHttpTransport, pinnedTlsTarget } from '../src/outbound/fetch-http-transport';
import { OUTBOUND_USER_AGENT, WALLET_API_VERSION, withDefaultUserAgent } from '../src/outbound/http-transport';
import { SafeFetchService } from '../src/outbound/safe-fetch.service';
import { PricesService } from '../src/prices/prices.service';

type FakeReply = { status: number; headers?: Record<string, string>; body?: string };
type PinnedOptions = { host: string; headers: Record<string, string>; lookup?: unknown };

const requestMock = httpsRequest as unknown as jest.Mock;

// Stands in for node:https. `reply` sees the request options, including the headers that would go on the wire.
function fakeHttps(reply: (options: PinnedOptions) => FakeReply): void {
  requestMock.mockImplementation((options: PinnedOptions, callback: (response: EventEmitter) => void) => {
    const outgoing = Object.assign(new EventEmitter(), {
      write: jest.fn(),
      end: () => {
        const answer = reply(options);
        const response = Object.assign(new EventEmitter(), {
          statusCode: answer.status,
          headers: answer.headers ?? {},
          destroy: jest.fn(),
        });
        setImmediate(() => {
          callback(response);
          if (answer.body !== undefined) {
            response.emit('data', Buffer.from(answer.body));
          }
          response.emit('end');
        });
      },
    });
    return outgoing;
  });
}

function headerNamed(headers: Record<string, string>, name: string): string | undefined {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

function userAgentKeys(headers: Record<string, string>): string[] {
  return Object.keys(headers).filter((key) => key.toLowerCase() === 'user-agent');
}

afterEach(() => {
  jest.restoreAllMocks();
  requestMock.mockReset();
});

describe('pinned TLS target', () => {
  it('brackets an IPv6 literal and omits SNI', () => {
    expect(pinnedTlsTarget(new URL('https://[2001:4860:4860::8888]/lnurl'))).toEqual({
      connectHost: '2001:4860:4860::8888',
      hostHeader: '[2001:4860:4860::8888]',
      servername: undefined,
    });
    expect(pinnedTlsTarget(new URL('https://[2001:4860:4860::8888]:8443/lnurl'))).toEqual({
      connectHost: '2001:4860:4860::8888',
      hostHeader: '[2001:4860:4860::8888]:8443',
      servername: undefined,
    });
  });

  it('uses a DNS name as the host header and as SNI', () => {
    expect(pinnedTlsTarget(new URL('https://example.com/path'))).toEqual({
      connectHost: 'example.com',
      hostHeader: 'example.com',
      servername: 'example.com',
    });
    expect(pinnedTlsTarget(new URL('https://example.com:8443/path')).hostHeader).toBe('example.com:8443');
  });

  it('omits SNI for an IPv4 literal', () => {
    expect(pinnedTlsTarget(new URL('https://8.8.8.8/dns'))).toEqual({
      connectHost: '8.8.8.8',
      hostHeader: '8.8.8.8',
      servername: undefined,
    });
  });
});

describe('outbound User-Agent', () => {
  it('names the service, the package version, and a contact URL', () => {
    expect(WALLET_API_VERSION).toBe(packageJson.version);
    expect(OUTBOUND_USER_AGENT).toBe(`DFX-wallet-api/${packageJson.version} (+https://dfx.swiss)`);
  });

  it('adds the default to missing headers and keeps the other headers', () => {
    expect(withDefaultUserAgent()).toEqual({ 'user-agent': OUTBOUND_USER_AGENT });
    const input = { accept: 'application/json' };
    expect(withDefaultUserAgent(input)).toEqual({ accept: 'application/json', 'user-agent': OUTBOUND_USER_AGENT });
    expect(input).toEqual({ accept: 'application/json' });
  });

  it('keeps an explicit User-Agent in any casing', () => {
    expect(withDefaultUserAgent({ 'User-Agent': 'custom/1' })).toEqual({ 'User-Agent': 'custom/1' });
    expect(withDefaultUserAgent({ 'user-agent': 'custom/2' })).toEqual({ 'user-agent': 'custom/2' });
  });

  it('sends the default User-Agent on an unpinned request', async () => {
    const upstream = new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(upstream);
    const response = await new FetchHttpTransport().request({
      url: 'https://rpc.example.com/',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(200);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect(init.headers).toEqual({ 'content-type': 'application/json', 'user-agent': OUTBOUND_USER_AGENT });
    expect(init.redirect).toBe('manual');
  });

  it('lets an explicit User-Agent win on an unpinned request', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }));
    await new FetchHttpTransport().request({ url: 'https://rpc.example.com/', headers: { 'User-Agent': 'custom/1' } });
    const headers = (fetchSpy.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(userAgentKeys(headers)).toEqual(['User-Agent']);
    expect(headers['User-Agent']).toBe('custom/1');
  });

  it('sends the default User-Agent on a pinned request and keeps the pinning', async () => {
    fakeHttps(() => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' }));
    const response = await new FetchHttpTransport().request({
      url: 'https://prices.example.com/v1/rates',
      headers: { accept: 'application/json' },
      pinAddresses: ['8.8.8.8'],
    });
    expect(Buffer.from(response.body).toString('utf8')).toBe('{"ok":true}');
    const options = requestMock.mock.calls[0][0] as PinnedOptions;
    expect(options.headers).toEqual({
      accept: 'application/json',
      'user-agent': OUTBOUND_USER_AGENT,
      host: 'prices.example.com',
    });
    expect(options.host).toBe('prices.example.com');
    expect(typeof options.lookup).toBe('function');
  });

  it('lets an explicit User-Agent win on a pinned request', async () => {
    fakeHttps(() => ({ status: 200, body: '' }));
    await new FetchHttpTransport().request({
      url: 'https://prices.example.com/v1/rates',
      headers: { 'User-Agent': 'custom/1' },
      pinAddresses: ['8.8.8.8'],
    });
    const options = requestMock.mock.calls[0][0] as PinnedOptions;
    expect(userAgentKeys(options.headers)).toEqual(['User-Agent']);
    expect(options.headers['User-Agent']).toBe('custom/1');
  });
});

describe('prices against a source that refuses requests without a User-Agent', () => {
  const PRICE_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd';
  const PRICE_BODY = '{"bitcoin":{"chf":80000,"eur":85000,"usd":95000}}';

  it('succeeds because the transport sends a descriptive User-Agent', async () => {
    const seenUserAgents: (string | undefined)[] = [];
    fakeHttps((options) => {
      const userAgent = headerNamed(options.headers, 'user-agent');
      seenUserAgents.push(userAgent);
      if (!userAgent) {
        return {
          status: 403,
          headers: { 'content-type': 'text/plain' },
          body: 'Please add a descriptive User-Agent to your request',
        };
      }
      return { status: 200, headers: { 'content-type': 'application/json' }, body: PRICE_BODY };
    });
    const resolver = { resolve: jest.fn(async () => ['8.8.8.8']) };
    const safeFetch = new SafeFetchService(new FetchHttpTransport(), resolver);
    const config = new ConfigService({ WALLET_PRICE_URL: PRICE_URL, WALLET_PRICE_HOSTS: 'api.coingecko.com' });

    await expect(new PricesService(config, safeFetch).prices()).resolves.toEqual(JSON.parse(PRICE_BODY));
    expect(seenUserAgents).toEqual([OUTBOUND_USER_AGENT]);
    const options = requestMock.mock.calls[0][0] as PinnedOptions;
    expect(options.host).toBe('api.coingecko.com');
    expect(typeof options.lookup).toBe('function');
  });

  it('still answers 502 when the source refuses the request', async () => {
    fakeHttps(() => ({ status: 403, headers: { 'content-type': 'text/plain' }, body: 'Forbidden' }));
    const resolver = { resolve: jest.fn(async () => ['8.8.8.8']) };
    const safeFetch = new SafeFetchService(new FetchHttpTransport(), resolver);
    const config = new ConfigService({ WALLET_PRICE_URL: PRICE_URL, WALLET_PRICE_HOSTS: 'api.coingecko.com' });

    await expect(new PricesService(config, safeFetch).prices()).rejects.toMatchObject({ status: 502 });
  });
});
