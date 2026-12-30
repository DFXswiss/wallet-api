import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';

/** Contacts of one wallet account created, changed or deleted per hour. */
export const CONTACT_WRITES_PER_HOUR = 300;
/** Reads of the contact book of one wallet account per hour. */
export const CONTACT_READS_PER_HOUR = 600;
export const CONTACTS_WINDOW_MS = 60 * 60 * 1000;
/** Accounts each window keeps in memory; beyond that the least recently used one is dropped. */
export const CONTACTS_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of `/v1/wallet/contacts` in this instance (README.md, "Contacts"): after the guards and the
 * validation of the fields, before any database access, also for requests that end in an error. A refused request
 * answers 429 `ContactsRateLimited` with `Retry-After`.
 */
@Injectable()
export class ContactsLimiter {
  readonly writes = new SlidingWindowLimiter(
    CONTACT_WRITES_PER_HOUR,
    CONTACTS_WINDOW_MS,
    CONTACTS_LIMITER_MAX_ACCOUNTS,
  );
  readonly reads = new SlidingWindowLimiter(CONTACT_READS_PER_HOUR, CONTACTS_WINDOW_MS, CONTACTS_LIMITER_MAX_ACCOUNTS);

  /** Seconds to wait when the account used its budget, or undefined when the request may go on (and is counted). */
  take(kind: 'read' | 'write', walletAccountId: string): number | undefined {
    const limiter = kind === 'read' ? this.reads : this.writes;
    if (limiter.take(walletAccountId)) {
      return undefined;
    }
    return Math.max(1, Math.ceil(limiter.retryAfterMs(walletAccountId) / 1000));
  }
}
