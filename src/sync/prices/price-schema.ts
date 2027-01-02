import type { Queryable } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';

/** What tells whether the migrations of the asset prices have run. */
export type PriceSchemaState = {
  /** `1799535000000-AssetPrice` has run: the tables and columns of the prices of every asset exist. */
  prices(): Promise<boolean>;
  /** `1799561500000-AssetReload` has run as well: the requests for a reload can be read and ended. */
  reloads(): Promise<boolean>;
};

/** A schema that is known to be migrated: the tests of single statements, which have no catalog. */
export const MIGRATED: PriceSchemaState = { prices: async () => true, reloads: async () => true };

/**
 * Whether the schema of the asset prices is there. The sync service runs no migrations, so a new one can start before
 * wallet-api has run them (docs/sync-service.md, "Prices"); the catalog says so, as `DfxStore.storesOrder` asks it: one
 * read, no table is touched. `price_point.simulated` is a column `1799535000000-AssetPrice` adds in its one
 * transaction, and `asset_reload.request_id` a column of `1799561500000-AssetReload`. A migration is never undone under
 * a running service, so a yes is kept; a no is asked again by the next run, and no restart is needed.
 */
export class PriceSchema implements PriceSchemaState {
  private hasPrices = false;
  private hasReloads = false;
  private hasAccountReloads = false;

  constructor(private readonly db: Queryable) {}

  async prices(): Promise<boolean> {
    // Only a yes is kept: a read that began before the migration never takes back the yes of a later one.
    if (!this.hasPrices && (await this.hasColumn('price_point', 'simulated'))) {
      this.hasPrices = true;
    }
    return this.hasPrices;
  }

  async reloads(): Promise<boolean> {
    if (!this.hasReloads && (await this.prices()) && (await this.hasColumn('asset_reload', 'request_id'))) {
      this.hasReloads = true;
    }
    return this.hasReloads;
  }

  /**
   * `1799561700000-AssetPriceReload` has run: the requests for a reload of the current prices can be read and ended.
   * It is a migration of its own, after those of the asset prices, and the quote job of Bitcoin, which works before
   * them, is the one that reads these requests.
   */
  async accountReloads(): Promise<boolean> {
    if (!this.hasAccountReloads && (await this.hasColumn('asset_price_reload', 'done_at'))) {
      this.hasAccountReloads = true;
    }
    return this.hasAccountReloads;
  }

  private async hasColumn(table: string, column: string): Promise<boolean> {
    const rows: unknown[] = await this.db.query(
      `SELECT 1 FROM pg_attribute
       WHERE "attrelid" = to_regclass($1) AND "attname" = $2 AND NOT "attisdropped"`,
      [table, column],
    );
    return rows.length > 0;
  }
}

/**
 * `job`, which needs the schema `ready` tells of: until it is there a run reads and writes nothing of the job, says so
 * once in the log and ends as `partial`, which is no success of the job (`JobResult`). The next run asks again.
 */
export function afterMigration(job: SyncJob, ready: () => Promise<boolean>, log: Pick<SyncLogger, 'warn'>): SyncJob {
  let isWaiting = false;
  return {
    name: job.name,
    intervalMs: job.intervalMs,
    inHealth: job.inHealth,
    independent: job.independent,
    triggered: (event) => job.triggered?.(event),
    ...(job.advancedAt ? { advancedAt: () => job.advancedAt?.() ?? null } : {}),
    run: async () => {
      if (!(await ready())) {
        if (!isWaiting) {
          isWaiting = true;
          log.warn('price job waits for the migration of the asset prices', { job: job.name });
        }
        return { partial: true };
      }
      isWaiting = false;
      return job.run();
    },
  };
}
