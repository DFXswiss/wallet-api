import { Request } from 'express';
import { isIP } from 'node:net';

// The same rule as `getVerifiedIp` of the DFX API (src/shared/utils/ip.util.ts). Wallet API runs behind Cloudflare
// Tunnel -> front-api -> wallet-api, and front-api passes `CF-Connecting-IP` through unchanged.

const PRIVATE_IP_RANGES = [
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^127\./,
  /^169\.254\./,
  /^::1$/,
  /^fc00:/i,
  /^fe80:/i,
];

function isPrivateIp(ip: string): boolean {
  return PRIVATE_IP_RANGES.some((range) => range.test(ip));
}

function normalizeIp(ip: string): string {
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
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
 * 2. else the rightmost non-private IP of `X-Forwarded-For` (a reverse proxy appends the address it saw),
 * 3. else the socket address (`unknown` when there is none).
 */
export function getVerifiedIp(req: Request): string {
  const cfConnectingIp = getHeader(req, 'cf-connecting-ip');
  if (cfConnectingIp && isIP(cfConnectingIp)) return cfConnectingIp;

  const xff = getHeader(req, 'x-forwarded-for');
  if (xff) {
    const ips = xff.split(',').map((s) => normalizeIp(s.trim()));
    for (let i = ips.length - 1; i >= 0; i--) {
      if (isIP(ips[i]) && !isPrivateIp(ips[i])) return ips[i];
    }
  }

  return normalizeIp(req.socket?.remoteAddress ?? 'unknown');
}
