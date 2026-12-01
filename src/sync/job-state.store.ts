import type { Queryable } from './database';

/** Longest error text stored in `sync_job_state.last_error`. */
export const MAX_ERROR_LENGTH = 500;

export function errorText(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;
}

/**
 * `sync_job_state`: per job the last run, the last success, the last error, and the lag. wallet-api may read it (a
 * database read) to report a stalled job; only the sync service writes it.
 */
export class JobStateStore {
  constructor(private readonly db: Queryable) {}

  async recordRun(job: string): Promise<void> {
    await this.db.query(
      `INSERT INTO "sync_job_state" ("job", "last_run_at") VALUES ($1, now())
       ON CONFLICT ("job") DO UPDATE SET "last_run_at" = now()`,
      [job],
    );
  }

  async recordSuccess(job: string, lagSeconds: number | null): Promise<void> {
    await this.db.query(
      `INSERT INTO "sync_job_state" ("job", "last_run_at", "last_success_at", "lag_seconds") VALUES ($1, now(), now(), $2)
       ON CONFLICT ("job") DO UPDATE SET "last_success_at" = now(), "last_error" = NULL, "last_error_at" = NULL,
         "lag_seconds" = $2`,
      [job, lagSeconds],
    );
  }

  async recordFailure(job: string, error: unknown): Promise<void> {
    await this.db.query(
      `INSERT INTO "sync_job_state" ("job", "last_run_at", "last_error", "last_error_at") VALUES ($1, now(), $2, now())
       ON CONFLICT ("job") DO UPDATE SET "last_error" = $2, "last_error_at" = now()`,
      [job, errorText(error)],
    );
  }
}
