import { microsecondsOf } from '../database/microseconds';

/**
 * SQL that names an accepted request of `asset_price_reload` by its time, in whole microseconds since 1970 as text.
 * The sync service ends a reload by it, so a run never ends a request the account made after the run had read the
 * pending ones. It tells nothing of the account. No two requests share it: `PriceReloadStore.request` lets them write
 * one after the other.
 */
export const PRICE_RELOAD_KEY = microsecondsOf('"requested_at"');
