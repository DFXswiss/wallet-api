import { createHash } from 'node:crypto';
import type { Queryable } from '../database';
import type { CacheStatus } from './http-json';
import { SOURCE_CACHE_MS } from '../../prices/price-periods';
import { MIGRATED, PriceSchemaState } from './price-schema';

/**
 * How long the price proxy answers the same URL from its cache. Within it an answer is the one the proxy gave before,
 * whatever the source says now, whichever job or instance of the sync service asked first. Defined beside the limit of
 * a current price, which is derived from it (`QUOTE_FRESH_MS`).
 */
export { SOURCE_CACHE_MS };

/** Longer than the time limit of one request (`HttpJsonClient`). */
const REQUEST_LIMIT_MS = 20_000;

/**
 * How long a request that neither ended nor failed holds its URL. Its process may have stopped after the proxy filled
 * its cache with the answer and before the answer was noted, so the URL is held for the time of a request and the
 * lifetime of the cache after it: only then no answer of that request can be in the cache any more.
 */
export const SOURCE_REQUEST_MS = REQUEST_LIMIT_MS + SOURCE_CACHE_MS;

/** An answer that was read: the source's own (`fresh`), or the copy of one in the cache of the proxy (`hit`). */
export type ReadStatus = Exclude<CacheStatus, 'stale'>;

/**
 * A request that was begun. `askedAt` is the note the database holds for it, as the text the database gave: null where
 * it holds none of its own, because nothing is recorded (`recorded` false) or because the URL is held by the note of a
 * request that is under way, which is left as it is. `begunAt` is the clock of the database when the request was begun,
 * before it was sent; absent for the simulator, which has no cache and asks no clock for it.
 */
export type RequestClaim = { request: string; askedAt: string | null; recorded: boolean; begunAt?: Date };

/**
 * The record of the requests to the price source, per URL, shared by every job and every instance of the sync service
 * (`price_source_request`, docs/asset-prices.md, "Request budget"). Every request is begun here before it is sent and
 * ended here when it was answered or failed. The record says when a request may be sent for a fresh answer; whether an
 * answer is fresh says the answer itself (`CacheStatus`), never the record. The end of an answered request also gives
 * the time of the database the answer counts as read at, the one time every price of that answer is stored with.
 */
export type SourceRequests = {
  /**
   * Notes that a request to `url` begins now. A note of a request that is under way stays as it is, so the request that
   * holds the URL for a fresh answer keeps it; this one then has no note of its own.
   */
  begin(url: URL): Promise<RequestClaim>;
  /**
   * The same, but only while no answer of `url` can be in the cache of the proxy: null when one was read within
   * `SOURCE_CACHE_MS`, or when a request to it is under way (`SOURCE_REQUEST_MS`). Decided and noted in one statement,
   * so of two instances that ask at once one gets the claim.
   */
  beginFresh(url: URL): Promise<RequestClaim | null>;
  /**
   * The request was answered, and answers the time the answer counts as read at. A fresh answer was read now, and that
   * is noted. A hit is the answer of an earlier request: it is read at the time the last fresh answer of the URL was
   * noted. Where none is noted within the lifetime of the cache, this service did not read the answer the cache holds
   * (another user of the proxy filled it, or the read was never noted): nobody here knows when it was read, and the
   * answer is null. No time is made up for it: what is stored of such an answer has the time the source itself names
   * (`AssetQuotes.readAt`), and counts as synced no later than the cache can have been filled (`recorded`). A hit notes
   * no answer.
   */
  answered(claim: RequestClaim, cache: ReadStatus): Promise<Date | null>;
  /** The request failed: it filled no cache, so the next one may be sent at once. */
  failed(claim: RequestClaim): Promise<void>;
};

/** The name of a URL in the record: its SHA-256, so the table holds no address of the source. */
export const requestKey = (url: URL): string => createHash('sha256').update(url.toString()).digest('hex');

const CLOCK = `SELECT now() AS "now"`;

const MS = `* interval '1 millisecond'`;

/** Whether the note of the row `r` is gone or too old to be of a request that can still have filled the cache. */
const NOTE_FREE = `(r."asked_at" IS NULL OR r."asked_at" <= clock_timestamp() - $2 ${MS})`;

const INSERT = `INSERT INTO "price_source_request" AS r ("request", "asked_at") VALUES ($1, clock_timestamp())
  ON CONFLICT ("request") DO UPDATE SET "asked_at" = EXCLUDED."asked_at"`;

const RETURNING = `RETURNING r."asked_at"::text AS "asked_at"`;

/** The clock of the database when a request is begun, with the note where the statement `noted` took one. */
const begun = (noted: string): string =>
  `WITH n AS (${noted}) SELECT clock_timestamp() AS "begun_at", (SELECT n."asked_at" FROM n) AS "asked_at"`;

/** A note comes back only for the request that took it. */
const BEGIN = begun(`${INSERT} WHERE ${NOTE_FREE} ${RETURNING}`);

/** A note comes back only for the request that may be sent for a fresh answer. */
const BEGIN_FRESH = begun(`${INSERT}
  WHERE ${NOTE_FREE} AND (r."answered_at" IS NULL OR r."answered_at" <= clock_timestamp() - $3 ${MS})
  ${RETURNING}`);

type Begun = { begun_at: Date | string; asked_at: string | null };

/**
 * Ends a request: `$3` says whether its answer was fresh. A later request that is still under way keeps its own note.
 * The row is written also where none is there any more, so a fresh answer always has its time. The time of a hit is
 * that of the fresh answer the row notes, while the cache can still hold that answer, and null otherwise.
 */
const ANSWERED = `INSERT INTO "price_source_request" AS r ("request", "answered_at")
  VALUES ($1, CASE WHEN $3::boolean THEN clock_timestamp() END)
  ON CONFLICT ("request") DO UPDATE SET
    "answered_at" = CASE WHEN $3::boolean THEN clock_timestamp() ELSE r."answered_at" END,
    "asked_at" = CASE WHEN r."asked_at" = $2::timestamptz THEN NULL ELSE r."asked_at" END
  RETURNING CASE WHEN $3::boolean OR r."answered_at" > clock_timestamp() - $4 ${MS}
    THEN r."answered_at" END AS "read_at"`;

/** Requests to the price proxy, recorded in the database. */
export class SourceRequestStore implements SourceRequests {
  /**
   * `schema` tells whether the migration of the asset prices has run: until it has there is no table, nothing is
   * recorded, and no job that compares with a cache runs (`afterMigration`).
   */
  constructor(
    private readonly db: Queryable,
    private readonly schema: Pick<PriceSchemaState, 'prices'> = MIGRATED,
  ) {}

  /** A request before the migration: nothing is noted, and the clock of the database is still read. */
  private async unrecorded(request: string): Promise<RequestClaim> {
    const [clock]: { now: Date | string }[] = await this.db.query(CLOCK);
    return { request, askedAt: null, recorded: false, begunAt: new Date(clock.now) };
  }

  async begin(url: URL): Promise<RequestClaim> {
    const request = requestKey(url);
    if (!(await this.schema.prices())) {
      return this.unrecorded(request);
    }
    const [row]: Begun[] = await this.db.query(BEGIN, [request, SOURCE_REQUEST_MS]);
    return { request, askedAt: row.asked_at, recorded: true, begunAt: new Date(row.begun_at) };
  }

  async beginFresh(url: URL): Promise<RequestClaim | null> {
    const request = requestKey(url);
    if (!(await this.schema.prices())) {
      return this.unrecorded(request);
    }
    const [row]: Begun[] = await this.db.query(BEGIN_FRESH, [request, SOURCE_REQUEST_MS, SOURCE_CACHE_MS]);
    return row.asked_at === null
      ? null
      : { request, askedAt: row.asked_at, recorded: true, begunAt: new Date(row.begun_at) };
  }

  async answered({ request, askedAt, recorded }: RequestClaim, cache: ReadStatus): Promise<Date | null> {
    if (!recorded) {
      return readWithoutRecord(this.db, cache);
    }
    const [row]: { read_at: Date | string | null }[] = await this.db.query(ANSWERED, [
      request,
      askedAt,
      cache === 'fresh',
      SOURCE_CACHE_MS,
    ]);
    return row.read_at === null ? null : new Date(row.read_at);
  }

  async failed({ request, askedAt }: RequestClaim): Promise<void> {
    if (askedAt !== null) {
      await this.db.query(
        `UPDATE "price_source_request" SET "asked_at" = NULL WHERE "request" = $1 AND "asked_at" = $2::timestamptz`,
        [request, askedAt],
      );
    }
  }
}

/**
 * For the price simulator, which answers in the process and has no cache: nothing is recorded, and a fresh answer can
 * always be had. The time an answer was read at is still that of the database.
 */
export class UncachedRequests implements SourceRequests {
  constructor(private readonly db: Queryable) {}

  async begin(url: URL): Promise<RequestClaim> {
    return { request: requestKey(url), askedAt: null, recorded: false };
  }

  beginFresh(url: URL): Promise<RequestClaim> {
    return this.begin(url);
  }

  answered(_claim: RequestClaim, cache: ReadStatus): Promise<Date | null> {
    return readWithoutRecord(this.db, cache);
  }

  async failed(): Promise<void> {}
}

/**
 * The time an answer counts as read at where nothing is recorded: now for a fresh one. Of a hit nothing is known: null.
 */
async function readWithoutRecord(db: Queryable, cache: ReadStatus): Promise<Date | null> {
  if (cache !== 'fresh') {
    return null;
  }
  const [clock]: { now: Date | string }[] = await db.query(CLOCK);
  return new Date(clock.now);
}

/**
 * Sends one request to the source and records it: `send` sends it, and its end is noted whatever became of it. Answers
 * what was answered, where it comes from and the time of the database it counts as read at, null for a hit whose read
 * this service did not note.
 *
 * Such a hit has `filledAfter`: the clock of the database when the request was begun, less the lifetime of the cache.
 * The proxy answers from its cache for no longer than that lifetime, and it answered after the request was begun, so
 * the source gave the answer the cache holds after that time: the source still named every price of the answer then,
 * unless it names a later time for it itself. It is no read time and no price is stored for it; it only says from
 * when on the prices certainly count as synced (`AssetQuotes.filledAfter`).
 */
export async function recorded<T extends { cache: ReadStatus }>(
  requests: Pick<SourceRequests, 'answered' | 'failed'>,
  claim: RequestClaim,
  send: () => Promise<T>,
): Promise<T & { readAt: Date | null; filledAfter?: Date }> {
  let answer: T;
  try {
    answer = await send();
  } catch (error) {
    // The failure of the request is what is told; a note that cannot be taken back ends with `SOURCE_REQUEST_MS`.
    await requests.failed(claim).catch(() => undefined);
    throw error;
  }
  const readAt = await requests.answered(claim, answer.cache);
  const filledAfter =
    readAt === null && claim.begunAt ? new Date(claim.begunAt.getTime() - SOURCE_CACHE_MS) : undefined;
  return { ...answer, readAt, filledAfter };
}
