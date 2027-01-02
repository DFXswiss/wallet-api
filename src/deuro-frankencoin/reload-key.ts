import { microsecondsOf } from '../database/microseconds';

/** SQL of the time of a request in `deuro_frankencoin_reload`, in whole microseconds since 1970 as text. */
export const RELOAD_TIME = microsecondsOf('"requested_at"');

/**
 * SQL that names an accepted request of `deuro_frankencoin_reload`: its ID, which no other request ever gets, and its time
 * (`<request_id>:<microseconds>`). `NOTIFY deuro_frankencoin_reload_named` carries the same text, written by the trigger of
 * the migration `1799577000000-DeuroFrankencoinReloadId`, and the sync service names, compares and ends the requests with
 * it. It tells nothing of the account.
 *
 * The sync service runs no migrations, so it can start before wallet-api has run that one. Until then the time alone is
 * the name, as `NOTIFY deuro_frankencoin_reload` carries it: the ID is read from the row as a whole, which also works
 * while the table has no such column. So a statement with this name must not give the table an alias.
 */
export const RELOAD_KEY = `(coalesce(to_jsonb("deuro_frankencoin_reload")->>'request_id' || ':', '') || ${RELOAD_TIME})`;

/** The time in the name of a request, in microseconds since 1970. */
export const reloadTimeOf = (key: string): number => Number(key.slice(key.indexOf(':') + 1));
