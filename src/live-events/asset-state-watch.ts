import { Logger } from '@nestjs/common';
import {
  AnswerStates,
  AssetStateStore,
  StateChanges,
  answerStates,
  changedStates,
  nextInstant,
} from '../prices/asset-states';

export type AssetStateWatchOptions = {
  /** After a failed read the next one follows after this time, which doubles up to `maxRetryMs`. */
  minRetryMs: number;
  maxRetryMs: number;
  /** The longest wait of one timer: an instant further away is only looked for again then. */
  maxWaitMs: number;
  /**
   * How long the notification of a stored price may take to arrive here, longer than the hub merges those of the
   * assets (`coalesceMs`) and as long as the hard rule allows an event.
   */
  announcedWithinMs: number;
};

export const DEFAULT_ASSET_STATE_WATCH_OPTIONS: AssetStateWatchOptions = {
  minRetryMs: 250,
  maxRetryMs: 30_000,
  maxWaitMs: 60 * 60_000,
  announcedWithinMs: 1000,
};

/**
 * Tells of the answers of the asset routes that time alone changes: a price that becomes `stale` or `unknown` because
 * nothing newer was stored (docs/asset-prices.md, "Live event"). No write announces that, but the stored times say when it
 * happens, so one timer of the process waits for the next such instant, not for an interval. It then reads the stored
 * times again and hands on the assets whose answer has another state than the one it told of last; a price that was
 * renewed meanwhile is none of them, and its new instant is the next one waited for.
 *
 * It compares with what it told, not with what time alone would have changed, because a write may be committed long
 * after it was made: the price has turned `stale` meanwhile, and this told so. The database announces every renewed price
 * after its commit (`ASSETS_SYNCED`), and this read then finds that the price is `known` again. So a write that is
 * committed late loses no event, however late it is.
 *
 * Its own reads would also repair a notification that was lost. So one that finds other rows than the last read had,
 * though nothing was announced, waits `announcedWithinMs` for the notification and then logs that the event was missed.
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
  /** The states the open apps know: those of the last read, told or read by them. A failed read leaves them. */
  private told: AnswerStates | null = null;
  /** The apps may have read an answer before the first states were read, and it may have changed since. */
  private unsure = false;
  /** The rows of the last read, as text. */
  private stored: string | null = null;
  /** `refresh` was called since the last successful read began: whatever that finds was announced. */
  private announced = false;
  private missed: NodeJS.Timeout | undefined;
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
    this.told = null;
    this.unsure = false;
    this.stored = null;
    this.refresh();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    clearTimeout(this.missed);
  }

  /** Reads the stored times again, for prices that were stored: an answer or the next instant may be another one. */
  refresh(): void {
    this.announced = true;
    clearTimeout(this.missed);
    if (this.reading) {
      this.again = true;
      this.unsure = true;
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
        const states = answerStates(assets, now);
        if (this.told) {
          this.deliver(changedStates(this.told, states));
        } else if (this.unsure) {
          const all = assets.map(({ asset }) => asset);
          this.deliver({ price: all, history: all });
        }
        this.told = states;
        this.compare(JSON.stringify(assets));
      }
      this.retryMs = this.options.minRetryMs;
      waitMs = Math.min(nextInstant(assets, now) - now, this.options.maxWaitMs);
    } catch (error) {
      this.log.warn(`times of the asset prices not read: ${String(error)}`);
      this.unsure = true;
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
    this.timer = setTimeout(() => void this.read(), waitMs);
    this.timer.unref();
  }

  /** Notes the rows just read, and whether a notification is missing for a change of them. */
  private compare(stored: string): void {
    if (this.stored !== null && stored !== this.stored && !this.announced) {
      const message = 'asset price event missed: stored prices changed without a notification';
      clearTimeout(this.missed);
      this.missed = setTimeout(() => this.log.warn(message), this.options.announcedWithinMs);
      this.missed.unref();
    }
    this.stored = stored;
    // One that came during this read is for the next one, which follows at once.
    this.announced = this.again;
  }
}
