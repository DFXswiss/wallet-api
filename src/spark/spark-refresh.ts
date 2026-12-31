/**
 * The refresh of `POST /v1/wallet/spark/refresh` (README.md, "Spark"): one full comparison of the account's wallet with
 * the Spark network, which the sync service carries out and the client follows in the state of the wallet.
 */

/** A refresh that has not ended after this long has failed (`timeout`). */
export const SPARK_REFRESH_TIMEOUT_SECONDS = 90;

/**
 * Nothing but the timeout ends a refresh in its last second: an outcome written then could become visible only after
 * the refresh was already answered as failed, and what was answered as final never changes.
 */
export const SPARK_REFRESH_MARGIN_SECONDS = 1;

/** The error code of such a refresh. */
export const SPARK_REFRESH_TIMEOUT_CODE = 'timeout';

/** At most this many refreshes of one account start within the window; joining a running one does not count. */
export const SPARK_REFRESH_LIMIT = 10;
export const SPARK_REFRESH_WINDOW_SECONDS = 60;

export type RefreshRow = {
  id: string;
  status: 'running' | 'done' | 'failed';
  requestedAt: Date;
  finishedAt: Date | null;
  errorCode: string | null;
  /** Its time is over by the database's clock, the one every write of the row goes by. */
  overdue: boolean;
};

export type SparkRefreshView = {
  id: string;
  status: 'running' | 'done' | 'failed';
  requestedAt: string;
  finishedAt: string | null;
  errorCode: string | null;
};

/**
 * A refresh as the routes answer it. One that still says `running` after its time is answered as failed (`timeout`),
 * also while the sync service that ends it is not there. The row is ended later with the same values, `finishedAt`
 * included, so the answer stays the same.
 */
export function refreshView(row: RefreshRow): SparkRefreshView {
  const requestedAt = new Date(row.requestedAt);
  const ends = new Date(requestedAt.getTime() + SPARK_REFRESH_TIMEOUT_SECONDS * 1000);
  const overdue = row.status === 'running' && row.overdue;
  const finishedAt = overdue ? ends : row.finishedAt && new Date(row.finishedAt);
  return {
    id: row.id,
    status: overdue ? 'failed' : row.status,
    requestedAt: requestedAt.toISOString(),
    finishedAt: finishedAt ? finishedAt.toISOString() : null,
    errorCode: overdue ? SPARK_REFRESH_TIMEOUT_CODE : row.errorCode,
  };
}
