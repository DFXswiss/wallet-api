import { ContractFunction, decodeValues, encodeCall } from '../../deuro-frankencoin/calldata';
import { APPLY_CHANGE, CONTRACTS, ContractView, VIEWS } from '../../deuro-frankencoin/contracts';
import { spotPrice } from '../../deuro-frankencoin/equity-math';
import { reloadTimeOf } from '../../deuro-frankencoin/reload-key';
import type { SavingsVersion } from '../../deuro-frankencoin/savings';
import { STATE_MAX_AGE_MS } from '../../deuro-frankencoin/state-age';
import { MULTICALL3, MulticallCall, decodeAggregate3, encodeAggregate3 } from '../../evm/evm-abi';
import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { ContractState, DeuroFrankencoinStore, FrankencoinState } from './deuro-frankencoin-store';
import { NODE_BEHIND_PAUSES_MS, pause } from './evm-account-run';
import { EvmBlock, EvmBlockUnknown, EvmProvider } from './evm-provider';

/** The safety net alone: every stored head starts a run. */
export const STATE_INTERVAL_MS = 60_000;
/**
 * The least time from the start of one read of the chain to the start of the next, unless a stored head asks for it: all
 * accounts together cannot use up the request budget the head job lives on with their reloads.
 */
export const READ_GAP_MS = 1_000;
/**
 * Names of requests kept until a run ends them, as many as the limiters keep accounts; the least recently named one is
 * dropped beyond. Every run that can read the pending requests forgets those that are over. So they grow only while the
 * database does not answer, or while the provider is down and the reloads of more and more accounts stay pending.
 */
export const ANNOUNCED_MAX = 100_000;

/** The name of a request without its ID, as a database gives it before the migration of the ID. */
const timeNameOf = (key: string): string => String(reloadTimeOf(key));

type ContractName = keyof typeof CONTRACTS;

const SAVINGS: readonly (readonly [SavingsVersion, ContractName])[] = [
  ['v2', 'savingsV2'],
  ['v3', 'savingsV3'],
];
const RATE_VIEWS = [VIEWS.currentRatePPM, VIEWS.nextRatePPM, VIEWS.nextChange, VIEWS.currentTicks] as const;

/** What one read asks for, in this order. */
const READS: readonly (readonly [ContractName, ContractView])[] = [
  ['zchf', VIEWS.equity],
  ['fps', VIEWS.totalSupply],
  ['fps', VIEWS.price],
  ['deuro', VIEWS.equity],
  ...SAVINGS.flatMap(([, contract]) => RATE_VIEWS.map((view) => [contract, view] as const)),
];

const call = (contract: ContractName, fn: ContractFunction): MulticallCall => ({
  target: CONTRACTS[contract].address.toLowerCase() as Hex,
  data: encodeCall(fn, []) as Hex,
});

/** The simulated `applyChange` comes last: within the call it changes the state the views read. */
const CALLS: readonly MulticallCall[] = [
  ...READS.map(([contract, view]) => call(contract, view)),
  ...SAVINGS.map(([, contract]) => call(contract, APPLY_CHANGE)),
];

/**
 * Reads the whole state at this block, by its hash, with one call of Multicall3. Anything missing or malformed is an
 * error, and so is a price that is not the one this service computes from the same reserve: its quotes would be wrong
 * then.
 */
export async function readContractState(provider: Pick<EvmProvider, 'read'>, block: EvmBlock): Promise<ContractState> {
  const { result } = await provider.read(MULTICALL3, encodeAggregate3(CALLS), block);
  const answers = decodeAggregate3(result);
  if (answers.length !== CALLS.length) {
    throw new Error('the contract state is incomplete');
  }
  const values = READS.map(([contract, view], index) => {
    if (!answers[index].success) {
      throw new Error(`${view.name}() of ${contract} failed`);
    }
    return decodeValues(view.outputs, answers[index].data)[0] as bigint;
  });
  const [equity, totalSupply, price, deuroEquity] = values;
  if (price !== spotPrice({ equity, totalSupply })) {
    throw new Error('price() of fps does not follow from its reserve');
  }
  const seconds = BigInt(Math.floor(block.time.getTime() / 1000));
  const savings = SAVINGS.map(([version], index) => {
    const first = READS.length - RATE_VIEWS.length * (SAVINGS.length - index);
    const [currentRatePpm, nextRatePpm, nextChange, currentTicks] = values.slice(first, first + RATE_VIEWS.length);
    // The contract refuses `applyChange` also when there is nothing to apply yet; only a refusal of a due change counts.
    const isDue = nextRatePpm !== currentRatePpm && seconds >= nextChange;
    const applyChangeFails = isDue && !answers[READS.length + index].success;
    return { version, currentRatePpm, nextRatePpm, nextChange, applyChangeFails, currentTicks, deuroEquity };
  });
  return { block, frankencoin: { equity, totalSupply, price }, savings };
}

export type DeuroFrankencoinDependencies = {
  provider: Pick<EvmProvider, 'read'>;
  store: Pick<DeuroFrankencoinStore, 'head' | 'save' | 'pendingReloads' | 'completeReloads'>;
  /** Throws until the chain id of the provider is confirmed (`EvmChainGuard`). */
  confirmChain(): Promise<void>;
  /**
   * The state of the block of this time is stored: what is derived from it follows. `state` is the state of FPS this run
   * stored; absent when the stored state is that of a later block, which this run did not write.
   */
  onStored?(blockTime: Date, state?: FrankencoinState): void;
  log: Pick<SyncLogger, 'warn'>;
  /**
   * Takes the reloads a run could end, with the block it compared the state at, for what else has to be read for them:
   * whoever takes them ends them with `endReloads`, and only while the state of that block holds. The run does not wait
   * for it. Without it the run ends them itself.
   */
  onCompared?(reloads: readonly string[], block: EvmBlock): void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

/**
 * Keeps the contract state of the feature `dEUROFrankencoin` that belongs to no account (docs/sync-service.md, "EVM
 * networks"): the reserve and the price of FPS, and the rates of both dEURO savings contracts. It runs when the head job
 * stored a head (`headStored`) and when an account asked for a reload (`reloadRequested`): each tells whether the caller
 * has to trigger the runner, which starts the run at once or as soon as the current one ends. It reads at the stored head,
 * by its hash, and stores only while that block is on the chain, so no node can answer from a chain a reorg replaced.
 * Every good run whose block
 * is not older than the stored one ends the reloads whose last request it found at its start, whatever started it, or
 * hands them over (`onCompared`).
 *
 * The job is also the safety net of both events, and says when one was missed: a newer block that no stored head
 * announced, and a reload it ends although no notification named it.
 *
 * A run waits only while the last read began less than `READ_GAP_MS` ago. It then takes every reload asked for meanwhile
 * along, and a stored head ends the wait.
 */
export class DeuroFrankencoinJob implements SyncJob {
  readonly name = 'evm.Ethereum.deuro-frankencoin';
  readonly intervalMs = STATE_INTERVAL_MS;
  private readonly now: () => number;
  /**
   * The stored heads above `height` this process was told of, and how many of them the last run that judged them knew at
   * its start.
   */
  private heads = 0;
  private headsRead = 0;
  /** The stored block after that run. */
  private height: number | null = null;
  /** A newer block that a run found before a stored head announced it, and the timer that ends the wait for that head. */
  private newer = 0;
  private headTimer: NodeJS.Timeout | undefined;
  /** The same count of what starts a run without news of a block: the calls of `reloadRequested`, and repeated heads. */
  private asked = 0;
  private askedRead = 0;
  /** The requests notifications named and no run ended yet, the least recently named first. */
  private readonly announced = new Set<string>();
  /** The time a request must be later than to be judged (`reloadTimeOf`); until the listener connects none is. */
  private judgedAfter = Infinity;
  /** A notification carried the ID of a request, so the database gives every request one (`reloadRequestedAt`). */
  private isNamed = false;
  /** A head was stored that no run has read yet: it never waits. */
  private isHeadNew = false;
  /** When the last read began, on the monotonic clock. */
  private readAt = -Infinity;
  /** Ends the wait of a run for its turn; undefined while none waits. */
  private endWait: (() => void) | undefined;

  constructor(private readonly deps: DeuroFrankencoinDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * The head job stored a head of this height. Whether a run has to be started for it: one that waits for its turn begins
   * now. A head that is not above the last judged block, as one the provider answers again or one after a reorg, is read
   * as well, but it tells of no new block: the wait for the head of a newer one goes on.
   */
  headStored(height: number): boolean {
    if (this.height === null || height > this.height) {
      this.heads += 1;
      this.stop();
    } else {
      this.asked += 1;
    }
    this.isHeadNew = true;
    const isWaiting = this.endWait !== undefined;
    this.endWait?.();
    return !isWaiting;
  }

  /** Ends the wait for the head of a newer block, with the service or because a newer head came. */
  stop(): void {
    clearTimeout(this.headTimer);
    this.headTimer = undefined;
  }

  /**
   * The listener connected, and this was the time of the database in microseconds once it listened: nobody
   * may have heard of a request made until then, and every later one sends its notification to this connection.
   */
  listening(at: string): void {
    this.judgedAfter = Number(at);
  }

  /**
   * An account asked for a fresh comparison: the notification names the request (`RELOAD_KEY`). Without a name the listener
   * has just connected, and any may have been made before. Whether a run has to be started for it: one that waits for its
   * turn takes it along.
   */
  reloadRequested(key: string | undefined): boolean {
    this.asked += 1;
    if (key !== undefined) {
      this.isNamed = true;
      this.announce(key);
    }
    return this.endWait === undefined;
  }

  /**
   * The same of a notification with the time of the request alone. Before the migration
   * `1799577000000-DeuroFrankencoinReloadId` it is the only one; after it a request sends both, and this one says nothing
   * new. The time is the name of the request until the migration gives it an ID, and tells of it also afterwards
   * (`timeNameOf`): of this request alone, not of an earlier one.
   */
  reloadRequestedAt(time: string): boolean {
    if (this.isNamed) {
      return false;
    }
    this.announce(time);
    return this.reloadRequested(undefined);
  }

  /** Keeps the name of a request. One without a time names none, and the limit could not go by it. */
  private announce(key: string): void {
    if (Number.isNaN(reloadTimeOf(key))) {
      return;
    }
    // Named again it moves to the end, which keeps the order of the last use. A name with an ID replaces the time alone.
    this.forget(key);
    this.announced.add(key);
    this.forgetOldest();
  }

  /** Forgets what named this request, and says whether anything did. */
  private forget(key: string): boolean {
    const hadTime = this.announced.delete(timeNameOf(key));
    return this.announced.delete(key) || hadTime;
  }

  /** Keeps the names within their limit. What is forgotten cannot be judged any more, nor can an older request. */
  private forgetOldest(): void {
    if (this.announced.size <= ANNOUNCED_MAX) {
      return;
    }
    const [oldest] = this.announced;
    this.announced.delete(oldest);
    this.judgedAfter = Math.max(this.judgedAfter, reloadTimeOf(oldest));
  }

  async run(): Promise<{ lagSeconds?: number }> {
    const { confirmChain, store, onStored, onCompared } = this.deps;
    for (let left = this.untilTurn(); left > 0; left = this.untilTurn()) {
      await this.wait(left);
    }
    // From here on a request may come too late for this run, so it starts the next one.
    this.isHeadNew = false;
    const { heads, asked } = this;
    const [found] = await Promise.allSettled([this.pendingReloads()]);
    // `confirmChain` asks the provider as well while the chain id is not confirmed.
    this.readAt = performance.now();
    await confirmChain();
    const state = await this.readAtHead();
    const stored = state && (await store.save(state));
    if (stored === null) {
      // No head is stored yet, or a reorg came during the read. The next head starts a run, which also ends the reloads.
      return {};
    }
    // An older block changes nothing (`DeuroFrankencoinStore.save`): the stored state is then not the one read here.
    onStored?.(stored.time, state.block.height >= stored.height ? state.frankencoin : undefined);
    this.judgeHead(stored.height, heads, asked);
    const ageMs = Math.max(0, this.now() - stored.time.getTime());
    if (ageMs > STATE_MAX_AGE_MS) {
      throw new Error('Ethereum: the stored contract state is stale');
    }
    // Only now: the state is stored also while the pending reloads cannot be read.
    if (found.status === 'rejected') {
      throw found.reason;
    }
    const reloads = found.value;
    // A head below the stored block compared nothing new: the reload waits for a run that does.
    if (reloads.length > 0 && state.block.height >= stored.height) {
      if (onCompared) {
        onCompared(reloads, state.block);
      } else {
        await this.endReloads(reloads);
      }
    }
    return { lagSeconds: Math.round(ageMs / 1000) };
  }

  /**
   * The state at the stored head, null before the first one. A node that does not have the block yet, or no longer after
   * a reorg, is asked again after a moment, at the head that is stored then.
   */
  private async readAtHead(): Promise<ContractState | null> {
    const { provider, store } = this.deps;
    for (let attempt = 0; ; attempt += 1) {
      const head = await store.head();
      if (head === null) {
        return null;
      }
      try {
        return await readContractState(provider, head);
      } catch (error) {
        if (!(error instanceof EvmBlockUnknown) || attempt === NODE_BEHIND_PAUSES_MS.length) {
          throw error;
        }
      }
      await (this.deps.wait ?? pause)(NODE_BEHIND_PAUSES_MS[attempt]);
    }
  }

  /**
   * Ends the ones of these reloads that are still pending, and says how many of them no notification named. `complete`
   * marks them as done and answers which ones it did: who took them over may have more to check.
   */
  async endReloads(
    keys: readonly string[],
    complete: (keys: readonly string[]) => Promise<string[]> = (all) => this.deps.store.completeReloads(all),
  ): Promise<void> {
    // Noted first: a run that looks for the pending requests meanwhile forgets the names of those that end here.
    const named = new Set(keys.filter((key) => this.announced.has(key) || this.announced.has(timeNameOf(key))));
    const ended = await complete(keys);
    // Judged last: a notification that arrived until now was not missed. What did not end keeps its name: it may be
    // pending still, also under the ID the migration gave it meanwhile.
    const missed = this.takeMissed(ended, named);
    if (missed > 0) {
      this.deps.log.warn('evm reload event missed', { job: this.name, reloads: missed });
    }
  }

  /** The reloads to end. Forgets the requests that are over, or that a later one of the account replaced. */
  private async pendingReloads(): Promise<string[]> {
    const known = [...this.announced];
    const pending = await this.deps.store.pendingReloads();
    const isPending = new Set(pending.flatMap((key) => [key, timeNameOf(key)]));
    known.filter((key) => !isPending.has(key)).forEach((key) => this.announced.delete(key));
    return pending;
  }

  /**
   * How many of these ended requests no notification named although the listener would have heard it; `named` are those
   * that had a name before they ended.
   */
  private takeMissed(ended: readonly string[], named: ReadonlySet<string>): number {
    const silent = ended.filter((key) => !this.forget(key) && !named.has(key));
    return silent.filter((key) => reloadTimeOf(key) > this.judgedAfter).length;
  }

  /**
   * Says when the stored block is newer than after the last judged run and no newer head was stored since; `heads` and
   * `asked` are the counts of the start of this run. Compared with the counts of now: a head that was stored while the run
   * was in flight was not missed. A run a reload or a repeated head started may find a block before the head job does, so
   * it leaves the judgement to the next run neither asked for. The timer it starts judges at the latest: later reloads do
   * not move it, and a head that comes after it does not take the warning back.
   */
  private judgeHead(height: number, heads: number, asked: number): void {
    const isAsked = this.asked !== this.askedRead;
    this.askedRead = asked;
    if (this.height !== null && this.heads === this.headsRead && height > this.height) {
      this.newer = height;
      if (isAsked) {
        this.headTimer ??= setTimeout(() => this.headMissed(), STATE_INTERVAL_MS).unref();
      } else {
        this.headMissed();
      }
      return;
    }
    this.headsRead = heads;
    this.height = height;
  }

  private headMissed(): void {
    this.stop();
    this.deps.log.warn('evm head event missed', { job: this.name, from: this.height, height: this.newer });
    this.height = this.newer;
  }

  /** The rest of `READ_GAP_MS` since the last read began, in milliseconds; none while a head is to be read. */
  private untilTurn(): number {
    return this.isHeadNew ? 0 : this.readAt + READ_GAP_MS - performance.now();
  }

  /** Ends after this time, or with `endWait`. */
  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.endWait?.(), Math.ceil(ms));
      this.endWait = () => {
        clearTimeout(timer);
        this.endWait = undefined;
        resolve();
      };
    });
  }
}
