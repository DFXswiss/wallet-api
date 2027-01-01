import { microsecondsOf } from '../database/microseconds';

/**
 * SQL that names an accepted request of `deuro_frankencoin_reload` by its time, in whole microseconds since 1970 as text.
 * `NOTIFY deuro_frankencoin_reload` carries it, and the sync service compares it with the pending requests to notice a
 * lost notification. It tells nothing of the account. No two requests share it: `ReloadStore.request` lets them write one
 * after the other.
 */
export const RELOAD_KEY = microsecondsOf('"requested_at"');
