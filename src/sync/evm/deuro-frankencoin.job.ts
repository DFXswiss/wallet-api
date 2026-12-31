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
  store: Pick<DeuroFrankencoinStore, 'save' | 'pendingReload' | 'completeReloads'>;
  /** Throws until the chain id of the provider is confirmed (`EvmChainGuard`). */
  confirmChain(): Promise<void>;
  log: Pick<SyncLogger, 'warn'>;
  now?: () => number;
};

/**
 * Keeps the contract state of the feature `dEUROFrankencoin` that belongs to no account (docs/sync-service.md, "EVM
 * networks"): the reserve and the price of FPS, and the rates of both dEURO savings contracts. It runs when the head job
 * stored a head (`headStored`) and when an account asked for a reload (`reloadRequested`): each tells whether the caller
 * has to trigger the runner, which starts the run at once or as soon as the current one ends. A run that finds a newer
 * block without either is the safety net, and says that the event was missed. Every good run whose block is not older than
 * the stored one ends the reloads that were asked for before it read them, whatever started it.
 *
 * A run waits only while the last read began less than `READ_GAP_MS` ago. It then takes every reload asked for meanwhile
 * along, and a stored head ends the wait.
 */
export class DeuroFrankencoinJob implements SyncJob {
  readonly name = 'evm.Ethereum.deuro-frankencoin';
  readonly intervalMs = STATE_INTERVAL_MS;
  private readonly now: () => number;
  /** The stored heads and reloads this process was told of, and how many of them the last good run knew at its start. */
  private events = 0;
  private eventsRead = 0;
  /** The stored block after the last good run of this process. */
  private height: number | null = null;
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
    this.events += 1;
    this.isHeadNew = true;
    const isWaiting = this.endWait !== undefined;
    this.endWait?.();
    return !isWaiting;
  }

  /**
   * An account asked for a fresh comparison, which may find a block before the head job does. Whether a run has to be
   * started for it: one that waits for its turn takes it along.
   */
  reloadRequested(): boolean {
    this.events += 1;
    return this.endWait === undefined;
  }

  async run(): Promise<{ lagSeconds?: number }> {
    const { confirmChain, provider, store, log } = this.deps;
    for (let left = this.untilTurn(); left > 0; left = this.untilTurn()) {
      await this.wait(left);
    }
    // From here on a request may come too late for this run, so it starts the next one.
    this.isHeadNew = false;
    const events = this.events;
    const reload = await store.pendingReload();
    // `confirmChain` asks the provider as well while the chain id is not confirmed.
    this.readAt = performance.now();
    await confirmChain();
    const state = await readContractState(provider);
    const stored = await store.save(state);
    // Compared with the events of now: a head that was stored while this run was in flight was not missed.
    if (this.height !== null && stored.height > this.height && this.events === this.eventsRead) {
      log.warn('evm head event missed', { job: this.name, from: this.height, height: stored.height });
    }
    this.eventsRead = events;
    this.height = stored.height;
    const ageMs = Math.max(0, this.now() - stored.time.getTime());
    if (ageMs > STATE_MAX_AGE_MS) {
      throw new Error('Ethereum: the stored contract state is stale');
    }
    // A node that is behind the stored block compared nothing new: the reload waits for a run that does.
    if (reload !== null && state.block.height >= stored.height) {
      await store.completeReloads(reload);
    }
    return { lagSeconds: Math.round(ageMs / 1000) };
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
