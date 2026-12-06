import { Request } from 'express';
import {
  NON_PUBLIC_IPV4_RANGES,
  NON_PUBLIC_IPV6_RANGES,
  PUBLIC_IPV4_EXCEPTIONS,
  PUBLIC_IPV6_EXCEPTIONS,
  getVerifiedIp,
  ipv6Groups,
  isNonPublicIp,
  isPublicIp,
  normalizeIp,
} from '../src/common/client-ip';
import {
  ClientKeyService,
  clientBucket,
  ipv6Prefix48,
  ipv6Prefix64,
  networkBucket,
} from '../src/common/client-key.service';
import { isolatedConfig } from './bitcoin-fixtures';

// Public addresses (outside every documentation and special-purpose range).
const V4 = '81.2.69.160';
const V4_OTHER = '81.2.69.161';
const V6 = '2a01:4f8:1:2::1';

function request(headers: Record<string, string | string[]>, remoteAddress?: string): Request {
  return { headers, socket: remoteAddress === undefined ? undefined : { remoteAddress } } as unknown as Request;
}

describe('getVerifiedIp', () => {
  it('takes a valid CF-Connecting-IP first, normalized', () => {
    expect(getVerifiedIp(request({ 'cf-connecting-ip': V4, 'x-forwarded-for': V4_OTHER }))).toBe(V4);
    expect(getVerifiedIp(request({ 'cf-connecting-ip': V6 }, '10.0.0.1'))).toBe(V6);
    expect(getVerifiedIp(request({ 'cf-connecting-ip': [V4, V4_OTHER] }))).toBe(V4);
    expect(getVerifiedIp(request({ 'cf-connecting-ip': `::ffff:${V4}` }))).toBe(V4);
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '::ffff:5102:45a0' }))).toBe(V4);
    expect(getVerifiedIp(request({ 'cf-connecting-ip': ` ${V4} ` }))).toBe(V4);
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '[2A01:4F8:1:2::1]' }))).toBe(V6);
  });

  it('falls back to the rightmost public X-Forwarded-For entry when CF-Connecting-IP is no IP', () => {
    expect(
      getVerifiedIp(request({ 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': `${V4_OTHER}, ${V4}, 10.1.2.3` })),
    ).toBe(V4);
    expect(getVerifiedIp(request({ 'x-forwarded-for': `::ffff:${V4}, 192.168.0.1` }))).toBe(V4);
    expect(getVerifiedIp(request({ 'x-forwarded-for': `${V4}:443` }))).toBe(V4);
    expect(getVerifiedIp(request({ 'x-forwarded-for': `${V4_OTHER}, [${V6}]:443` }))).toBe(V6);
    expect(getVerifiedIp(request({ 'x-forwarded-for': `${V4_OTHER}, [${V6}]` }))).toBe(V6);
    expect(getVerifiedIp(request({ 'x-forwarded-for': `${V4_OTHER}, fe80::1%eth0` }))).toBe(V4_OTHER);
  });

  it('falls back to the socket address when no forwarded entry is public', () => {
    expect(
      getVerifiedIp(
        request({ 'x-forwarded-for': '10.0.0.1, 172.16.0.1, 192.168.1.1, 127.0.0.1, ::ffff:a00:1' }, `::ffff:${V4}`),
      ),
    ).toBe(V4);
    expect(getVerifiedIp(request({ 'x-forwarded-for': '::1, fc00::1, fe80::1, garbage' }, V4_OTHER))).toBe(V4_OTHER);
    expect(getVerifiedIp(request({}))).toBe('unknown');
  });
});

describe('normalizeIp', () => {
  it.each([
    [`::ffff:${V4}`, V4],
    [`::FFFF:${V4}`, V4],
    ['::ffff:5102:45a0', V4],
    ['0:0:0:0:0:ffff:5102:45a0', V4],
    [`${V4}:8080`, V4],
    [`[${V6}]:443`, V6],
    [`[${V6}]`, V6],
    ['FE80::1%eth0', 'fe80::1'],
    ['2A01:4F8::1', '2a01:4f8::1'],
    ['2002:0a00:0001::1', '2002:a00:1::1'],
    ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
    ['1:0:0:2:0:0:0:3', '1:0:0:2::3'],
    ['1:2:3:4:5:6:7:0', '1:2:3:4:5:6:7:0'],
    ['0:0:0:0:0:0:0:0', '::'],
    [' unknown ', 'unknown'],
    ['[not-an-ip]', 'not-an-ip'],
  ])('normalizes %s to %s', (raw, expected) => {
    expect(normalizeIp(raw)).toBe(expected);
  });
});

describe('non-public ranges', () => {
  it.each([
    '0.1.2.3',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::ffff:a00:1',
    `::ffff:10.0.0.1`,
    '2001:db8::1',
    '64:ff9b:1::1',
    '100::1',
    '100:0:0:1::5',
    '2001::1',
    '2001:2::1',
    '2001:10::1',
    '2001:100::1',
    '::1.2.3.4',
    '::ffff:0:102:304',
    '192.88.99.2',
    '3fff::1',
    '5f00::1',
    'fc00::1',
    'fd12:3456::1',
    'FDFF::1',
    'fe80::1',
    'febf::1',
    'fec0::1',
    'ff02::1',
  ])('treats %s as non-public', (ip) => {
    expect(isNonPublicIp(ip)).toBe(true);
    expect(isPublicIp(ip)).toBe(false);
    expect(getVerifiedIp(request({ 'x-forwarded-for': `${V4}, ${ip}` }))).toBe(V4);
  });

  it.each([
    V4,
    '100.63.255.255',
    '100.128.0.1',
    '172.32.0.1',
    '198.20.0.1',
    '223.255.255.255',
    V6,
    'fc::1',
    'fe8::1',
    '64:ff9b::81.2.69.160',
    '2001:1::1',
    '2001:1::3',
    '2001:3::1',
    '2001:4:112::1',
    '2001:20::1',
    '2001:30::1',
    '192.88.99.1',
    '192.0.0.9',
    '192.0.0.10',
    '4000::1',
  ])('treats %s as public', (ip) => {
    expect(isNonPublicIp(ip)).toBe(false);
    expect(isPublicIp(ip)).toBe(true);
  });

  it('treats no address as neither', () => {
    expect(isNonPublicIp('unknown')).toBe(false);
    expect(isPublicIp('unknown')).toBe(false);
  });

  it('lists every range once and keeps the exceptions inside 2001::/23', () => {
    expect(new Set(NON_PUBLIC_IPV4_RANGES.map(([address]) => address)).size).toBe(NON_PUBLIC_IPV4_RANGES.length);
    expect(new Set(NON_PUBLIC_IPV6_RANGES.map(([address]) => address)).size).toBe(NON_PUBLIC_IPV6_RANGES.length);
    for (const [address] of PUBLIC_IPV6_EXCEPTIONS) {
      expect(address.startsWith('2001:')).toBe(true);
      expect(isPublicIp(address)).toBe(true);
    }
    for (const [address] of PUBLIC_IPV4_EXCEPTIONS) {
      expect(address.startsWith('192.0.0.')).toBe(true);
      expect(isPublicIp(address)).toBe(true);
    }
    expect(isPublicIp('192.0.0.8')).toBe(false);
  });

  it('takes CF-Connecting-IPv6 when CF-Connecting-IP is a Cloudflare Pseudo IPv4 address', () => {
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '240.16.0.1', 'cf-connecting-ipv6': V6 }))).toBe(V6);
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '240.16.0.1', 'cf-connecting-ipv6': 'garbage' }))).toBe(
      '240.16.0.1',
    );
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '240.16.0.1' }))).toBe('240.16.0.1');
    expect(getVerifiedIp(request({ 'cf-connecting-ip': V4, 'cf-connecting-ipv6': V6 }))).toBe(V4);
  });
});

describe('client buckets', () => {
  it('keeps an IPv4 address and cuts an IPv6 address to its /64', () => {
    expect(clientBucket(V4)).toBe(V4);
    expect(clientBucket('unknown')).toBe('unknown');
    expect(clientBucket('2A01:04F8:0001:0002:aaaa::1')).toBe('2a01:4f8:1:2::/64');
    expect(clientBucket('2a01:4f8:1:2::ffff')).toBe('2a01:4f8:1:2::/64');
    expect(clientBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('expands every IPv6 notation to the same prefix', () => {
    expect(ipv6Groups('::')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(ipv6Groups('nope')).toBeUndefined();
    expect(ipv6Prefix64('2a01:4f8::')).toBe('2a01:4f8:0:0');
    expect(ipv6Prefix64('::1')).toBe('0:0:0:0');
    expect(ipv6Prefix64('1:2:3:4:5:6:7:8')).toBe('1:2:3:4');
    expect(ipv6Prefix64('1:2:3:4:5:6:1.2.3.4')).toBe('1:2:3:4');
    expect(ipv6Prefix64('::1.2.3.4')).toBe('0:0:0:0');
    expect(ipv6Prefix64('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0');
    expect(ipv6Prefix64(V4)).toBeUndefined();
    expect(ipv6Prefix48('2a01:4f8:1:2::1')).toBe('2a01:4f8:1');
    expect(ipv6Prefix48(V4)).toBeUndefined();
  });

  it('counts an IPv4-mapped address as its IPv4 address, in both spellings', () => {
    expect(clientBucket(`::ffff:${V4}`)).toBe(V4);
    expect(clientBucket('::ffff:5102:45a0')).toBe(V4);
    expect(networkBucket(`::ffff:${V4}`)).toBe('81.2.69.0/24');
    expect(networkBucket('::ffff:5102:45a0')).toBe('81.2.69.0/24');
  });

  it('puts an IPv6 client into its /48 network and an IPv4 client into its /24', () => {
    expect(networkBucket('2a01:4f8:1:2::1')).toBe('2a01:4f8:1::/48');
    expect(networkBucket('2a01:4f8:1:ffff::1')).toBe('2a01:4f8:1::/48');
    expect(networkBucket(V4)).toBe('81.2.69.0/24');
    expect(networkBucket('81.2.69.0')).toBe('81.2.69.0/24');
    expect(networkBucket(`${V4}:443`)).toBe('81.2.69.0/24');
    expect(networkBucket('81.2.70.160')).toBe('81.2.70.0/24');
    expect(networkBucket('unknown')).toBeUndefined();
  });
});

describe('ClientKeyService', () => {
  const service = new ClientKeyService(isolatedConfig({ WALLET_SESSION_SECRET: 'k'.repeat(32) }));

  it('derives one stable key per bucket and never the address itself', () => {
    const keys = service.keysOf(request({ 'cf-connecting-ip': V4 }));
    expect(keys?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(keys?.networkKey).toMatch(/^[0-9a-f]{64}$/);
    expect(keys?.networkKey).not.toBe(keys?.key);
    expect(keys).toEqual(service.keysOfIp(V4));
    expect(keys).toEqual(service.keysOfIp(`::ffff:${V4}`));
    expect(keys?.key).not.toBe(service.keysOfIp(V4_OTHER).key);
    expect(service.keysOfIp(V4_OTHER).networkKey).toBe(keys?.networkKey);
    expect(service.keysOfIp('81.2.70.160').networkKey).not.toBe(keys?.networkKey);
    expect(service.keysOfIp('unknown')).toEqual({ key: expect.stringMatching(/^[0-9a-f]{64}$/), networkKey: null });
    const v6 = service.keysOfIp('2a01:4f8:1:2::1');
    expect(v6).toEqual(service.keysOfIp('2a01:4f8:1:2:ffff::9'));
    expect(v6.networkKey).toMatch(/^[0-9a-f]{64}$/);
    expect(v6.networkKey).not.toBe(v6.key);
    const sibling = service.keysOfIp('2a01:4f8:1:3::1');
    expect(sibling.key).not.toBe(v6.key);
    expect(sibling.networkKey).toBe(v6.networkKey);
    expect(service.keysOfIp('2a01:4f8:2:2::1').networkKey).not.toBe(v6.networkKey);
  });

  it('answers no keys when no public client address is known', () => {
    expect(service.keysOf(request({}, '10.0.0.5'))).toBeNull();
    expect(service.keysOf(request({}))).toBeNull();
    expect(service.keysOf(request({ 'cf-connecting-ip': '10.0.0.5' }))).toBeNull();
  });

  it('depends on the secret and refuses a missing or short one', () => {
    const other = new ClientKeyService(isolatedConfig({ WALLET_SESSION_SECRET: 'z'.repeat(32) }));
    expect(other.keysOfIp(V4).key).not.toBe(service.keysOfIp(V4).key);
    expect(() => new ClientKeyService(isolatedConfig({}))).toThrow(/at least 32 characters/);
    expect(() => new ClientKeyService(isolatedConfig({ WALLET_SESSION_SECRET: 'short' }))).toThrow(
      /at least 32 characters/,
    );
  });
});
