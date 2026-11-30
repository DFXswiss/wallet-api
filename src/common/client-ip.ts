import { Request } from 'express';
import { BlockList, isIP, isIPv4, isIPv6 } from 'node:net';

// The rule of `getVerifiedIp` of the DFX API (src/shared/utils/ip.util.ts). Wallet API runs behind Cloudflare
// Tunnel -> front-api -> wallet-api, and front-api passes `CF-Connecting-IP` through unchanged. Differences, all
// because this address keys a rate limit: every source is normalized the same way (brackets, a port, and an IPv6 zone
// are dropped; an IPv4-mapped IPv6 address, in dotted or hex form, becomes its IPv4 address), and the ranges skipped
// in `X-Forwarded-For` are checked on the parsed address against the list below rather than on its spelling.

/**
 * IPv4 ranges that are not a client's public address: the entries of the IANA IPv4 special-purpose address registry
 * that are not globally reachable (as of 2026-11), plus multicast and the reserved 240.0.0.0/4. 192.0.0.0/24 is not
 * public except for {@link PUBLIC_IPV4_EXCEPTIONS}.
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
  ['192.88.99.2', 32],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * IPv6 ranges that are not a client's public address: the entries of the IANA IPv6 special-purpose address registry
 * that are not globally reachable (as of 2026-11; IPv4-mapped addresses are converted to IPv4 before, see
 * {@link normalizeIp}), plus the deprecated IPv4-compatible ::/96 and IPv4-translated ::ffff:0:0:0/96 forms, the
 * deprecated site-local fec0::/10, and multicast ff00::/8. 2001::/23 is not public except for
 * {@link PUBLIC_IPV6_EXCEPTIONS}.
 */
export const NON_PUBLIC_IPV6_RANGES: ReadonlyArray<[string, number]> = [
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['100:0:0:1::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

/** The allocations inside 192.0.0.0/24 that the IANA registry lists as globally reachable. */
export const PUBLIC_IPV4_EXCEPTIONS: ReadonlyArray<[string, number]> = [
  ['192.0.0.9', 32],
  ['192.0.0.10', 32],
];

/** The allocations inside 2001::/23 that the IANA registry lists as globally reachable. */
export const PUBLIC_IPV6_EXCEPTIONS: ReadonlyArray<[string, number]> = [
  ['2001:1::1', 128],
  ['2001:1::2', 128],
  ['2001:1::3', 128],
  ['2001:3::', 32],
  ['2001:4:112::', 48],
  ['2001:20::', 28],
  ['2001:30::', 28],
];

const NON_PUBLIC = new BlockList();
NON_PUBLIC_IPV4_RANGES.forEach(([address, prefix]) => NON_PUBLIC.addSubnet(address, prefix, 'ipv4'));
NON_PUBLIC_IPV6_RANGES.forEach(([address, prefix]) => NON_PUBLIC.addSubnet(address, prefix, 'ipv6'));
const PUBLIC_EXCEPTIONS = new BlockList();
PUBLIC_IPV4_EXCEPTIONS.forEach(([address, prefix]) => PUBLIC_EXCEPTIONS.addSubnet(address, prefix, 'ipv4'));
PUBLIC_IPV6_EXCEPTIONS.forEach(([address, prefix]) => PUBLIC_EXCEPTIONS.addSubnet(address, prefix, 'ipv6'));

/** Cloudflare's Pseudo IPv4 (in "Overwrite headers" mode) puts an address of this range into `CF-Connecting-IP`. */
const PSEUDO_IPV4 = new BlockList();
PSEUDO_IPV4.addSubnet('240.0.0.0', 4, 'ipv4');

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

/** The RFC 5952 text of eight IPv6 groups: lower case, no leading zeros, the first longest run of zeros as `::`. */
function canonicalIpv6(groups: number[]): string {
  let bestStart = -1;
  let bestLength = 1;
  for (let start = 0; start < 8; start += 1) {
    let length = 0;
    while (start + length < 8 && groups[start + length] === 0) {
      length += 1;
    }
    if (length > bestLength) {
      bestStart = start;
      bestLength = length;
    }
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestStart < 0) {
    return hex.join(':');
  }
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`;
}

/**
 * One address in one spelling: surrounding space, `[...]` brackets, a port after an IPv4 address or after `]`, and an
 * IPv6 zone (`%eth0`) are dropped, an IPv4-mapped IPv6 address (`::ffff:a.b.c.d` or `::ffff:a00:1`, any case)
 * becomes its IPv4 address, and any other IPv6 address is written in its RFC 5952 form. Anything that is no IP address
 * afterwards is returned as it is.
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
  if (!groups) {
    return ip;
  }
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return canonicalIpv6(groups);
}

/** True for an address in one of the non-public ranges above; false for a public address and for no address. */
export function isNonPublicIp(raw: string): boolean {
  const ip = normalizeIp(raw);
  if (isIPv4(ip)) {
    return NON_PUBLIC.check(ip, 'ipv4') && !PUBLIC_EXCEPTIONS.check(ip, 'ipv4');
  }
  if (isIPv6(ip)) {
    return NON_PUBLIC.check(ip, 'ipv6') && !PUBLIC_EXCEPTIONS.check(ip, 'ipv6');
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
 * 1. `CF-Connecting-IP` when it is an IP address (set by Cloudflare Tunnel, the only entry point to the origin); when
 *    it is a Cloudflare Pseudo IPv4 address (240.0.0.0/4) and `CF-Connecting-IPv6` holds an IPv6 address, that one,
 * 2. else the rightmost public IP of `X-Forwarded-For` (a reverse proxy appends the address it saw),
 * 3. else the socket address (`unknown` when there is none).
 */
export function getVerifiedIp(req: Request): string {
  const cfConnectingIp = getHeader(req, 'cf-connecting-ip');
  if (cfConnectingIp) {
    const ip = normalizeIp(cfConnectingIp);
    if (isIPv4(ip) && PSEUDO_IPV4.check(ip, 'ipv4')) {
      const real = normalizeIp(getHeader(req, 'cf-connecting-ipv6') ?? '');
      if (isIPv6(real)) return real;
    }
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
