import { createHash } from 'node:crypto';
import type { Queryable } from '../database';
import { MIGRATED, PriceSchemaState } from './price-schema';

/**
 * How long the price proxy answers the same URL from its cache. Within it an answer is the one the proxy gave before,
 * whatever the source says now, whichever job or instance of the sync service asked first.
 */
export const SOURCE_CACHE_MS = 60_000;

/**
 * How long a request that neither ended nor failed counts as under way: longer than the time limit of one request
 * (`HttpJsonClient`). A process that stopped in the middle of a request holds the URL no longer than this.
 */
export const SOURCE_REQUEST_MS = 20_000;

/**
 * A request that was begun. `askedAt` is the time the database noted for it, as the text the database gave; null where
 * nothing is recorded.
 */
export type RequestClaim = { request: string; askedAt: string | null };

/**
 * The record of the requests to the price source, per URL, shared by every job and every instance of the sync service
 * (`price_source_request`, docs/asset-prices.md, "Request budget"). Every request is begun here before it is sent and
 * ended here when it was answered or failed, so anyone can tell whether an answer of a URL would come from the cache of
 * the price proxy. The end of an answered request also gives the time of the database at which the answer was read,
 * the one time every price of that answer is stored with.
 */
export type SourceRequests = {
  /** Notes that a request to `url` begins now. */
  begin(url: URL): Promise<RequestClaim>;
  /**
   * The same, but only while no answer of `url` can be in the cache of the proxy: null when one was read within
   * `SOURCE_CACHE_MS`, or when a request to it is under way. Decided and noted in one statement, so of two instances
   * that ask at once one gets the claim.
   */
  beginFresh(url: URL): Promise<RequestClaim | null>;
  /** The request was answered: notes the time and answers it, the time the answer was read at. */
  answered(claim: RequestClaim): Promise<Date>;
  /** The request failed: it filled no cache, so the next one may be sent at once. */
  failed(claim: RequestClaim): Promise<void>;
};

/** The name of a URL in the record: its SHA-256, so the table holds no address of the source. */
export const requestKey = (url: URL): string => createHash('sha256').update(url.toString()).digest('hex');

const CLOCK = `SELECT now() AS "now"`;

const BEGIN = `INSERT INTO "price_source_request" AS r ("request", "asked_at") VALUES ($1, clock_timestamp())
  ON CONFLICT ("request") DO UPDATE SET "asked_at" = EXCLUDED."asked_at"`;

const RETURNING = `RETURNING r."asked_at"::text AS "asked_at"`;

/** Two statements' worth of one: a row comes back only for the request that may be sent. */
const BEGIN_FRESH = `${BEGIN}
  WHERE (r."answered_at" IS NULL OR r."answered_at" <= clock_timestamp() - $2 * interval '1 millisecond')
    AND (r."asked_at" IS NULL OR r."asked_at" <= clock_timestamp() - $3 * interval '1 millisecond')
  ${RETURNING}`;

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

  async begin(url: URL): Promise<RequestClaim> {
    const request = requestKey(url);
    if (!(await this.schema.prices())) {
      return { request, askedAt: null };
    }
    const [row]: { asked_at: string }[] = await this.db.query(`${BEGIN} ${RETURNING}`, [request]);
    return { request, askedAt: row.asked_at };
  }

  async beginFresh(url: URL): Promise<RequestClaim | null> {
    const request = requestKey(url);
    if (!(await this.schema.prices())) {
      return { request, askedAt: null };
    }
    const rows: { asked_at: string }[] = await this.db.query(BEGIN_FRESH, [
      request,
      SOURCE_CACHE_MS,
      SOURCE_REQUEST_MS,
    ]);
    return rows.length > 0 ? { request, askedAt: rows[0].asked_at } : null;
  }

  async answered({ request, askedAt }: RequestClaim): Promise<Date> {
    if (askedAt === null) {
      return readClock(this.db);
    }
    // A later request that is still under way keeps its own note.
    const [row]: { answered_at: Date | string }[] = await this.db.query(
      `UPDATE "price_source_request" SET "answered_at" = clock_timestamp(),
         "asked_at" = CASE WHEN "asked_at" = $2::timestamptz THEN NULL ELSE "asked_at" END
       WHERE "request" = $1 RETURNING "answered_at"`,
      [request, askedAt],
    );
    return new Date(row.answered_at);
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
    return { request: requestKey(url), askedAt: null };
  }

  beginFresh(url: URL): Promise<RequestClaim> {
    return this.begin(url);
  }

  answered(): Promise<Date> {
    return readClock(this.db);
  }

  async failed(): Promise<void> {}
}

/** The time of the database now. */
async function readClock(db: Queryable): Promise<Date> {
  const [clock]: { now: Date | string }[] = await db.query(CLOCK);
  return new Date(clock.now);
}

/**
 * Sends one request to the source and records it: `begin` notes it, `send` sends it, and its end is noted whatever
 * became of it. Answers what the source answered and the time of the database at which it was read.
 */
export async function recorded<T>(
  requests: Pick<SourceRequests, 'answered' | 'failed'>,
  claim: RequestClaim,
  send: () => Promise<T>,
): Promise<{ body: T; readAt: Date }> {
  let body: T;
  try {
    body = await send();
  } catch (error) {
    // The failure of the request is what is told; a note that cannot be taken back ends with `SOURCE_REQUEST_MS`.
    await requests.failed(claim).catch(() => undefined);
    throw error;
  }
  return { body, readAt: await requests.answered(claim) };
}
