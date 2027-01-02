import { setTimeout as delay } from 'node:timers/promises';
import type { SyncLogger } from '../logger';
import type { NodeTip, WaystoneNodeClient } from './waystone-node-client';

export type BlockWatchOptions = {
  /** How long the node holds one call open; below the time limit of a call (`NODE_TIMEOUT_MS`). */
  waitMs: number;
  /** The pause after a wait that ended without a change, so a node that answers at once is not asked in a loop. */
  idleMs: number;
  minBackoffMs: number;
  maxBackoffMs: number;
};

export const BLOCK_WATCH_OPTIONS: BlockWatchOptions = {
  waitMs: 20_000,
  idleMs: 100,
  minBackoffMs: 500,
  maxBackoffMs: 5_000,
};

/**
 * Announces every change of the tip of the Waystone node the moment it happens (docs/sync-service.md, "Events of the
 * Waystone jobs"): one call `waitfornewblock` is always open, and the node answers it as soon as its tip is another
 * block than the last one the watch knows. That is a new block as well as a reorg to a lower or the same height, also one
 * without a new block (`invalidateblock`). The hash goes with every call, so a change between two calls is answered at
 * once. The first call and the first one after a lost node know no tip and are answered at once too; the job reads the
 * blocks from its own stored tip. Losing the node is announced once, so its state changes at once.
 */
export class WaystoneBlockWatch {
  private readonly stopping = new AbortController();
  private running: Promise<void> | undefined;

  constructor(
    private readonly node: Pick<WaystoneNodeClient, 'waitForTipChange'>,
    /** Called with every other tip, and without one when the node is lost. */
    private readonly announce: (tip?: NodeTip) => void,
    private readonly log: SyncLogger,
    private readonly options: BlockWatchOptions = BLOCK_WATCH_OPTIONS,
  ) {}

  start(): void {
    this.running ??= this.watch();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await this.running;
  }

  private async watch(): Promise<void> {
    const { signal } = this.stopping;
    const { waitMs, idleMs, minBackoffMs, maxBackoffMs } = this.options;
    let tip: NodeTip | undefined;
    let lost = false;
    let backoffMs = minBackoffMs;
    while (!signal.aborted) {
      let pauseMs = 0;
      try {
        const next = await this.node.waitForTipChange(tip?.hash, waitMs, signal);
        if (lost) {
          this.log.info('waystone block watch back', { height: next.height });
        }
        lost = false;
        backoffMs = minBackoffMs;
        if (next.hash === tip?.hash) {
          pauseMs = idleMs;
        } else {
          tip = next;
          this.announce(tip);
        }
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        tip = undefined;
        if (!lost) {
          lost = true;
          this.log.warn('waystone block watch lost: new blocks wait for the interval of the job', {
            reason: (error as Error).message,
          });
          this.announce();
        }
        pauseMs = backoffMs;
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      }
      if (pauseMs > 0) {
        await delay(pauseMs, undefined, { signal, ref: false }).catch(() => undefined);
      }
    }
  }
}
