import { Request } from 'express';
import { BlockList, isIP, isIPv4, isIPv6 } from 'node:net';

// The rule of `getVerifiedIp` of the DFX API (src/shared/utils/ip.util.ts). Wallet API runs behind Cloudflare
// Tunnel -> front-api -> wallet-api, and front-api passes `CF-Connecting-IP` through unchanged. Differences, all
// because this address keys a rate limit: every source is normalized the same way (brackets, a port, and an IPv6 zone
// are dropped; an IPv4-mapped IPv6 address, in dotted or hex form, becomes its IPv4 address), and the ranges skipped
// in `X-Forwarded-For` are checked on the parsed address against the list below rather than on its spelling.

/**
 * IPv4 ranges that are not a client's public address: the entries of the IANA IPv4 special-purpose address registry
 * that are not globally reachable, plus multicast and the reserved 240.0.0.0/4.
 */
export const NON_PUBLIC_IPV4_RANGES: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * IPv6 ranges that are not a client's public address: the entries of the IANA IPv6 special-purpose address registry
 * that are not globally reachable (IPv4-mapped addresses are converted to IPv4 before, see {@link normalizeIp}), plus
 * the deprecated site-local fec0::/10 and multicast ff00::/8.
 */
export const NON_PUBLIC_IPV6_RANGES: ReadonlyArray<[string, number]> = [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:db8::', 32],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

const NON_PUBLIC = new BlockList();
NON_PUBLIC_IPV4_RANGES.forEach(([address, prefix]) => NON_PUBLIC.addSubnet(address, prefix, 'ipv4'));
NON_PUBLIC_IPV6_RANGES.forEach(([address, prefix]) => NON_PUBLIC.addSubnet(address, prefix, 'ipv6'));

/** The eight groups of an IPv6 address as numbers; undefined for anything that is not one. */
export function ipv6Groups(ip: string): number[] | undefined {
  if (!isIPv6(ip)) {
    return undefined;
  }
  let text = ip.toLowerCase();
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? headGroups
      : [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups];
  return groups.map((group) => parseInt(group, 16));
}

/**
 * One address in one spelling: surrounding space, `[...]` brackets, a port after an IPv4 address or after `]`, and an
 * IPv6 zone (`%eth0`) are dropped, and an IPv4-mapped IPv6 address (`::ffff:a.b.c.d` or `::ffff:a00:1`, any case)
 * becomes its IPv4 address. Anything that is no IP address afterwards is returned as it is.
 */
export function normalizeIp(raw: string): string {
  let ip = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) {
    ip = bracketed[1];
  }
  const v4WithPort = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(ip);
  if (v4WithPort) {
    ip = v4WithPort[1];
  }
  const zone = ip.indexOf('%');
  if (zone > 0 && isIPv6(ip.slice(0, zone))) {
    ip = ip.slice(0, zone);
  }
  const groups = ipv6Groups(ip);
  if (groups && groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return isIPv6(ip) ? ip.toLowerCase() : ip;
}

/** True for an address in one of the non-public ranges above; false for a public address and for no address. */
export function isNonPublicIp(raw: string): boolean {
  const ip = normalizeIp(raw);
  if (isIPv4(ip)) {
    return NON_PUBLIC.check(ip, 'ipv4');
  }
  if (isIPv6(ip)) {
    return NON_PUBLIC.check(ip, 'ipv6');
  }
  return false;
}

/** True when `ip` is an IP address outside the non-public ranges, so it can key a per-client limit. */
export function isPublicIp(ip: string): boolean {
  return isIP(normalizeIp(ip)) !== 0 && !isNonPublicIp(ip);
}

function getHeader(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  if (!value) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The client IP of a request, normalized (see {@link normalizeIp}):
 * 1. `CF-Connecting-IP` when it is an IP address (set by Cloudflare Tunnel, the only entry point to the origin),
 * 2. else the rightmost public IP of `X-Forwarded-For` (a reverse proxy appends the address it saw),
 * 3. else the socket address (`unknown` when there is none).
 */
export function getVerifiedIp(req: Request): string {
  const cfConnectingIp = getHeader(req, 'cf-connecting-ip');
  if (cfConnectingIp) {
    const ip = normalizeIp(cfConnectingIp);
    if (isIP(ip)) return ip;
  }

  const xff = getHeader(req, 'x-forwarded-for');
  if (xff) {
    const ips = xff.split(',').map(normalizeIp);
    for (let i = ips.length - 1; i >= 0; i--) {
      if (isIP(ips[i]) && !isNonPublicIp(ips[i])) return ips[i];
    }
  }

  return normalizeIp(req.socket?.remoteAddress ?? 'unknown');
}
