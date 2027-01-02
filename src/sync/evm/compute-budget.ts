import type { EvmNetworkId } from '../../evm/evm-networks';
import { EvmBudgetUsedUp } from './evm-provider';

/** What a request costs in compute units: on the bill (`units`) and in the limit per second (`throughput`). */
export type ComputeCost = { readonly units: number; readonly throughput: number };

/**
 * What a request is for. The later ones leave room for the earlier ones, so a long history never delays a payment, and no
 * number of looks at the transfer index (`index`) a balance (`accounts`). `payment` estimates and sends, `follow` is what
 * becomes of a payment: it leaves room for 27 sends a minute, and {@link SendsCap} leaves room for it. `proof` is what a
 * payment far below the head needs: it never delays a balance, and no look at the index and no history holds it back.
 */
export type ComputeUse = 'payment' | 'follow' | 'head' | 'accounts' | 'proof' | 'index' | 'history';

const SHARES: Readonly<Record<ComputeUse, number>> = {
  payment: 1,
  follow: 0.97,
  head: 0.95,
  accounts: 0.85,
  proof: 0.8,
  index: 0.75,
  history: 0.5,
};

const SECOND = 1_000;
const MINUTE = 60_000;

/**
 * The compute units one network may use in any minute: enough for a run of the head and of the changes twice a second,
 * the pace of new blocks (`HEAD_PACE_MS`), and for each of four blocks a second with its transactions, so a network with
 * fast blocks never falls behind by its budget.
 */
export const UNITS_PER_MINUTE = 36_000;
/**
 * The compute units all networks together may use in any second, counted by `throughput`. The provider allows 10,000;
 * the rest leaves room for the events of the subscriptions, which no budget can hold back.
 */
export const UNITS_PER_SECOND = 3_000;
/** How long a request waits for room in the second before it fails as unavailable. */
const MAX_WAIT_MS = 5_000;

/** The weights taken within the last `lengthMs`. */
export class SlidingWindow {
  private readonly entries: { at: number; weight: number }[] = [];
  private used = 0;

  constructor(
    private readonly limit: number,
    private readonly lengthMs: number,
  ) {}

  /** What was taken within the last `lengthMs`. */
  usedAt(now: number): number {
    while (this.entries.length > 0 && this.entries[0].at + this.lengthMs <= now) {
      this.used -= this.entries.shift().weight;
    }
    return this.used;
  }

  /** Milliseconds until `weight` fits below the share of the limit; 0 when it fits now. */
  waitFor(weight: number, share: number, now: number): number {
    let excess = this.usedAt(now) + weight - this.limit * share;
    if (excess <= 0) {
      return 0;
    }
    for (const entry of this.entries) {
      excess -= entry.weight;
      if (excess <= 0) {
        return entry.at + this.lengthMs - now;
      }
    }
    return Infinity;
  }

  take(weight: number, now: number): void {
    this.entries.push({ at: now, weight });
    this.used += weight;
  }
}

/** The requests of the sender of one network in any minute: at most 12,000 of its 36,000 units. */
export const SENDS_PER_MINUTE = 300;

/**
 * The requests of the proofs far below the head of one network in any minute: at most 6,240 of its 36,000 units, so
 * beside them the accounts keep 24,360 of the 30,600 of their share.
 */
export const PROOFS_PER_MINUTE = 240;

/** A cap of the requests of one caller in any minute (`charge` of `EvmRpcOptions`), beside its share of the budget. */
class RequestsCap {
  private readonly minute: SlidingWindow;

  constructor(
    limit: number,
    private readonly what: string,
    private readonly now: () => number,
  ) {
    this.minute = new SlidingWindow(limit, MINUTE);
  }

  take(): void {
    const now = this.now();
    if (this.minute.waitFor(1, 1, now) > 0) {
      throw new EvmBudgetUsedUp(`${this.what} of the minute are used up`);
    }
    this.minute.take(1, now);
  }
}

/** So no number of payments to send keeps others from being followed. */
export class SendsCap extends RequestsCap {
  constructor(network: EvmNetworkId, now: () => number = Date.now) {
    super(SENDS_PER_MINUTE, `${network}: the requests to send payments`, now);
  }
}

/** So no payment, however far below the head, keeps the balances from being read. */
export class ProofsCap extends RequestsCap {
  constructor(network: EvmNetworkId, now: () => number = Date.now) {
    super(PROOFS_PER_MINUTE, `${network}: the requests to prove old blocks`, now);
  }
}

/** The nonces read per head for the payments of one network (`EvmNonceReads`): this many at once after a pause, */
export const NONCES_AT_A_HEAD = 120;
/** and this many a second however long it goes on: at most 360 requests, 7,200 of the 36,000 units, in any minute. */
export const NONCES_PER_SECOND = 4;

/**
 * So no number of waiting payments keeps the balances from being read. It fills up again all the time: unlike a cap of a
 * whole minute it never leaves a payment without any read for the rest of one.
 */
export class NoncesCap {
  private left = NONCES_AT_A_HEAD;
  private at: number;

  constructor(
    private readonly network: EvmNetworkId,
    private readonly now: () => number = Date.now,
  ) {
    this.at = now();
  }

  take(): void {
    const now = this.now();
    this.left = Math.min(NONCES_AT_A_HEAD, this.left + (Math.max(0, now - this.at) / SECOND) * NONCES_PER_SECOND);
    this.at = now;
    if (this.left < 1) {
      throw new EvmBudgetUsedUp(`${this.network}: the requests for the nonces of the payments are used up`);
    }
    this.left -= 1;
  }
}

/**
 * The request budget of the EVM provider (docs/evm-foundation.md, section 7), one per process, in memory. Every request
 * takes its cost before it is sent, from a sliding minute of its network and from one sliding second all networks
 * share, so neither maximum can be exceeded. A full second is waited for; a full minute is not: the request fails as
 * unavailable at once and the job goes on in its next run.
 */
export class ComputeBudget {
  private readonly second = new SlidingWindow(UNITS_PER_SECOND, SECOND);
  private readonly minutes = new Map<EvmNetworkId, SlidingWindow>();
  private readonly blockedUntil = new Map<EvmNetworkId, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /**
   * Takes the cost of one request, after a wait for the second if needed; throws when the budget is used up. `charge`
   * counts the request against a narrower cap of its caller in the same step, after the wait; when it throws, nothing is
   * taken.
   */
  async take(
    network: EvmNetworkId,
    cost: ComputeCost,
    use: ComputeUse,
    charge?: (units: number) => void,
  ): Promise<void> {
    const deadline = this.now() + MAX_WAIT_MS;
    for (;;) {
      const now = this.now();
      if (now < (this.blockedUntil.get(network) ?? 0)) {
        throw new EvmBudgetUsedUp(`${network}: the provider asked to wait`);
      }
      const minute = this.minuteOf(network);
      if (minute.waitFor(cost.units, SHARES[use], now) > 0) {
        throw new EvmBudgetUsedUp(`${network}: the request budget of the minute is used up`);
      }
      const wait = this.second.waitFor(cost.throughput, SHARES[use], now);
      if (wait === 0) {
        charge?.(cost.units);
        minute.take(cost.units, now);
        this.second.take(cost.throughput, now);
        return;
      }
      if (now + wait > deadline) {
        throw new EvmBudgetUsedUp(`${network}: the request budget of the second is used up`);
      }
      await this.sleep(wait);
    }
  }

  /** After a 429 the network asks nothing for a whole minute. */
  block(network: EvmNetworkId): void {
    this.blockedUntil.set(network, this.now() + MINUTE);
  }

  private minuteOf(network: EvmNetworkId): SlidingWindow {
    let window = this.minutes.get(network);
    if (!window) {
      window = new SlidingWindow(UNITS_PER_MINUTE, MINUTE);
      this.minutes.set(network, window);
    }
    return window;
  }
}
