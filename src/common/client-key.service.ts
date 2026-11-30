import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { createHmac } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { getVerifiedIp, normalizeIp } from './client-ip';

/** Label of the HMAC key derived from `WALLET_SESSION_SECRET`, so the stored key is no session MAC. */
const CLIENT_KEY_LABEL = 'wallet-api client key v1';

/** The eight groups of an IPv6 address, in lower case and without leading zeros; undefined for anything else. */
function ipv6Groups(ip: string): string[] | undefined {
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
  return groups.map((group) => parseInt(group, 16).toString(16));
}

/**
 * The first four groups (the /64 prefix) of an IPv6 address, in lower case and without leading zeros. One
 * subscriber usually holds a whole /64, so counting single IPv6 addresses would give that subscriber 2^64 budgets.
 * Returns undefined for anything that is not an IPv6 address.
 */
export function ipv6Prefix64(ip: string): string | undefined {
  return ipv6Groups(ip)?.slice(0, 4).join(':');
}

/** The first three groups (the /48 prefix) of an IPv6 address; undefined for anything that is not IPv6. */
export function ipv6Prefix48(ip: string): string | undefined {
  return ipv6Groups(ip)?.slice(0, 3).join(':');
}

/**
 * The bucket a client is counted in: the IPv4 address (also when written IPv4-mapped, `::ffff:a.b.c.d`), or the /64
 * prefix of an IPv6 address.
 */
export function clientBucket(ip: string): string {
  const normalized = normalizeIp(ip);
  const prefix = ipv6Prefix64(normalized);
  return prefix === undefined ? normalized : `${prefix}::/64`;
}

/**
 * The wider network an IPv6 client is also counted in: its /48 prefix, the usual size of one site's or one
 * subscriber's allocation (a /56 or /48 holds 256 or 65,536 /64 prefixes). Undefined for IPv4 and anything else.
 */
export function networkBucket(ip: string): string | undefined {
  const prefix = ipv6Prefix48(normalizeIp(ip));
  return prefix === undefined ? undefined : `${prefix}::/48`;
}

/** The per-client keys of one request: the client bucket, and for IPv6 also its /48 network (else null). */
export type ClientKeys = { key: string; networkKey: string | null };

/**
 * Turns the client IP of a request into the keys under which per-client limits count it. Each key is an HMAC of a
 * bucket (see {@link clientBucket} and {@link networkBucket}) under a key derived from `WALLET_SESSION_SECRET`, so
 * the database holds no client address.
 */
@Injectable()
export class ClientKeyService {
  constructor(private readonly config: ConfigService) {}

  keysOf(request: Request): ClientKeys {
    return this.keysOfIp(getVerifiedIp(request));
  }

  keysOfIp(ip: string): ClientKeys {
    const network = networkBucket(ip);
    return { key: this.mac(clientBucket(ip)), networkKey: network === undefined ? null : this.mac(network) };
  }

  private mac(bucket: string): string {
    const secret = this.config.get<string>('WALLET_SESSION_SECRET') ?? '';
    const key = createHmac('sha256', secret).update(CLIENT_KEY_LABEL).digest();
    return createHmac('sha256', key).update(bucket).digest('hex');
  }
}
