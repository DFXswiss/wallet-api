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
  /** When the first run since then read that found a newer block without a stored head and left the judgement. */
  private newerSince: number | undefined;
  /** The same count of the calls of `reloadRequested`. */
  private asked = 0;
  private askedRead = 0;
  /**
   * How many notifications named each request, less the requests ended since: two accounts that ask in the same
   * microsecond share a name, but each sends a notification of its own.
   */
  private readonly announced = new Map<string, number>();
  /** Requests made while no connection listened: nobody could be told of them, so they are not judged. */
  private readonly unheard = new Set<string>();
  /** How often the listener connected. It logs itself that a connection was lost. */
  private connections = 0;
  /** The requests that were pending when it last connected, undefined if they could not be read; until a run takes them. */
  private atConnection: Promise<string[] | undefined> | undefined;
  /** Nobody listened until now, as far as this process can tell: the next look for requests finds unheard ones only. */
  private isAllUnheard = true;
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
   * An account asked for a fresh comparison: the notification names the request (`RELOAD_KEY`). Without a name the listener
   * has just connected, and any may have been made before: they are read at once and not by the next run, which may come
   * later than a request that does send its notification to this connection. Whether a run has to be started for it: one
   * that waits for its turn takes it along.
   */
  reloadRequested(key: string | undefined): boolean {
    this.asked += 1;
    if (key === undefined) {
      this.connections += 1;
      this.isAllUnheard = false;
      this.atConnection = this.deps.store.pendingReloads().catch(() => undefined);
    } else {
      this.announced.set(key, (this.announced.get(key) ?? 0) + 1);
    }
    return this.endWait === undefined;
  }

  async run(): Promise<{ lagSeconds?: number }> {
    const { confirmChain, provider, store, log } = this.deps;
    for (let left = this.untilTurn(); left > 0; left = this.untilTurn()) {
      await this.wait(left);
    }
    // From here on a request may come too late for this run, so it starts the next one.
    this.isHeadNew = false;
    const { heads, asked, connections } = this;
    const reloads = await this.pendingReloads();
    // `confirmChain` asks the provider as well while the chain id is not confirmed.
    this.readAt = performance.now();
    await confirmChain();
    const state = await readContractState(provider);
    const stored = await store.save(state);
    this.judgeHead(stored.height, heads, asked);
    const ageMs = Math.max(0, this.now() - stored.time.getTime());
    if (ageMs > STATE_MAX_AGE_MS) {
      throw new Error('Ethereum: the stored contract state is stale');
    }
    // A node that is behind the stored block compared nothing new: the reload waits for a run that does.
    if (reloads.length > 0 && state.block.height >= stored.height) {
      // Judged last: a notification that arrived while this run was in flight was not missed.
      const missed = this.takeMissed(await store.completeReloads(reloads));
      // The listener connected meanwhile: this run found its requests before that.
      if (missed > 0 && this.connections === connections) {
        log.warn('evm reload event missed', { job: this.name, reloads: missed });
      }
    }
    return { lagSeconds: Math.round(ageMs / 1000) };
  }

  /** The reloads to end. Forgets the requests that are over, or that a later one of the account replaced. */
  private async pendingReloads(): Promise<string[]> {
    const { atConnection } = this;
    if (atConnection !== undefined) {
      this.atConnection = undefined;
      const before = await atConnection;
      before?.forEach((key) => this.unheard.add(key));
      this.isAllUnheard ||= before === undefined;
    }
    const { isAllUnheard } = this;
    const known = [...this.announced.keys(), ...this.unheard];
    const pending = await this.deps.store.pendingReloads();
    const isPending = new Set(pending);
    for (const key of known.filter((name) => !isPending.has(name))) {
      this.announced.delete(key);
      this.unheard.delete(key);
    }
    if (isAllUnheard) {
      pending.forEach((key) => this.unheard.add(key));
      this.isAllUnheard = false;
    }
    return pending;
  }

  /** How many of these ended requests no notification named although one was due. Each takes one notification along. */
  private takeMissed(ended: readonly string[]): number {
    let missed = 0;
    for (const key of ended) {
      const named = this.announced.get(key) ?? 0;
      if (named > 1) {
        this.announced.set(key, named - 1);
      } else {
        this.announced.delete(key);
      }
      missed += named === 0 && !this.unheard.has(key) ? 1 : 0;
    }
    return missed;
  }

  /**
   * Says when the stored block is newer than after the last judged run and no head was stored since; `heads` and `asked`
   * are the counts of the start of this run. Compared with the counts of now: a head that was stored while the run was in
   * flight was not missed. A run a reload started may find a block before the head job does, so it leaves the judgement to
   * the next run, but not for longer than the interval of the job, after which a run without reloads would judge.
   */
  private judgeHead(height: number, heads: number, asked: number): void {
    const isAsked = this.asked !== this.askedRead;
    this.askedRead = asked;
    if (this.height !== null && this.heads === this.headsRead && height > this.height) {
      this.newerSince ??= this.readAt;
      if (isAsked && this.readAt - this.newerSince < STATE_INTERVAL_MS) {
        return;
      }
      this.deps.log.warn('evm head event missed', { job: this.name, from: this.height, height });
    }
    this.newerSince = undefined;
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
