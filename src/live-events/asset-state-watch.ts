import { Logger } from '@nestjs/common';
import { AssetStateStore, StateChanges, changedByTime, nextInstant } from '../prices/asset-states';

export type AssetStateWatchOptions = {
  /** After a failed read the next one follows after this time, which doubles up to `maxRetryMs`. */
  minRetryMs: number;
  maxRetryMs: number;
  /** The longest wait of one timer: an instant further away is only looked for again then. */
  maxWaitMs: number;
};

export const DEFAULT_ASSET_STATE_WATCH_OPTIONS: AssetStateWatchOptions = {
  minRetryMs: 250,
  maxRetryMs: 30_000,
  maxWaitMs: 60 * 60_000,
};

/**
 * Tells of the answers of the asset routes that time alone changes: a price that becomes `stale` or `unknown` because
 * nothing newer was stored (docs/asset-prices.md, "Live event"). No write announces that, but the stored times say when it
 * happens, so one timer of the process waits for the next such instant, not for an interval. It then reads the stored
 * times again and hands on the assets whose answer changed since the last read; a price that was renewed meanwhile is
 * none of them, and its new instant is the next one waited for.
 *
 * It runs in wallet-api, not in the sync service: a price grows old exactly when the sync service has stopped or does
 * not get through, and then only this side can tell. It keeps nothing: every instant comes from the database, so a
 * restart has nothing to restore, and the answer is judged by the same function and clock as the route itself.
 */
export class AssetStateWatch {
  private running = false;
  private reading = false;
  /** Set when a read is asked for while one is under way, which may have missed what was stored. */
  private again = false;
  /** The answers are told up to this time. A failed read leaves it, so nothing is lost. */
  private since = 0;
  private retryMs: number;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: Pick<AssetStateStore, 'read'>,
    private readonly deliver: (changes: StateChanges) => void,
    private readonly options: AssetStateWatchOptions = DEFAULT_ASSET_STATE_WATCH_OPTIONS,
    private readonly log: Pick<Logger, 'warn'> = new Logger('AssetStateWatch'),
  ) {
    this.retryMs = options.minRetryMs;
  }

  /** Starts with the first open stream, whose client reads every answer it shows after `ready`. */
  start(): void {
    this.running = true;
    this.since = Date.now();
    this.refresh();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Reads the stored times again, for a price that was stored: its instant may come before the one waited for. */
  refresh(): void {
    if (this.reading) {
      this.again = true;
    } else if (this.running) {
      void this.read();
    }
  }

  private async read(): Promise<void> {
    clearTimeout(this.timer);
    this.reading = true;
    let waitMs: number;
    try {
      const assets = await this.store.read();
      const now = Date.now();
      if (this.running) {
        const changes = changedByTime(assets, this.since, now);
        this.since = now;
        this.deliver(changes);
      }
      this.retryMs = this.options.minRetryMs;
      waitMs = Math.min(nextInstant(assets, now) - now, this.options.maxWaitMs);
    } catch (error) {
      this.log.warn(`times of the asset prices not read: ${String(error)}`);
      waitMs = this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, this.options.maxRetryMs);
    }
    this.reading = false;
    if (!this.running) {
      this.again = false;
      return;
    }
    if (this.again) {
      this.again = false;
      waitMs = 0;
    }
    this.timer = setTimeout(() => this.refresh(), waitMs);
    this.timer.unref();
  }
}
