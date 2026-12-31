/**
 * SQL that names an accepted request of `deuro_frankencoin_reload` by its time, in whole microseconds since 1970 as text.
 * `NOTIFY deuro_frankencoin_reload` carries it, and the sync service compares it with the pending requests to notice a
 * lost notification. It is exact and the same whatever the time zone of a connection, and tells nothing of the account.
 * Two accounts that ask in the same microsecond share it, so the sync service counts the notifications of each name.
 */
export const RELOAD_KEY = `(extract(epoch FROM "requested_at") * 1000000)::bigint::text`;
