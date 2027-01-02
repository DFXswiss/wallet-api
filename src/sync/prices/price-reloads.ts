import { PRICE_RELOAD_KEY } from '../../prices/price-reload-key';
import type { SyncDatabase } from '../database';
import type { SyncLogger } from '../logger';

/**
 * The least time from the start of one request for the current prices to the start of the next one a reload asks for:
 * all accounts together start at most four requests a minute, whatever they ask for (docs/asset-prices.md, "Reload of
 * the current prices").
 */
export const RELOAD_GAP_MS = 15_000;

/**
 * Names of requests kept until a run ends them; the least recently named one is dropped beyond. Every run that can read
 * the pending requests forgets those that are over, so only a database that does not answer lets them grow.
 */
export const ANNOUNCED_MAX = 100_000;

/** The requests in `asset_price_reload` (migration `1799561700000-AssetPriceReload`), as the sync service sees them. */
export class PriceReloadSyncStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query'>) {}

  /** The reloads nobody ended yet, each named by the time of its request. */
  async pending(): Promise<string[]> {
    const rows = await this.db.query<{ key: string }>(
      `SELECT ${PRICE_RELOAD_KEY} AS "key" FROM "asset_price_reload" WHERE "done_at" IS NULL`,
    );
    return rows.map(({ key }) => key);
  }

  /**
   * Marks these reloads as done, unless the account asked again meanwhile; the trigger of the table tells the accounts
   * that asked. Answers the name of each reload it ended.
   */
  async complete(keys: readonly string[]): Promise<string[]> {
    const rows = await this.db.query<{ key: string }>(
      `UPDATE "asset_price_reload" SET "done_at" = clock_timestamp()
       WHERE "done_at" IS NULL AND ${PRICE_RELOAD_KEY} = ANY($1::text[])
       RETURNING ${PRICE_RELOAD_KEY} AS "key"`,
      [keys],
    );
    return rows.map(({ key }) => key);
  }
}

/**
 * The reloads of the current prices between the notification of wallet-api and the quote job (docs/asset-prices.md,
 * "Reload of the current prices"). They are no reload of one asset, which `price-reload.ts` compares. A notification names a request and starts a run; the run reads the pending requests before it asks the source and
 * ends them once the prices of its answer are stored. The interval of the job is the safety net: a run that ends a
 * request no notification named, although the listener would have heard it, logs that the event was missed.
 */
export class PriceReloads {
  /** The requests notifications named and no run ended yet, the least recently named first. */
  private readonly announced = new Set<string>();
  /** The time a request must be later than to be judged, as `PRICE_RELOAD_KEY` counts it; none before the listener connects. */
  private judgedAfter = Infinity;
  /** Ends the pause of a run; undefined while none pauses. */
  private endPause: (() => void) | undefined;

  constructor(
    private readonly store: Pick<PriceReloadSyncStore, 'pending' | 'complete'>,
    private readonly log: Pick<SyncLogger, 'warn'>,
    private readonly job: string,
  ) {}

  /** The listener connected at this time of the database: every later request sends its notification to it. */
  listening(at: string): void {
    this.judgedAfter = Number(at);
  }

  /** A notification named this request. Named again it moves to the end, which keeps the order of the last use. */
  requested(key: string): void {
    this.announced.delete(key);
    this.announced.add(key);
    if (this.announced.size > ANNOUNCED_MAX) {
      const [oldest] = this.announced;
      this.announced.delete(oldest);
      // What is forgotten cannot be judged any more, nor can an older request.
      this.judgedAfter = Math.max(this.judgedAfter, Number(oldest));
    }
  }

  /** Whether a notification named a request that no run ended or found over: only then a run can have started early. */
  get isAnnounced(): boolean {
    return this.announced.size > 0;
  }

  /** The reloads to end. Forgets the requests that are over, or that a later one of the account replaced. */
  async pending(): Promise<string[]> {
    const known = [...this.announced];
    const pending = await this.store.pending();
    const isPending = new Set(pending);
    known.filter((key) => !isPending.has(key)).forEach((key) => this.announced.delete(key));
    return pending;
  }

  /** Ends these reloads. It never fails: a reload that could not be ended stays pending for the next run. */
  async complete(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    try {
      const ended = await this.store.complete(keys);
      // Judged last: a notification that arrived while the run was in flight was not missed.
      const missed = ended.filter((key) => !this.announced.delete(key) && Number(key) > this.judgedAfter).length;
      if (missed > 0) {
        this.log.warn('price reload event missed', { job: this.job, reloads: missed });
      }
    } catch (error) {
      this.log.warn('price reloads not ended', {
        job: this.job,
        error: error instanceof Error ? error.message : error,
      });
    }
  }

  /** Ends after this time, or with `stop`. */
  pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.endPause?.(), Math.ceil(ms));
      this.endPause = () => {
        clearTimeout(timer);
        this.endPause = undefined;
        resolve();
      };
    });
  }

  /** The service stops: a run that pauses goes on now. */
  stop(): void {
    this.endPause?.();
  }
}
