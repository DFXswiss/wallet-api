import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { createHmac } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { getVerifiedIp, ipv6Groups, isPublicIp, normalizeIp } from './client-ip';

/** Label of the HMAC key derived from `WALLET_SESSION_SECRET`, so the stored key is no session MAC. */
const CLIENT_KEY_LABEL = 'wallet-api client key v1';

/**
 * The first four groups (the /64 prefix) of an IPv6 address, in lower case and without leading zeros. One
 * subscriber usually holds a whole /64, so counting single IPv6 addresses would give that subscriber 2^64 budgets.
 * Returns undefined for anything that is not an IPv6 address.
 */
export function ipv6Prefix64(ip: string): string | undefined {
  return ipv6Groups(ip)
    ?.slice(0, 4)
    .map((group) => group.toString(16))
    .join(':');
}

/** The first three groups (the /48 prefix) of an IPv6 address; undefined for anything that is not IPv6. */
export function ipv6Prefix48(ip: string): string | undefined {
  return ipv6Groups(ip)
    ?.slice(0, 3)
    .map((group) => group.toString(16))
    .join(':');
}

/**
 * The bucket a client is counted in: the IPv4 address (also when written IPv4-mapped), or the /64 prefix of an IPv6
 * address.
 */
export function clientBucket(ip: string): string {
  const normalized = normalizeIp(ip);
  const prefix = ipv6Prefix64(normalized);
  return prefix === undefined ? normalized : `${prefix}::/64`;
}

/**
 * The wider network a client is also counted in: the /24 of an IPv4 address (also when written IPv4-mapped), or the
 * /48 prefix of an IPv6 address. Undefined for anything that is no IP address.
 */
export function networkBucket(ip: string): string | undefined {
  const normalized = normalizeIp(ip);
  if (isIPv4(normalized)) {
    return `${normalized.split('.').slice(0, 3).join('.')}.0/24`;
  }
  const prefix = ipv6Prefix48(normalized);
  return prefix === undefined ? undefined : `${prefix}::/48`;
}

/** The per-client keys of one request: the client bucket and its network (see {@link networkBucket}). */
export type ClientKeys = { key: string; networkKey: string | null };

/**
 * Turns the client IP of a request into the keys under which per-client limits count it. Each key is an HMAC of a
 * bucket (see {@link clientBucket} and {@link networkBucket}) under a key derived from `WALLET_SESSION_SECRET`, so
 * the database holds no client address. Throws at construction when the secret is missing or shorter than 32
 * characters, like `SessionService`.
 */
@Injectable()
export class ClientKeyService {
  private readonly hmacKey: Buffer;

  constructor(config: ConfigService) {
    const secret = config.get<string>('WALLET_SESSION_SECRET');
    if (!secret || secret.length < 32) {
      throw new Error('WALLET_SESSION_SECRET must contain at least 32 characters');
    }
    this.hmacKey = createHmac('sha256', secret).update(CLIENT_KEY_LABEL).digest();
  }

  /**
   * The keys of the request's client, or null when no public client address is known (`CF-Connecting-IP` and
   * `X-Forwarded-For` missing and the socket address non-public, for example front-api's own address). Every request
   * would then share one bucket, so a null answer skips the per-client and per-network limits: a register or
   * authenticate begin counts only in the pool of its purpose, a revoke begin in its session and in its account's one
   * bucket of 20 begins without a client, and a `register/finish` is not limited.
   */
  keysOf(request: Request): ClientKeys | null {
    const ip = getVerifiedIp(request);
    return isPublicIp(ip) ? this.keysOfIp(ip) : null;
  }

  /** The keys of a client address; the network key is null only for a value that is no IP address. */
  keysOfIp(ip: string): ClientKeys {
    const network = networkBucket(ip);
    return { key: this.mac(clientBucket(ip)), networkKey: network === undefined ? null : this.mac(network) };
  }

  private mac(bucket: string): string {
    return createHmac('sha256', this.hmacKey).update(bucket).digest('hex');
  }
}
