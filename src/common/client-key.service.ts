import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { createHmac } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { getVerifiedIp } from './client-ip';

/** Label of the HMAC key derived from `WALLET_SESSION_SECRET`, so the stored key is no session MAC. */
const CLIENT_KEY_LABEL = 'wallet-api client key v1';

/**
 * The first four groups (the /64 prefix) of an IPv6 address, in lower case and without leading zeros. One
 * subscriber usually holds a whole /64, so counting single IPv6 addresses would give that subscriber 2^64 budgets.
 * Returns undefined for anything that is not an IPv6 address.
 */
export function ipv6Prefix64(ip: string): string | undefined {
  const address = ip.split('%')[0];
  if (!isIPv6(address)) {
    return undefined;
  }
  let text = address.toLowerCase();
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail === undefined ? [] : tail ? tail.split(':') : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups = tail === undefined ? headGroups : [...headGroups, ...Array(missing).fill('0'), ...tailGroups];
  return groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':');
}

/** The bucket a client is counted in: the IPv4 address, or the /64 prefix of an IPv6 address. */
export function clientBucket(ip: string): string {
  const prefix = ipv6Prefix64(ip);
  return prefix === undefined ? ip : `${prefix}::/64`;
}

/**
 * Turns the client IP of a request into the key under which per-client limits count it. The key is an HMAC of the
 * client bucket (see {@link clientBucket}) under a key derived from `WALLET_SESSION_SECRET`, so the database holds no
 * client address.
 */
@Injectable()
export class ClientKeyService {
  constructor(private readonly config: ConfigService) {}

  keyOf(request: Request): string {
    return this.keyOfIp(getVerifiedIp(request));
  }

  keyOfIp(ip: string): string {
    const secret = this.config.get<string>('WALLET_SESSION_SECRET') ?? '';
    const key = createHmac('sha256', secret).update(CLIENT_KEY_LABEL).digest();
    return createHmac('sha256', key).update(clientBucket(ip)).digest('hex');
  }
}
