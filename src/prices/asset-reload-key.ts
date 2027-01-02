import { microsecondsOf } from '../database/microseconds';

/**
 * SQL that names an accepted request in the row `row` of `asset_reload`: its ID, which no other request ever gets, and
 * its time in whole microseconds since 1970 (`<request_id>:<microseconds>`). `NOTIFY asset_reload` carries the same text
 * after the part, written by the trigger of the migration `1799561500000-AssetReload`, and the sync service names and
 * ends the requests with it. It tells nothing of the account.
 */
export const assetReloadKey = (row: string): string =>
  `(${row}."request_id"::text || ':' || ${microsecondsOf(`${row}."requested_at"`)})`;
