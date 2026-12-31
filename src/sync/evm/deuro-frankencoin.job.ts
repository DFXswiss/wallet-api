import { ContractFunction, decodeValues, encodeCall } from '../../deuro-frankencoin/calldata';
import { APPLY_CHANGE, CONTRACTS, ContractView, VIEWS } from '../../deuro-frankencoin/contracts';
import { spotPrice } from '../../deuro-frankencoin/equity-math';
import type { SavingsVersion } from '../../deuro-frankencoin/savings';
import { STATE_MAX_AGE_MS } from '../../deuro-frankencoin/state-age';
import { MULTICALL3, MulticallCall, decodeAggregate3, encodeAggregate3 } from '../../evm/evm-abi';
import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { ContractState, DeuroFrankencoinStore } from './deuro-frankencoin-store';
import type { EvmProvider } from './evm-provider';

/** The safety net alone: every stored head starts a run. */
export const STATE_INTERVAL_MS = 60_000;
/**
 * The least time from the start of one read of the chain to the start of the next, unless a stored head asks for it: all
 * accounts together cannot use up the request budget the head job lives on with their reloads.
 */
export const READ_GAP_MS = 1_000;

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
 * Reads the whole state at one block, with one call of Multicall3. Anything missing or malformed is an error, and so is a
 * price that is not the one this service computes from the same reserve: its quotes would be wrong then.
 */
export async function readContractState(provider: Pick<EvmProvider, 'read'>): Promise<ContractState> {
  const { result, block } = await provider.read(MULTICALL3, encodeAggregate3(CALLS));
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
  store: Pick<DeuroFrankencoinStore, 'save' | 'pendingReloads' | 'completeReloads'>;
  /** Throws until the chain id of the provider is confirmed (`EvmChainGuard`). */
  confirmChain(): Promise<void>;
  /** The state of the block of this time is stored: what is derived from it follows. */
  onStored?(blockTime: Date): void;
  log: Pick<SyncLogger, 'warn'>;
  now?: () => number;
};

/**
 * Keeps the contract state of the feature `dEUROFrankencoin` that belongs to no account (docs/sync-service.md, "EVM
 * networks"): the reserve and the price of FPS, and the rates of both dEURO savings contracts. It runs when the head job
 * stored a head (`headStored`) and when an account asked for a reload (`reloadRequested`): each tells whether the caller
 * has to trigger the runner, which starts the run at once or as soon as the current one ends. Every good run whose block
 * is not older than the stored one ends the reloads whose last request it found at its start, whatever started it.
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
  /** The stored heads this process was told of, and how many of them the last run that judged them knew at its start. */
  private heads = 0;
  private headsRead = 0;
  /** The stored block after that run. */
  private height: number | null = null;
  /** The same count of the calls of `reloadRequested`. */
  private asked = 0;
  private askedRead = 0;
  /** The requests that notifications named and that no run has found ended since. */
  private readonly announced = new Set<string>();
  /**
   * How often every request made until then counted as announced: at the start of the process and with every connection of
   * the listener, which logs itself that it was lost. And how many of these times a run has read the requests since.
   */
  private catchUps = 1;
  private catchUpsRead = 0;
  /** A head was stored that no run has read yet: it never waits. */
  private isHeadNew = false;
  /** When the last read began, on the monotonic clock. */
  private readAt = -Infinity;
  /** Ends the wait of a run for its turn; undefined while none waits. */
  private endWait: (() => void) | undefined;

  constructor(private readonly deps: DeuroFrankencoinDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** The head job stored a head. Whether a run has to be started for it: one that waits for its turn begins now. */
  headStored(): boolean {
    this.heads += 1;
    this.isHeadNew = true;
    const isWaiting = this.endWait !== undefined;
    this.endWait?.();
    return !isWaiting;
  }

  /**
   * An account asked for a fresh comparison: the notification names the request (`RELOAD_KEY`), and without a name any may
   * have been made while no connection listened. Whether a run has to be started for it: one that waits for its turn takes
   * it along.
   */
  reloadRequested(key: string | undefined): boolean {
    this.asked += 1;
    if (key === undefined) {
      this.catchUps += 1;
    } else {
      this.announced.add(key);
    }
    return this.endWait === undefined;
  }

  async run(): Promise<{ lagSeconds?: number }> {
    const { confirmChain, provider, store, onStored, log } = this.deps;
    for (let left = this.untilTurn(); left > 0; left = this.untilTurn()) {
      await this.wait(left);
    }
    // From here on a request may come too late for this run, so it starts the next one.
    this.isHeadNew = false;
    const { heads, asked } = this;
    const reloads = await this.pendingReloads();
    // `confirmChain` asks the provider as well while the chain id is not confirmed.
    this.readAt = performance.now();
    await confirmChain();
    const state = await readContractState(provider);
    const stored = await store.save(state);
    onStored?.(stored.time);
    this.judgeHead(stored.height, heads, asked);
    const ageMs = Math.max(0, this.now() - stored.time.getTime());
    if (ageMs > STATE_MAX_AGE_MS) {
      throw new Error('Ethereum: the stored contract state is stale');
    }
    // A node that is behind the stored block compared nothing new: the reload waits for a run that does.
    if (reloads.length > 0 && state.block.height >= stored.height) {
      await store.completeReloads(reloads);
      // Judged last: a notification that arrived while this run was in flight was not missed.
      const missed = reloads.filter((key) => !this.announced.has(key));
      if (missed.length > 0 && this.catchUps === this.catchUpsRead) {
        log.warn('evm reload event missed', { job: this.name, reloads: missed.length });
      }
    }
    return { lagSeconds: Math.round(ageMs / 1000) };
  }

  /** The reloads to end. Forgets the announced requests that are over, or that a later one of the account replaced. */
  private async pendingReloads(): Promise<string[]> {
    const { catchUps } = this;
    const known = [...this.announced];
    const pending = await this.deps.store.pendingReloads();
    const isPending = new Set(pending);
    known.filter((key) => !isPending.has(key)).forEach((key) => this.announced.delete(key));
    if (catchUps > this.catchUpsRead) {
      pending.forEach((key) => this.announced.add(key));
      this.catchUpsRead = catchUps;
    }
    return pending;
  }

  /**
   * Says when the stored block is newer than after the last judged run and no head was stored since; `heads` and `asked`
   * are the counts of the start of this run. Compared with the counts of now: a head that was stored while the run was in
   * flight was not missed. A run a reload started may find a block before the head job does, so it leaves the judgement to
   * the next run.
   */
  private judgeHead(height: number, heads: number, asked: number): void {
    const isAsked = this.asked !== this.askedRead;
    this.askedRead = asked;
    if (this.height !== null && this.heads === this.headsRead) {
      if (isAsked) {
        return;
      }
      if (height > this.height) {
        this.deps.log.warn('evm head event missed', { job: this.name, from: this.height, height });
      }
    }
    this.headsRead = heads;
    this.height = height;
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
