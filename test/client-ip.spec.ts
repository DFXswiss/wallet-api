import { Request } from 'express';
import { getVerifiedIp, isNonPublicIp, normalizeIp } from '../src/common/client-ip';
import {
  ClientKeyService,
  clientBucket,
  ipv6Prefix48,
  ipv6Prefix64,
  networkBucket,
} from '../src/common/client-key.service';
import { isolatedConfig } from './bitcoin-fixtures';

function request(headers: Record<string, string | string[]>, remoteAddress?: string): Request {
  return { headers, socket: remoteAddress === undefined ? undefined : { remoteAddress } } as unknown as Request;
}

describe('getVerifiedIp', () => {
  it('takes a valid CF-Connecting-IP first', () => {
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '203.0.113.5', 'x-forwarded-for': '198.51.100.1' }))).toBe(
      '203.0.113.5',
    );
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '2001:db8::1' }, '10.0.0.1'))).toBe('2001:db8::1');
    expect(getVerifiedIp(request({ 'cf-connecting-ip': ['203.0.113.6', '198.51.100.9'] }))).toBe('203.0.113.6');
  });

  it('falls back to the rightmost public X-Forwarded-For entry when CF-Connecting-IP is no IP', () => {
    expect(
      getVerifiedIp(
        request({ 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': '198.51.100.1, 203.0.113.9, 10.1.2.3' }),
      ),
    ).toBe('203.0.113.9');
    expect(getVerifiedIp(request({ 'x-forwarded-for': '::ffff:203.0.113.10:8080, 192.168.0.1' }))).toBe('203.0.113.10');
    expect(getVerifiedIp(request({ 'x-forwarded-for': '203.0.113.11:443' }))).toBe('203.0.113.11');
  });

  it('falls back to the socket address when no forwarded entry is public', () => {
    expect(
      getVerifiedIp(
        request(
          { 'x-forwarded-for': '10.0.0.1, 172.16.0.1, 192.168.1.1, 127.0.0.1, 169.254.1.1' },
          '::ffff:198.51.100.7',
        ),
      ),
    ).toBe('198.51.100.7');
    expect(getVerifiedIp(request({ 'x-forwarded-for': '::1, fc00::1, fe80::1, garbage' }, '198.51.100.8'))).toBe(
      '198.51.100.8',
    );
    expect(getVerifiedIp(request({}))).toBe('unknown');
  });
});

describe('client buckets', () => {
  it('keeps an IPv4 address and cuts an IPv6 address to its /64', () => {
    expect(clientBucket('203.0.113.5')).toBe('203.0.113.5');
    expect(clientBucket('unknown')).toBe('unknown');
    expect(clientBucket('2001:DB8:0001:0002:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(clientBucket('2001:db8:1:2::ffff')).toBe('2001:db8:1:2::/64');
    expect(clientBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('expands every IPv6 notation to the same prefix', () => {
    expect(ipv6Prefix64('2001:db8::')).toBe('2001:db8:0:0');
    expect(ipv6Prefix64('::')).toBe('0:0:0:0');
    expect(ipv6Prefix64('::1')).toBe('0:0:0:0');
    expect(ipv6Prefix64('1:2:3:4:5:6:7:8')).toBe('1:2:3:4');
    expect(ipv6Prefix64('1:2:3:4:5:6:1.2.3.4')).toBe('1:2:3:4');
    expect(ipv6Prefix64('::1.2.3.4')).toBe('0:0:0:0');
    expect(ipv6Prefix64('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0');
    expect(ipv6Prefix64('203.0.113.5')).toBeUndefined();
    expect(ipv6Prefix64('nope')).toBeUndefined();
    expect(ipv6Prefix48('2001:db8:1:2::1')).toBe('2001:db8:1');
    expect(ipv6Prefix48('203.0.113.5')).toBeUndefined();
  });

  it('counts an IPv4-mapped address as its IPv4 address', () => {
    expect(clientBucket('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(clientBucket('::FFFF:203.0.113.5')).toBe('203.0.113.5');
    expect(networkBucket('::ffff:203.0.113.5')).toBeUndefined();
  });

  it('puts an IPv6 client into its /48 network and an IPv4 client into none', () => {
    expect(networkBucket('2001:db8:1:2::1')).toBe('2001:db8:1::/48');
    expect(networkBucket('2001:db8:1:ffff::1')).toBe('2001:db8:1::/48');
    expect(networkBucket('203.0.113.5')).toBeUndefined();
    expect(networkBucket('unknown')).toBeUndefined();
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
    '192.168.1.1',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'FDFF::1',
    'fe80::1',
    'febf::1',
  ])('treats %s as non-public', (ip) => {
    expect(isNonPublicIp(ip)).toBe(true);
    expect(getVerifiedIp(request({ 'x-forwarded-for': `203.0.113.40, ${ip}` }))).toBe('203.0.113.40');
  });

  it.each(['100.63.255.255', '100.128.0.1', '172.32.0.1', '203.0.113.5', '2001:db8::1', 'fc::1', 'fec0::1', 'fe8::1'])(
    'treats %s as public',
    (ip) => {
      expect(isNonPublicIp(ip)).toBe(false);
    },
  );

  it('normalizes CF-Connecting-IP like the other sources', () => {
    expect(getVerifiedIp(request({ 'cf-connecting-ip': '::ffff:203.0.113.5' }))).toBe('203.0.113.5');
    expect(getVerifiedIp(request({ 'cf-connecting-ip': ' 203.0.113.6 ' }))).toBe('203.0.113.6');
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
  });
});

describe('ClientKeyService', () => {
  const service = new ClientKeyService(isolatedConfig({ WALLET_SESSION_SECRET: 'k'.repeat(32) }));

  it('derives one stable key per bucket and never the address itself', () => {
    const keys = service.keysOf(request({ 'cf-connecting-ip': '203.0.113.5' }));
    expect(keys.key).toMatch(/^[0-9a-f]{64}$/);
    expect(keys.networkKey).toBeNull();
    expect(keys).toEqual(service.keysOfIp('203.0.113.5'));
    expect(keys).toEqual(service.keysOfIp('::ffff:203.0.113.5'));
    expect(keys.key).not.toBe(service.keysOfIp('203.0.113.6').key);
    const v6 = service.keysOfIp('2001:db8:1:2::1');
    expect(v6).toEqual(service.keysOfIp('2001:db8:1:2:ffff::9'));
    expect(v6.networkKey).toMatch(/^[0-9a-f]{64}$/);
    expect(v6.networkKey).not.toBe(v6.key);
    const sibling = service.keysOfIp('2001:db8:1:3::1');
    expect(sibling.key).not.toBe(v6.key);
    expect(sibling.networkKey).toBe(v6.networkKey);
    expect(service.keysOfIp('2001:db8:2:2::1').networkKey).not.toBe(v6.networkKey);
  });

  it('depends on the secret', () => {
    const other = new ClientKeyService(isolatedConfig({ WALLET_SESSION_SECRET: 'z'.repeat(32) }));
    expect(other.keysOfIp('203.0.113.5').key).not.toBe(service.keysOfIp('203.0.113.5').key);
    const unset = new ClientKeyService(isolatedConfig({}));
    expect(unset.keysOfIp('203.0.113.5').key).toMatch(/^[0-9a-f]{64}$/);
  });
});
