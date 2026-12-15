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
/**
 * Failed checks of the password within one session of an account within the window, in each running instance: a wrong
 * current proof of `POST /v1/wallet/email/password` and a wrong transaction confirmation signature. Only a holder of
 * that session fills this bucket; failed sign-ins never do.
 */
export const EMAIL_SESSION_FAILURES_PER_SESSION = 10;
export const EMAIL_LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** Addresses, clients and sessions each window keeps in memory; beyond that the least recently used one is dropped. */
export const EMAIL_LOGIN_LIMITER_MAX_KEYS = 100_000;

/** Whole seconds, at least 1, for a wait in milliseconds; undefined for no wait. */
function seconds(waitMs: number): number | undefined {
  return waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : undefined;
}

/**
 * The failure throttles of the e-mail login, two buckets that never fill each other:
 *
 * - the sign-in bucket (`POST /v1/wallet/email/login`), per address and per client: while an address or a client holds
 *   its limit of failed sign-ins within the last 15 minutes, every further sign-in answers 429 `EmailLoginRateLimited`
 *   with `Retry-After` before the proof is checked, also a correct one. Without a public client address only the
 *   address counts. Anyone who knows an address can fill it, so it holds sign-ins only.
 * - the session bucket (`POST /v1/wallet/email/password` and the transaction confirmation), per account and session:
 *   while a session holds its limit of failed password checks, every further password change and confirmation of that
 *   session answers 429 `EmailLoginRateLimited` with `Retry-After`. Only a holder of the session fills it.
 *
 * Successful checks count nothing. The caller checks, compares and counts without an `await` in between, so parallel
 * wrong attempts each see the failures of the others.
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

  readonly sessions = new SlidingWindowLimiter(
    EMAIL_SESSION_FAILURES_PER_SESSION,
    EMAIL_LOGIN_FAILURE_WINDOW_MS,
    EMAIL_LOGIN_LIMITER_MAX_KEYS,
  );

  /** Seconds until a sign-in for the address from the client may go on, or undefined when it may go on now. */
  retryAfter(accountKey: string, client: ClientKeys | null): number | undefined {
    return seconds(
      Math.max(this.accounts.retryAfterMs(accountKey), client ? this.clients.retryAfterMs(client.key) : 0),
    );
  }

  /** Counts a failed sign-in for the address and the client. */
  fail(accountKey: string, client: ClientKeys | null): void {
    this.accounts.take(accountKey);
    if (client) {
      this.clients.take(client.key);
    }
  }

  /** Seconds until a password check of the session may go on, or undefined when it may go on now. */
  sessionRetryAfter(walletAccountId: string, sessionKey: string): number | undefined {
    return seconds(this.sessions.retryAfterMs(`${walletAccountId}:${sessionKey}`));
  }

  /** Counts a failed password check of the session (a wrong step-up proof or confirmation signature). */
  failSession(walletAccountId: string, sessionKey: string): void {
    this.sessions.take(`${walletAccountId}:${sessionKey}`);
  }
}
