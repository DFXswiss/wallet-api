/**
 * The refresh of `POST /v1/wallet/spark/refresh` (README.md, "Spark"): one full comparison of the account's wallet with
 * the Spark network, which the sync service carries out and the client follows in the state of the wallet.
 */

/** A refresh that has not ended after this long has failed (`timeout`). */
export const SPARK_REFRESH_TIMEOUT_SECONDS = 90;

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
 * also while the sync service that ends it is not there.
 */
export function refreshView(row: RefreshRow, now: number): SparkRefreshView {
  const requestedAt = new Date(row.requestedAt);
  const ends = new Date(requestedAt.getTime() + SPARK_REFRESH_TIMEOUT_SECONDS * 1000);
  const overdue = row.status === 'running' && now >= ends.getTime();
  const finishedAt = overdue ? ends : row.finishedAt && new Date(row.finishedAt);
  return {
    id: row.id,
    status: overdue ? 'failed' : row.status,
    requestedAt: requestedAt.toISOString(),
    finishedAt: finishedAt ? finishedAt.toISOString() : null,
    errorCode: overdue ? SPARK_REFRESH_TIMEOUT_CODE : row.errorCode,
  };
}
