import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { EvmParents } from './evm-ancestry';
import { EvmBlock, EvmProvider, EvmProviderUnavailable } from './evm-provider';

/**
 * The shortest time between two runs of the head job that a new block starts. Arbitrum has four blocks a second and each
 * run costs requests, so blocks that come faster share a run; none waits longer than this.
 */
export const HEAD_PACE_MS = 500;
/** How long after the job found a block its event can still be on the way. */
export const EVENT_GRACE_MS = 5_000;
/** Told blocks that are remembered: more than any network has during one run of the head job. */
const TOLD_BLOCKS = 256;

export type EvmHeadSubscriptionOptions = { minBackoffMs: number; maxBackoffMs: number };

const DEFAULT_OPTIONS: EvmHeadSubscriptionOptions = { minBackoffMs: 250, maxBackoffMs: 2_000 };

export type EvmHeadSubscriptionDependencies = {
  network: EvmNetworkId;
  provider: Pick<EvmProvider, 'subscribeHeads'>;
  /** Notes the parent of every told block, also of those no run takes: then the way down from a later one costs nothing. */
  parents?: Pick<EvmParents, 'note'>;
  /** Runs the head job now. */
  wake(): void;
  metrics: SyncMetrics;
  log: SyncLogger;
  now?: () => number;
};

/**
 * The event path of the new blocks of one network (docs/evm-foundation.md, section 7): holds the subscription of the
 * provider for as long as it runs, opens it again with a growing pause, and wakes the head job for each block and after
 * each opening, so whatever came while it was down is read at once.
 *
 * The interval of the head job is only the safety net. The job reports each block it found without being told. Events
 * come in the order of the chain, so once a higher block is told, or the subscription ends, the event of the found one
 * is lost: that is logged as a defect of this path. A subscription that says nothing for the grace after a found block
 * is replaced.
 */
export class EvmHeadSubscription {
  private state: 'new' | 'running' | 'stopped' = 'new';
  private close: (() => void) | undefined;
  private open = false;
  /** An attempt failed or the subscription was lost, and none is open since. */
  private down = false;
  private backoffMs: number;
  private retryTimer: NodeJS.Timeout | undefined;
  private paceTimer: NodeJS.Timeout | undefined;
  private askTimer: NodeJS.Timeout | undefined;
  /**
   * A request of a user was notified and no run has begun since. True at the start: what was asked before this service
   * listened had no notification to lose.
   */
  private isAsked = true;
  /** The grace of a request the head job found without its notification. */
  private unheardTimer: NodeJS.Timeout | undefined;
  private wokeAt = -Infinity;
  /** The newest told block that no run has taken. */
  private head: EvmBlock | null = null;
  /** The hashes of the newest told blocks: a reorg tells another block of the same height. */
  private told: Hex[] = [];
  /** Blocks the job found by itself and no event has named yet, each with the end of its grace. */
  private missed: { block: EvmBlock; timer: NodeJS.Timeout }[] = [];
  /** No run has begun since the subscription opened. */
  private isFresh = false;
  /** The run reads what came before the subscription opened: it was never to be told of it. */
  private catchesUp = false;
  private readonly now: () => number;

  constructor(
    private readonly deps: EvmHeadSubscriptionDependencies,
    private readonly options: EvmHeadSubscriptionOptions = DEFAULT_OPTIONS,
  ) {
    this.backoffMs = options.minBackoffMs;
    this.now = deps.now ?? Date.now;
  }

  /** Begins; only the first call does something, and none after `stop`. */
  start(): void {
    if (this.state === 'new') {
      this.state = 'running';
      this.connect();
    }
  }

  stop(): void {
    this.state = 'stopped';
    clearTimeout(this.retryTimer);
    clearTimeout(this.paceTimer);
    clearTimeout(this.askTimer);
    clearTimeout(this.unheardTimer);
    this.missed.forEach(({ timer }) => clearTimeout(timer));
    this.close?.();
  }

  /**
   * The newest block that was told and not taken yet; a run that takes it does not have to ask for it. Each run of the
   * head job begins with this.
   */
  take(): EvmBlock | null {
    this.catchesUp = !this.open || this.isFresh;
    this.isFresh = false;
    const head = this.head;
    this.head = null;
    return head;
  }

  /**
   * A user asked for a comparison: the head job asks the provider for its newest block. In the pace of the blocks, so any
   * number of requests costs no more than a fast network does.
   */
  asked(): void {
    if (this.state !== 'stopped') {
      this.isAsked = true;
      // The notification of a request the job found by itself has come after all.
      clearTimeout(this.unheardTimer);
      this.unheardTimer = undefined;
      this.wake();
    }
  }

  /**
   * Whether a request of a user was notified since the last call, or may have been while nobody listened. Each run of
   * the head job begins with this, before it looks for waiting requests.
   */
  takeAsked(): boolean {
    const isAsked = this.isAsked;
    this.isAsked = false;
    return isAsked;
  }

  /**
   * The head job found a waiting request of a user that no notification woke it for: the safety net did, or a block that
   * came by. The notification may still be on the way; one that has not come after the grace was lost, and that is
   * logged once as a defect of the event path. Notifications name no request, so any one ends the wait.
   */
  foundRequest(): void {
    if (this.state === 'stopped' || this.isAsked || this.unheardTimer) {
      return;
    }
    this.unheardTimer = setTimeout(() => {
      this.unheardTimer = undefined;
      const { network, metrics, log } = this.deps;
      const help = 'Requests of a user the head job found without their notification.';
      metrics.inc('wallet_sync_evm_reload_event_gaps_total', help, { network });
      log.warn('evm reload event gap', { network });
    }, EVENT_GRACE_MS).unref();
  }

  /** A run of the head job did not answer a request of a user: it runs again after this pause, one at a time. */
  askAgain(ms: number): void {
    if (this.state === 'stopped' || this.askTimer) {
      return;
    }
    this.askTimer = setTimeout(() => {
      this.askTimer = undefined;
      this.wake();
    }, ms).unref();
  }

  /** The head job stored a new block, also one that replaces another of its height, that nobody had told it of. */
  found(block: EvmBlock): void {
    if (this.told.includes(block.hash)) {
      return;
    }
    if (!this.open) {
      if (this.down) {
        this.logGap(block);
      }
      return;
    }
    if (this.catchesUp) {
      return;
    }
    // Its event may still be on the way.
    this.missed.push({ block, timer: setTimeout(() => this.silent(), EVENT_GRACE_MS).unref() });
  }

  /** Neither the event of a found block nor a later one came in time: another subscription takes the place of this one. */
  private silent(): void {
    this.close();
    this.lost(new EvmProviderUnavailable(`${this.deps.network} eth_subscribe: silent`));
  }

  /** Ends the wait for the events of these blocks; those that are lost are logged. */
  private settle(isSettled: (block: EvmBlock) => boolean, isLost: (block: EvmBlock) => boolean): void {
    const settled = this.missed.filter(({ block }) => isSettled(block));
    this.missed = this.missed.filter((entry) => !settled.includes(entry));
    for (const { block, timer } of settled) {
      clearTimeout(timer);
      if (isLost(block)) {
        this.logGap(block);
      }
    }
  }

  private logGap({ height }: EvmBlock): void {
    const { network, metrics, log } = this.deps;
    metrics.inc('wallet_sync_evm_head_event_gaps_total', 'New blocks the safety net found without their event.', {
      network,
    });
    log.warn('evm head event gap', { network, height, connected: this.open });
  }

  private connect(): void {
    this.close = this.deps.provider.subscribeHeads({
      onOpen: () => {
        this.open = true;
        this.isFresh = true;
        this.down = false;
        this.setMetric(1);
        this.deps.log.info('evm head subscription open', { network: this.deps.network });
        this.wake();
      },
      onHead: (head) => {
        // Only a subscription that delivers is a good one: one that opens and breaks again keeps its growing pause.
        this.backoffMs = this.options.minBackoffMs;
        this.head = head;
        this.deps.parents?.note(head.hash, head.parentHash);
        this.told = [head.hash, ...this.told].slice(0, TOLD_BLOCKS);
        // The event of a block below this one is lost; that of the block itself was only slower than the job. Another
        // block of the same height can be the one it replaced, so the found one still waits.
        this.settle(
          ({ height, hash }) => height < head.height || hash === head.hash,
          ({ hash }) => hash !== head.hash,
        );
        this.wake();
      },
      onEnd: (error) => this.lost(error),
    });
  }

  private lost(error: EvmProviderUnavailable): void {
    if (!this.down) {
      // Once per loss, not per attempt.
      this.deps.log.warn('evm head subscription lost', { network: this.deps.network, error });
    }
    // Nothing tells of the found blocks anymore.
    this.settle(
      () => true,
      () => true,
    );
    // What it told last can be old by the time the next one opens: the run after the loss asks for the newest block.
    this.head = null;
    this.open = false;
    this.down = true;
    this.setMetric(0);
    // Spread, so the six networks and several processes do not all come back at the same moment.
    const delay = this.backoffMs * (0.5 + Math.random() / 2);
    this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs);
    this.retryTimer = setTimeout(() => this.connect(), delay).unref();
  }

  private wake(): void {
    if (this.paceTimer) {
      return;
    }
    const run = () => {
      this.paceTimer = undefined;
      this.wokeAt = this.now();
      this.deps.wake();
    };
    const wait = this.wokeAt + HEAD_PACE_MS - this.now();
    if (wait <= 0) {
      run();
    } else {
      // Never longer, also when the clock was set back.
      this.paceTimer = setTimeout(run, Math.min(wait, HEAD_PACE_MS)).unref();
    }
  }

  private setMetric(value: 0 | 1): void {
    const help = 'The subscription to the new blocks of an EVM network is open (1) or not (0).';
    this.deps.metrics.set('wallet_sync_evm_head_subscribed', help, { network: this.deps.network }, value);
  }
}
