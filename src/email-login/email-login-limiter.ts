import { Injectable } from '@nestjs/common';
import { ClientKeys } from '../common/client-key.service';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/**
 * Failed sign-ins (a wrong login proof, or an address no account has) per address within the window, in each running
 * instance. Counted under the address's `email_key`, whether an account has it or not, so the limit itself does not
 * tell whether an account exists. A person who mistypes the password a few times stays below it.
 */
export const EMAIL_LOGIN_FAILURES_PER_ACCOUNT = 10;
/** Failed sign-ins per client bucket (an IPv4 address or an IPv6 /64) within the window, in each running instance. */
export const EMAIL_LOGIN_FAILURES_PER_CLIENT = 20;
export const EMAIL_LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** Addresses and clients each window keeps in memory; beyond that the least recently used one is dropped. */
export const EMAIL_LOGIN_LIMITER_MAX_KEYS = 100_000;

/**
 * The failure throttle of the e-mail login (`POST /v1/wallet/email/login` and the current proof of
 * `POST /v1/wallet/email/password`): while an address or a client holds its limit of failures within the last 15
 * minutes, every further attempt answers 429 `EmailLoginRateLimited` with `Retry-After` before the proof is checked, also
 * a correct one. Without a public client address only the address counts. Successful sign-ins count nothing.
 */
@Injectable()
export class EmailLoginLimiter {
  readonly accounts = new SlidingWindowLimiter(
    EMAIL_LOGIN_FAILURES_PER_ACCOUNT,
    EMAIL_LOGIN_FAILURE_WINDOW_MS,
    EMAIL_LOGIN_LIMITER_MAX_KEYS,
  );
  readonly clients = new SlidingWindowLimiter(
    EMAIL_LOGIN_FAILURES_PER_CLIENT,
    EMAIL_LOGIN_FAILURE_WINDOW_MS,
    EMAIL_LOGIN_LIMITER_MAX_KEYS,
  );

  /** Seconds until an attempt for the address from the client may go on, or undefined when it may go on now. */
  retryAfter(accountKey: string, client: ClientKeys | null): number | undefined {
    const waitMs = Math.max(this.accounts.retryAfterMs(accountKey), client ? this.clients.retryAfterMs(client.key) : 0);
    return waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : undefined;
  }

  /** Counts a failed attempt for the address and the client. */
  fail(accountKey: string, client: ClientKeys | null): void {
    this.accounts.take(accountKey);
    if (client) {
      this.clients.take(client.key);
    }
  }
}
