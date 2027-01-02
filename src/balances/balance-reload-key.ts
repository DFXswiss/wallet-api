import { microsecondsOf } from '../database/microseconds';

/**
 * SQL that names an accepted request of `balance_reload`: its account and its time, in whole microseconds since 1970, as
 * `<account id>:<time>`. `NOTIFY balance_reload` carries it, and the sync service compares it with the pending requests
 * to notice a lost notification. The requests of one account write one after the other, so each has a name of its own;
 * no request waits for another account.
 */
export const BALANCE_RELOAD_KEY = `"wallet_account_id"::text || ':' || ${microsecondsOf('"requested_at"')}`;
