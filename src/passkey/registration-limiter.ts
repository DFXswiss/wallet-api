import { Injectable } from '@nestjs/common';
import { ClientKeys } from '../common/client-key.service';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';

/**
 * `register/finish` requests per client bucket (an IPv4 address or an IPv6 /64) and hour, in each running instance.
 * Every finish can create a wallet account, and the per-account budgets (prepare, balance-history) multiply with the
 * accounts one client holds. A person registers a wallet once and retries a few times; 10 per hour also leaves room
 * for several people behind one NAT.
 */
export const REGISTRATIONS_PER_WINDOW = 10;
/**
 * `register/finish` requests that create an account, per network (an IPv4 /24 or an IPv6 /48) and hour, in each running
 * instance, on top of the client limit: one holder of a /48 has 65,536 /64 buckets, one of a /24 256 addresses. 100 are
 * ten clients at their limit. Only a finish that creates an account counts (also a 409 for a known credential or the
 * loser of two finishes of one challenge does not), so failing finishes of some clients never use up the budget the
 * other clients of their network share.
 */
export const REGISTRATIONS_PER_NETWORK_WINDOW = 100;
export const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
/** Client buckets and networks tracked by one instance, each; the least recently used one is dropped beyond. */
export const REGISTRATION_LIMITER_MAX_CLIENTS = 100_000;

/** The per-client and per-network budgets of `POST /v1/wallet/register/finish` in this instance. */
@Injectable()
export class RegistrationLimiter {
  readonly clients = new SlidingWindowLimiter(
    REGISTRATIONS_PER_WINDOW,
    REGISTRATION_WINDOW_MS,
    REGISTRATION_LIMITER_MAX_CLIENTS,
  );
  readonly networks = new SlidingWindowLimiter(
    REGISTRATIONS_PER_NETWORK_WINDOW,
    REGISTRATION_WINDOW_MS,
    REGISTRATION_LIMITER_MAX_CLIENTS,
  );

  /**
   * Throws 429 `RegistrationRateLimited` once the client used its budget of the current window. Charged before the
   * finish is checked, so every finish of the client counts, also one that then fails.
   */
  takeClient(client: ClientKeys): void {
    if (!this.clients.take(client.key)) {
      throw walletError(429, 'RegistrationRateLimited');
    }
  }

  /**
   * Throws 429 `RegistrationRateLimited` once the network of the client (IPv4 /24, IPv6 /48) used its budget of the
   * current window. Charged only in the transaction that creates the account, after its challenge is used and its
   * credential saved; a refusal rolls that transaction back.
   */
  takeNetwork(client: ClientKeys): void {
    if (client.networkKey !== null && !this.networks.take(client.networkKey)) {
      throw walletError(429, 'RegistrationRateLimited');
    }
  }
}
