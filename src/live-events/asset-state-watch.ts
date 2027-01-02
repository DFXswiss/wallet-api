import { Logger } from '@nestjs/common';
import {
  AnswerStates,
  AssetRows,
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

/** In place of an asset key: every asset was announced. */
const EVERY_ASSET = '*';

/** A log entry of missed events names at most this many assets. */
export const MISSED_ASSETS_NAMED = 10;

const missedMessage = (assets: readonly string[]) => {
  const more = assets.length - MISSED_ASSETS_NAMED;
  const names = assets.slice(0, MISSED_ASSETS_NAMED).join(', ') + (more > 0 ? ` and ${more} more` : '');
  return `asset price event missed: stored prices changed without a notification of ${names}`;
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
 * Its reads would also repair a notification that was lost. So whatever started a read, it compares the rows of each asset
 * with those of the read before. Where they differ and no notification named the asset, it waits `announcedWithinMs` for
 * one and then logs that the event was missed. Only a notification of that asset counts (`announced`): neither that of
 * another one nor the read the hub asks for after each event (`refresh`), which may be the event this has sent itself.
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
  /** When the watch was started: from then on an app may have read an answer. */
  private startedAt = 0;
  /** The rows of each asset in the last read, as text. */
  private stored: ReadonlyMap<string, string> | null = null;
  /** The assets that were announced since the last successful read began, or `EVERY_ASSET`. */
  private named = new Set<string>();
  /** The changes that still wait for their notification: the assets one read found, until its time is up. */
  private readonly unannounced = new Set<{ assets: Set<string>; timer: NodeJS.Timeout }>();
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

  /**
   * Starts with the first open stream, whose client reads every answer it shows after `ready`, which the stream sends
   * without waiting for the first read here. So the first read does not take what it finds as what the apps know: an
   * instant that passed between this start and that read changed an answer an app may have read before it, and the
   * read tells of it (`read`).
   */
  start(): void {
    this.running = true;
    this.startedAt = Date.now();
    this.told = null;
    this.unsure = false;
    this.stored = null;
    if (!this.reading) {
      this.named.clear();
    }
    this.refresh();
  }

  /** Stops the reads with the last open stream. What still waits for its notification is logged all the same. */
  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Ends everything with the process. */
  close(): void {
    this.stop();
    this.unannounced.forEach(({ timer }) => clearTimeout(timer));
    this.unannounced.clear();
  }

  /** The database told of a write of these assets, or notifications may be lost and the apps read all they show again. */
  announced(assets: readonly string[] = [EVERY_ASSET]): void {
    assets.forEach((asset) => this.named.add(asset));
    for (const change of this.unannounced) {
      assets.forEach((asset) => (asset === EVERY_ASSET ? change.assets.clear() : change.assets.delete(asset)));
      if (change.assets.size === 0) {
        clearTimeout(change.timer);
        this.unannounced.delete(change);
      }
    }
  }

  /** Reads the stored times again, for prices that were stored: an answer or the next instant may be another one. */
  refresh(): void {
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
    const named = this.named;
    this.named = new Set();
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
        } else {
          // The first states: an app read its answers since the start, so what time alone changed since then is told.
          this.deliver(changedStates(answerStates(assets, this.startedAt), states));
        }
        this.told = states;
        this.compare(assets, named);
      }
      this.retryMs = this.options.minRetryMs;
      waitMs = Math.min(nextInstant(assets, now) - now, this.options.maxWaitMs);
    } catch (error) {
      this.log.warn(`times of the asset prices not read: ${String(error)}`);
      this.unsure = true;
      // The next read finds what was announced to this one.
      named.forEach((asset) => this.named.add(asset));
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

  /**
   * Notes the rows just read, and the assets whose rows changed without a notification. `named` are those announced before
   * the read; one announced during it may belong to this read or to the next.
   */
  private compare(rows: readonly AssetRows[], named: ReadonlySet<string>): void {
    const before = this.stored;
    this.stored = new Map(
      rows.map(({ asset, quotes, contract, series }) => [asset, JSON.stringify([quotes, contract, series])]),
    );
    const isAnnounced = (asset: string) =>
      [named, this.named].some((names) => names.has(asset) || names.has(EVERY_ASSET));
    const isWaiting = (asset: string) => [...this.unannounced].some(({ assets }) => assets.has(asset));
    const assets = new Set<string>();
    for (const [asset, stored] of this.stored) {
      // An asset without rows of the read before was just listed.
      const isChanged = stored !== (before?.get(asset) ?? stored);
      if (isChanged && !isAnnounced(asset) && !isWaiting(asset)) {
        assets.add(asset);
      }
    }
    if (assets.size === 0) {
      return;
    }
    const timer = setTimeout(() => {
      this.unannounced.delete(change);
      this.log.warn(missedMessage([...change.assets]));
    }, this.options.announcedWithinMs);
    timer.unref();
    const change = { assets, timer };
    this.unannounced.add(change);
  }
}
