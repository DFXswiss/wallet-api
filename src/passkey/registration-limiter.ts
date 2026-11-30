import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';

/**
 * `register/finish` requests per client bucket (an IPv4 address or an IPv6 /64) and hour, in each running instance.
 * Every finish can create a wallet account, and the per-account budgets (prepare, balance-history) multiply with the
 * accounts one client holds. A person registers a wallet once and retries a few times; 10 per hour also leaves room
 * for several people behind one NAT, while one client gets at most 10 accounts per hour and instance.
 */
export const REGISTRATIONS_PER_WINDOW = 10;
export const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
/** Client buckets tracked by one instance; the least recently used one is dropped beyond. */
export const REGISTRATION_LIMITER_MAX_CLIENTS = 100_000;

/** The per-client budget of `POST /v1/wallet/register/finish` in this instance. */
@Injectable()
export class RegistrationLimiter {
  readonly limiter = new SlidingWindowLimiter(
    REGISTRATIONS_PER_WINDOW,
    REGISTRATION_WINDOW_MS,
    REGISTRATION_LIMITER_MAX_CLIENTS,
  );

  /** Throws 429 `RegistrationRateLimited` once the client used its budget of the current window. */
  take(clientKey: string): void {
    if (!this.limiter.take(clientKey)) {
      throw walletError(429, 'RegistrationRateLimited');
    }
  }
}
