import { AbiValue, decodeValues, encodeCall } from '../../deuro-frankencoin/calldata';
import { CONTRACTS, ContractView, VIEWS } from '../../deuro-frankencoin/contracts';
import { STATE_MAX_AGE_MS } from '../../deuro-frankencoin/state-age';
import { MULTICALL3, MulticallResult, decodeAggregate3, encodeAggregate3 } from '../../evm/evm-abi';
import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import type { AccountState, DeuroFrankencoinAccountsStore } from './deuro-frankencoin-accounts-store';
import { EvmAccountDependencies, EvmHeadMoved, requireAnswer, untilStopped } from './evm-account-run';
import { EvmBlock, EvmBlockUnknown, EvmProvider } from './evm-provider';

/** The safety net alone: events start every run of these jobs. */
export const ACCOUNTS_INTERVAL_MS = 60_000;
/** Addresses of one read of the chain. */
export const ADDRESSES_PER_READ = 40;
/** Reads of one job that are in flight at once. */
export const READS_AT_ONCE = 4;
/** Pages of `closedAddresses` a run looks through at most while it finds no full batch. */
export const CLOSED_PAGES_PER_RUN = 10;

const ADDRESSES_AT_ONCE = ADDRESSES_PER_READ * READS_AT_ONCE;

type ContractName = keyof typeof CONTRACTS;

/** What is asked of each address, in this order; a second argument is the contract that may take the tokens. */
const READS: readonly (readonly [ContractName, ContractView, ContractName?])[] = [
  ['zchf', VIEWS.allowance, 'fps'],
  ['fps', VIEWS.allowance, 'wfps'],
  ['deuro', VIEWS.allowance, 'savingsV3'],
  ['fps', VIEWS.canRedeem],
  ['fps', VIEWS.holdingDuration],
  ['savingsV2', VIEWS.savings],
  ['savingsV2', VIEWS.accruedInterest],
  ['savingsV3', VIEWS.savings],
  ['savingsV3', VIEWS.accruedInterest],
  ['savingsV3', VIEWS.claimableInterest],
  ['savingsV3', VIEWS.nonCompounding],
];

const WORD_HEX = 64;
const NOBODY: Hex = `0x${'0'.repeat(40)}`;

/**
 * These calls without the address, which is the first argument of each: what comes before its word and what after it.
 * Made once, because the selector of a call is a hash and a read makes 440 calls.
 */
const CALLS = READS.map(([contract, view, spender]) => {
  const data = encodeCall(view, spender ? [NOBODY, CONTRACTS[spender].address] : [NOBODY]);
  const selector = data.slice(0, 10);
  const target = CONTRACTS[contract].address.toLowerCase() as Hex;
  return { target, selector, rest: data.slice(selector.length + WORD_HEX) };
});

const callsOf = (address: Hex) => {
  const word = address.slice(2).padStart(WORD_HEX, '0');
  return CALLS.map(({ target, selector, rest }) => ({ target, data: `${selector}${word}${rest}` as Hex }));
};

/** The state of one address, or null when a call failed or its answer is malformed: nothing of it is stored then. */
function stateOf(address: Hex, answers: readonly MulticallResult[]): AccountState | null {
  if (answers.some(({ success }) => !success)) {
    return null;
  }
  let values: AbiValue[];
  try {
    values = READS.flatMap(([, view], index) => decodeValues(view.outputs, answers[index].data));
  } catch {
    return null;
  }
  const [zchfAllowance, fpsAllowance, deuroAllowance] = values as bigint[];
  const [savedV2, ticksV2, interestV2, savedV3, ticksV3, interestV3, claimableInterest] = values.slice(5) as bigint[];
  return {
    address,
    zchfAllowance,
    fpsAllowance,
    deuroAllowance,
    canRedeem: values[3] as boolean,
    holdingDuration: values[4] as bigint,
    savings: [
      {
        version: 'v2',
        saved: savedV2,
        ticks: ticksV2,
        accruedInterest: interestV2,
        claimableInterest: 0n,
        nonCompounding: false,
      },
      {
        version: 'v3',
        saved: savedV3,
        ticks: ticksV3,
        accruedInterest: interestV3,
        claimableInterest,
        nonCompounding: values[12] as boolean,
      },
    ],
  };
}

/** Reads these addresses at this block, with one call of Multicall3; without those whose state could not be read. */
export async function readAccountStates(
  provider: Pick<EvmProvider, 'read'>,
  block: EvmBlock,
  addresses: readonly Hex[],
): Promise<AccountState[]> {
  const { result } = await provider.read(MULTICALL3, encodeAggregate3(addresses.flatMap(callsOf)), block);
  const answers = decodeAggregate3(result);
  if (answers.length !== addresses.length * READS.length) {
    throw new Error('the state of the addresses is incomplete');
  }
  const states = addresses.map((address, index) =>
    stateOf(address, answers.slice(index * READS.length, (index + 1) * READS.length)),
  );
  return states.filter((state) => state !== null);
}

export type AccountStatesDependencies = EvmAccountDependencies & {
  states: DeuroFrankencoinAccountsStore;
  /** Before each read: takes it from the cap of these reads (`AccountReadsCap`), or throws when that is used up. */
  takeRead(): void;
};

/** What one read did: the addresses it stored, and those whose state could not be read. */
type ReadPart = { stored: readonly Hex[]; unreadable: readonly Hex[] };

/**
 * What the three jobs share that keep what the contracts of the feature `dEUROFrankencoin` hold of each EVM address
 * (docs/sync-service.md, "EVM networks"): the allowances, whether and since when FPS can be redeemed, and the savings.
 * Everything is read at the stored head, by its hash, and stored only while that block is on the chain. Each job has a
 * run of its own, so none waits for the reads of another one.
 */
abstract class AccountStatesJob<T extends AccountStatesDependencies> implements SyncJob {
  readonly name: string;
  readonly intervalMs = ACCOUNTS_INTERVAL_MS;

  constructor(
    protected readonly deps: T,
    suffix: string,
  ) {
    this.name = `evm.${deps.network.id}.deuro-frankencoin-accounts${suffix}`;
  }

  abstract run(): Promise<void>;

  protected head(): Promise<EvmBlock | null> {
    return this.deps.store.head(this.deps.network.id);
  }

  /**
   * Reads and stores at most `ADDRESSES_AT_ONCE` addresses, in parts of one read each and all parts at once, and tells of
   * each part. An address that could not be read keeps what is stored of it. A part that fails ends the run only when the
   * others are over, so what they read is stored.
   */
  protected async read(head: EvmBlock, addresses: readonly Hex[], onPart?: (part: ReadPart) => void): Promise<void> {
    const parts: Promise<void>[] = [];
    for (let at = 0; at < addresses.length; at += ADDRESSES_PER_READ) {
      parts.push(this.readPart(head, addresses.slice(at, at + ADDRESSES_PER_READ)).then(onPart));
    }
    const over = await Promise.allSettled(parts);
    const failed = over.find((part): part is PromiseRejectedResult => part.status === 'rejected');
    if (failed === undefined) {
      return;
    }
    if (failed.reason instanceof EvmBlockUnknown) {
      await requireAnswer(this.deps, head, failed.reason);
    }
    throw failed.reason;
  }

  private async readPart(head: EvmBlock, addresses: readonly Hex[]): Promise<ReadPart> {
    this.deps.takeRead();
    const states = await readAccountStates(this.deps.provider, head, addresses);
    const stored = await this.deps.states.save(head, states);
    if (stored === null) {
      throw new EvmHeadMoved();
    }
    const read = new Set(states.map(({ address }) => address));
    const unreadable = addresses.filter((address) => !read.has(address));
    if (unreadable.length > 0) {
      this.deps.log.warn('evm account state not readable', { job: this.name, addresses: unreadable.length });
    }
    return { stored, unreadable };
  }
}

/**
 * Reads the open wallets with each head. A stored head and an address that is new, opened or asked for start a run
 * (`eventRaised`). Those never read and those whose state is the oldest come first, so a run that ends early leaves the
 * ones that were read last, and no wallet is left out for long. An address that could not be read comes after all others
 * in the next run.
 *
 * The interval is the safety net of these events. When it finds an open wallet to read although no event came since the
 * last complete run, one was lost, and the job says so.
 */
export class DeuroFrankencoinAccountsJob extends AccountStatesJob<AccountStatesDependencies> {
  /** The events so far, and how many of them the last complete run knew at its start; null when the last one was none. */
  private events = 0;
  private eventsRead: number | null = null;
  /** The addresses that could not be read in the last complete run and since. */
  private unreadable = new Set<Hex>();

  constructor(deps: AccountStatesDependencies) {
    super(deps, '');
  }

  /** A head was stored, or wallet-api told of an address. The caller triggers the run. */
  eventRaised(): void {
    this.events += 1;
  }

  run(): Promise<void> {
    const { events, eventsRead } = this;
    this.eventsRead = null;
    return untilStopped(this.deps, async () => {
      const head = await this.head();
      if (head === null) {
        return;
      }
      const { found, failed } = await this.readOpen(head);
      // Compared with the count of now: an event that came while the run was in flight was not lost.
      if (found > 0 && this.events === eventsRead) {
        this.deps.log.warn('evm account state event missed', { job: this.name, addresses: found });
      }
      // An address that failed is found again without an event, so the next run cannot judge.
      this.eventsRead = failed > 0 ? null : events;
    });
  }

  /** How many open wallets were to read, and how many of them could not be. */
  private async readOpen(head: EvmBlock): Promise<{ found: number; failed: number }> {
    let found = 0;
    const failed = new Set<Hex>();
    // First all but those that failed before, then these.
    for (const except of this.unreadable.size > 0 ? [this.unreadable, failed] : [failed]) {
      let addresses: Hex[];
      do {
        addresses = await this.deps.states.openAddresses(head, { except, limit: ADDRESSES_AT_ONCE });
        found += addresses.length;
        await this.read(head, addresses, ({ unreadable }) =>
          unreadable.forEach((address) => {
            failed.add(address);
            this.unreadable.add(address);
          }),
        );
      } while (addresses.length === ADDRESSES_AT_ONCE);
    }
    this.unreadable = failed;
    return { found, failed: failed.size };
  }
}

/**
 * Reads the wallets that are not open: those never read, those whose balances changed since, and those whose state a
 * reorg took back. The same events start it. It goes through the addresses with a cursor, so a run looks at a bounded
 * number of them, and it ends after a full batch, which asks for the next run.
 */
export class DeuroFrankencoinClosedAccountsJob extends AccountStatesJob<
  AccountStatesDependencies & {
    /** More wallets may be left to read. */
    onMore(): void;
  }
> {
  /** The address after which the next page begins. */
  private after = '';

  constructor(deps: AccountStatesDependencies & { onMore(): void }) {
    super(deps, '-closed');
  }

  run(): Promise<void> {
    return untilStopped(this.deps, async () => {
      const head = await this.head();
      for (let page = 0; head !== null && page < CLOSED_PAGES_PER_RUN; page += 1) {
        const { addresses, next } = await this.deps.states.closedAddresses(this.after, ADDRESSES_PER_READ);
        await this.read(head, addresses);
        // Only now: what a run could not finish comes first in the next one.
        this.after = next;
        if (addresses.length === ADDRESSES_PER_READ) {
          this.deps.onMore();
          return;
        }
        if (next === '') {
          return;
        }
      }
    });
  }
}

/**
 * Reads the addresses of the accounts that asked for a reload, whether their wallet is open or not. The job of the
 * contract state hands the reloads over once it compared its own part (`compared`). One ends when the state of its
 * address was stored by this job and is not older than 60 s at that moment; an account without an address waits for
 * nothing. What does not end stays pending in the database, and the next run of the contract state hands it over again.
 */
export class DeuroFrankencoinReloadsJob extends AccountStatesJob<
  AccountStatesDependencies & {
    endReloads(keys: readonly string[]): Promise<void>;
    now?: () => number;
  }
> {
  private readonly waiting = new Set<string>();
  private readonly now: () => number;

  constructor(
    deps: AccountStatesDependencies & { endReloads(keys: readonly string[]): Promise<void>; now?: () => number },
  ) {
    super(deps, '-reload');
    this.now = deps.now ?? Date.now;
  }

  /** The contract state was compared for these reloads. The caller triggers the run. */
  compared(keys: readonly string[]): void {
    keys.forEach((key) => this.waiting.add(key));
  }

  async run(): Promise<void> {
    const keys = [...this.waiting];
    this.waiting.clear();
    if (keys.length === 0) {
      return;
    }
    const asked = await this.deps.states.reloads(keys);
    /** The time of the block at which each address was stored. */
    const storedAt = new Map<Hex, number>();
    const addresses = new Set(asked.flatMap(({ address }) => address ?? []));
    try {
      await untilStopped(this.deps, () => this.readAsked(addresses, storedAt));
    } finally {
      // Also after a failure: what was read before it is done.
      const isOver = (address: Hex | null) =>
        address === null || this.now() - (storedAt.get(address) ?? -Infinity) <= STATE_MAX_AGE_MS;
      const over = asked.filter(({ address }) => isOver(address)).map(({ key }) => key);
      if (over.length > 0) {
        await this.deps.endReloads(over);
      }
    }
  }

  private async readAsked(addresses: ReadonlySet<Hex>, storedAt: Map<Hex, number>): Promise<void> {
    const head = await this.head();
    const left = [...addresses].filter((address) => !storedAt.has(address));
    for (let at = 0; head !== null && at < left.length; at += ADDRESSES_AT_ONCE) {
      await this.read(head, left.slice(at, at + ADDRESSES_AT_ONCE), ({ stored }) =>
        stored.forEach((address) => storedAt.set(address, head.time.getTime())),
      );
    }
  }
}
