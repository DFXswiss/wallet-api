import type { EvmNetworkId } from '../../evm/evm-networks';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import { EvmBlock, EvmProvider, EvmProviderUnavailable } from './evm-provider';

/**
 * The shortest time between two runs of the head job that a new block starts. Arbitrum has four blocks a second and each
 * run costs requests, so blocks that come faster share a run; none waits longer than this.
 */
export const HEAD_PACE_MS = 500;
/** How long after the job found a block its event can still be on the way. */
export const EVENT_GRACE_MS = 5_000;

export type EvmHeadSubscriptionOptions = { minBackoffMs: number; maxBackoffMs: number };

const DEFAULT_OPTIONS: EvmHeadSubscriptionOptions = { minBackoffMs: 250, maxBackoffMs: 2_000 };

export type EvmHeadSubscriptionDependencies = {
  network: EvmNetworkId;
  provider: Pick<EvmProvider, 'subscribeHeads'>;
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
 * The interval of the head job is only the safety net. The job reports each block it found without being told, and what
 * no event names is logged as a defect of this path. A subscription that says nothing while the chain goes on is
 * replaced.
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
  private wokeAt = -Infinity;
  /** The newest told block that no run has taken. */
  private head: EvmBlock | null = null;
  /** The height of the newest told block. */
  private told = -1;
  /** A block the job found by itself and no event has named yet. */
  private missed: { height: number; at: number } | null = null;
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
    this.close?.();
  }

  /** The newest block that was told and not taken yet; a run that takes it does not have to ask for it. */
  take(): EvmBlock | null {
    const head = this.head;
    this.head = null;
    return head;
  }

  /** The head job stored a new block of this height that nobody had told it of. */
  found(height: number): void {
    if (height <= this.told || (!this.open && !this.down)) {
      return;
    }
    if (this.open && this.missed === null) {
      // Its event may still be on the way.
      this.missed = { height, at: this.now() };
      return;
    }
    if (this.open && this.now() - this.missed.at < EVENT_GRACE_MS) {
      return;
    }
    const { network, metrics, log } = this.deps;
    metrics.inc('wallet_sync_evm_head_event_gaps_total', 'New blocks the safety net found without their event.', {
      network,
    });
    log.warn('evm head event gap', { network, height: this.missed?.height ?? height, connected: this.open });
    if (this.open) {
      this.close();
      this.lost(new EvmProviderUnavailable(`${network} eth_subscribe: silent`));
    }
  }

  private connect(): void {
    this.close = this.deps.provider.subscribeHeads({
      onOpen: () => {
        this.open = true;
        this.down = false;
        this.setMetric(1);
        this.deps.log.info('evm head subscription open', { network: this.deps.network });
        this.wake();
      },
      onHead: (head) => {
        // Only a subscription that delivers is a good one: one that opens and breaks again keeps its growing pause.
        this.backoffMs = this.options.minBackoffMs;
        this.head = head;
        this.told = head.height;
        if (this.missed !== null && head.height >= this.missed.height) {
          this.missed = null;
        }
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
    this.open = false;
    this.down = true;
    this.missed = null;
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
