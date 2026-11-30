import { Request } from 'express';
import { isIP } from 'node:net';

// The rule of `getVerifiedIp` of the DFX API (src/shared/utils/ip.util.ts). Wallet API runs behind Cloudflare
// Tunnel -> front-api -> wallet-api, and front-api passes `CF-Connecting-IP` through unchanged. Two differences, both
// because this address keys a rate limit: `CF-Connecting-IP` is normalized like the other sources (an IPv4-mapped
// IPv6 address becomes its IPv4 address), and the non-public ranges are complete (all of fc00::/7 and fe80::/10,
// carrier-grade NAT 100.64.0.0/10, and 0.0.0.0/8), so a proxy's internal address is never taken as the client.

const NON_PUBLIC_IP_RANGES = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^::1?$/,
  /^f[cd][0-9a-f]{2}:/i,
  /^fe[89ab][0-9a-f]:/i,
];

export function isNonPublicIp(ip: string): boolean {
  return NON_PUBLIC_IP_RANGES.some((range) => range.test(ip));
}

/** Drops an IPv4-mapped IPv6 prefix (`::ffff:`, any case) and a port after an IPv4 address. */
export function normalizeIp(ip: string): string {
  if (/^::ffff:\d+\.\d+\.\d+\.\d+(:\d+)?$/i.test(ip)) ip = ip.slice(7);
  const portMatch = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(ip);
  if (portMatch) ip = portMatch[1];
  return ip;
}

function getHeader(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  if (!value) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The client IP of a request:
 * 1. `CF-Connecting-IP` when it is an IP address (set by Cloudflare Tunnel, the only entry point to the origin),
 * 2. else the rightmost public IP of `X-Forwarded-For` (a reverse proxy appends the address it saw),
 * 3. else the socket address (`unknown` when there is none).
 */
export function getVerifiedIp(req: Request): string {
  const cfConnectingIp = getHeader(req, 'cf-connecting-ip');
  if (cfConnectingIp) {
    const ip = normalizeIp(cfConnectingIp.trim());
    if (isIP(ip)) return ip;
  }

  const xff = getHeader(req, 'x-forwarded-for');
  if (xff) {
    const ips = xff.split(',').map((s) => normalizeIp(s.trim()));
    for (let i = ips.length - 1; i >= 0; i--) {
      if (isIP(ips[i]) && !isNonPublicIp(ips[i])) return ips[i];
    }
  }

  return normalizeIp(req.socket?.remoteAddress ?? 'unknown');
}
