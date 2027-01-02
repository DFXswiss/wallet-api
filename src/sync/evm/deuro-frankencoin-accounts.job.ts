import { AbiValue, decodeValues, encodeCall } from '../../deuro-frankencoin/calldata';
import { CONTRACTS, ContractView, VIEWS } from '../../deuro-frankencoin/contracts';
import { MULTICALL3, MulticallResult, decodeAggregate3, encodeAggregate3 } from '../../evm/evm-abi';
import type { Hex } from '../../evm/evm-hex';
import type { SyncJob } from '../job-runner';
import { AccountState, DeuroFrankencoinAccountsStore, EVER } from './deuro-frankencoin-accounts-store';
import { EvmAccountDependencies, EvmHeadMoved, requireAnswer, untilStopped } from './evm-account-run';
import { EvmBlock, EvmBlockUnknown, EvmProvider } from './evm-provider';

/** The safety net alone: events start every run of these jobs. */
export const ACCOUNTS_INTERVAL_MS = 60_000;
/** Addresses of one read of the chain. */
export const ADDRESSES_PER_READ = 40;
/** Reads of one job that are in flight at once. */
export const READS_AT_ONCE = 4;
/**
 * The newest blocks whose events are read for the addresses they name. What an older one changed is left to the round,
 * which reads each open wallet in its turn.
 */
export const CHANGED_BLOCKS = 5;
/**
 * Addresses the job of what a block changed keeps for its next run at most, as many as the open wallets the cap is made
 * for. Beyond it the ones named the longest ago are left to the round, which reads every open wallet in its turn.
 */
export const CHANGED_MAX = 4_000;
/** Pages of `closedAddresses` a run looks through at most while it finds no full batch. */
export const CLOSED_PAGES_PER_RUN = 10;

const ADDRESSES_AT_ONCE = ADDRESSES_PER_READ * READS_AT_ONCE;

type ContractName = keyof typeof CONTRACTS;

/** The balances: a contract that does not answer leaves its own unknown, and nothing else. */
const BALANCE_READS = 2;

/** What is asked of each address, in this order; a second argument is the contract that may take the tokens. */
const READS: readonly (readonly [ContractName, ContractView, ContractName?])[] = [
  ['fps', VIEWS.balanceOf],
  ['wfps', VIEWS.balanceOf],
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
 * Made once, because the selector of a call is a hash and a read makes 520 calls.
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

/** The values of one answer, or null when the call failed or the answer is malformed. */
function valuesOf({ outputs }: ContractView, { success, data }: MulticallResult): AbiValue[] | null {
  if (!success) {
    return null;
  }
  try {
    return decodeValues(outputs, data);
  } catch {
    return null;
  }
}

/** The state of one address, or null when anything but a balance is missing: nothing of it is stored then. */
function stateOf(address: Hex, answers: readonly MulticallResult[]): AccountState | null {
  const all = READS.map(([, view], index) => valuesOf(view, answers[index]));
  const [fps, wfps] = all.slice(0, BALANCE_READS).map((balance) => (balance ? (balance[0] as bigint) : null));
  const others = all.slice(BALANCE_READS);
  if (others.includes(null)) {
    return null;
  }
  const values = others.flat();
  const [zchfAllowance, fpsAllowance, deuroAllowance] = values as bigint[];
  const [savedV2, ticksV2, interestV2, savedV3, ticksV3, interestV3, claimableInterest] = values.slice(5) as bigint[];
  return {
    address,
    fps,
    wfps,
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

/** Both providers count every request against the cap of these jobs (`AccountReadsCap`) at the moment they send it. */
export type AccountStatesDependencies = EvmAccountDependencies & { states: DeuroFrankencoinAccountsStore };

/** What one read did: the addresses it asked for, and those of them it stored. */
type ReadPart = { asked: readonly Hex[]; stored: readonly Hex[] };

/**
 * What the four jobs share that keep what the contracts of the feature `dEUROFrankencoin` hold of each EVM address
 * (docs/sync-service.md, "EVM networks"): FPS and WFPS, the allowances, whether and since when FPS can be redeemed, and
 * the savings.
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
    await this.allOrFailure(head, parts);
  }

  /** Waits for all of these requests at this head, and fails only then when one of them did. */
  protected async allOrFailure(head: EvmBlock, parts: readonly Promise<void>[]): Promise<void> {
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
    const states = await readAccountStates(this.deps.provider, head, addresses);
    const stored = await this.deps.states.save(head, states);
    if (stored === null) {
      throw new EvmHeadMoved();
    }
    const unreadable = addresses.length - states.length;
    if (unreadable > 0) {
      this.deps.log.warn('evm account state not readable', { job: this.name, addresses: unreadable });
    }
    return { asked: addresses, stored };
  }
}

/** The first ones, at most this many, without a look at the others. */
function* first<T>(all: Iterable<T>, count: number): Iterable<T> {
  let left = count;
  for (const one of all) {
    if (left === 0) {
      return;
    }
    left -= 1;
    yield one;
  }
}

/** Whose events name an address when its balances, its holding time or its savings change. */
const CHANGED_BY = (['fps', 'wfps', 'savingsV2', 'savingsV3'] as const).map(
  (name) => CONTRACTS[name].address.toLowerCase() as Hex,
);

/**
 * Reads the open wallets a new block changed something of, with that block: the events of FPS, WFPS and the two savings
 * contracts name them. It has a run and a part of the cap of its own, so none of them waits for its turn in the round of
 * all open wallets (`DeuroFrankencoinAccountsJob`), however many are open. A stored head starts it.
 *
 * Every address an event names is looked up in the database, and only those of open wallets are read. What a run could not
 * read stays in memory, up to `CHANGED_MAX` addresses, and comes first in the next one; a block whose events could not be read is asked for again while it
 * is one of the newest. After a start, a gap or a reorg, the events of the newest `CHANGED_BLOCKS` blocks are read, as far
 * as the parent hashes are known: the head job learns them for every block between two heads (`EvmParents`). The
 * round reads every open wallet as well, so an address that is missed here is behind by its turn and no more.
 */
export class DeuroFrankencoinChangedAccountsJob extends AccountStatesJob<AccountStatesDependencies> {
  /** The blocks whose events were read. */
  private noted = new Set<Hex>();
  /** The addresses they named that were not looked at since, the longest ago first. */
  private readonly waiting = new Set<Hex>();

  constructor(deps: AccountStatesDependencies) {
    super(deps, '-changed');
  }

  run(): Promise<void> {
    return untilStopped(this.deps, async () => {
      const head = await this.head();
      if (head === null) {
        return;
      }
      await this.noteEvents(head);
      const all = [...this.waiting];
      // What is due of each page waits for that of the next one, so every read of the run but its last one is full.
      const due: Hex[] = [];
      for (let at = 0; at < all.length; at += ADDRESSES_AT_ONCE) {
        const page = all.slice(at, at + ADDRESSES_AT_ONCE);
        const found = new Set((await this.deps.states.openDue(head, page)).due);
        page.filter((address) => !found.has(address)).forEach((address) => this.waiting.delete(address));
        due.push(...found);
        if (due.length >= ADDRESSES_AT_ONCE) {
          await this.readChanged(head, due.splice(0, ADDRESSES_AT_ONCE));
        }
      }
      await this.readChanged(head, due);
    });
  }

  private readChanged(head: EvmBlock, addresses: readonly Hex[]): Promise<void> {
    return this.read(head, addresses, ({ asked }) => asked.forEach((address) => this.waiting.delete(address)));
  }

  private async noteEvents(head: EvmBlock): Promise<void> {
    // Only what the other jobs have learned of the chain: a block asked for here would be a request beside the cap.
    const hashes = new Set(this.deps.blocks.knownHashes(head, CHANGED_BLOCKS));
    this.noted = new Set([...this.noted].filter((hash) => hashes.has(hash)));
    const open = [...hashes].filter((hash) => !this.noted.has(hash));
    await this.allOrFailure(
      head,
      open.map(async (hash) => {
        const named = await this.deps.provider.eventAddresses(CHANGED_BY, hash);
        this.keep(named);
        this.noted.add(hash);
      }),
    );
  }

  /** Keeps these addresses for the reads, and leaves what is too much to the round. */
  private keep(named: readonly Hex[]): void {
    for (const address of named) {
      // Named again it moves to the end.
      this.waiting.delete(address);
      this.waiting.add(address);
    }
    const left = [...first(this.waiting, Math.max(0, this.waiting.size - CHANGED_MAX))];
    if (left.length > 0) {
      left.forEach((address) => this.waiting.delete(address));
      this.deps.log.warn('evm changed accounts left to the round', { job: this.name, addresses: left.length });
    }
  }
}

/**
 * Reads the open wallets in a round, as many with each head as the cap allows. A stored head and an address that is new, opened or asked for start a run
 * (`eventRaised`). The job keeps in memory whose turn it is: first the wallets that opened since the last run, then those
 * whose turn was the longest ago. So a run that ends early leaves the ones that had theirs last, and no wallet is left out
 * for long. An address that could not be read had its turn like any other: it holds up none, and comes round again with
 * them, whether the runs end early or not. What is due is asked of the database for the next few alone.
 *
 * The interval is the safety net of these events. When it finds an open wallet to read although no event came since the
 * last complete run, one was lost, and the job says so.
 */
export class DeuroFrankencoinAccountsJob extends AccountStatesJob<AccountStatesDependencies> {
  /** The events so far, and how many of them the last complete run knew at its start; null when the last one was none. */
  private events = 0;
  private eventsRead: number | null = null;
  /** Up to when the requests of wallet-api are known (`requestedSince`). */
  private requestedUntil = EVER;
  /** The open wallets that had no turn yet. */
  private readonly opened = new Set<Hex>();
  /** The others with the hash of the head of their last turn, the longest ago first. */
  private readonly turns = new Map<Hex, Hex>();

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
      const found = await this.readOpen(head);
      // Compared with the count of now: an event that came while the run was in flight was not lost.
      if (found > 0 && this.events === eventsRead) {
        this.deps.log.warn('evm account state event missed', { job: this.name, addresses: found });
      }
      this.eventsRead = events;
    });
  }

  /** Gives every open wallet its turn at this head, and answers how many were to read. */
  private async readOpen(head: EvmBlock): Promise<number> {
    const { states } = this.deps;
    const { addresses, until } = await states.requestedSince(this.requestedUntil);
    addresses.filter((address) => !this.turns.has(address)).forEach((address) => this.opened.add(address));
    this.requestedUntil = until;
    let found = 0;
    for (let next = this.next(head); next.length > 0; next = this.next(head)) {
      const { closed, due } = await states.openDue(head, next);
      closed.forEach((address) => this.forget(address));
      const isLeft = new Set([...closed, ...due]);
      this.hadTurn(
        head,
        next.filter((address) => !isLeft.has(address)),
      );
      found += due.length;
      // A read that fails or has no budget gave its addresses no turn: they come first in the next run.
      await this.read(head, due, ({ asked }) => this.hadTurn(head, asked));
    }
    return found;
  }

  /** The next ones without a turn at this head. Those with one are the last of `turns`. */
  private next(head: EvmBlock): Hex[] {
    const next = [...first(this.opened, ADDRESSES_AT_ONCE)];
    for (const [address, hash] of first(this.turns, ADDRESSES_AT_ONCE - next.length)) {
      if (hash === head.hash) {
        break;
      }
      next.push(address);
    }
    return next;
  }

  private hadTurn(head: EvmBlock, addresses: readonly Hex[]): void {
    for (const address of addresses) {
      this.forget(address);
      this.turns.set(address, head.hash);
    }
  }

  private forget(address: Hex): void {
    this.opened.delete(address);
    this.turns.delete(address);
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

export type ReloadsDependencies = AccountStatesDependencies & {
  /** Ends these reloads, whose contract state was compared at this block, as far as everything read for them holds. */
  endReloads(keys: readonly string[], block: EvmBlock): Promise<void>;
};

/**
 * Reads the addresses of the accounts that asked for a reload, whether their wallet is open or not. The job of the
 * contract state hands the reloads over once it compared its own part (`compared`), with the block it did that at. One can
 * end when the state of its address was stored by this job; an account without an address waits for no read. `endReloads`
 * has the last word: it ends none while the state of the contracts or that of the address is too old or was taken back by
 * a reorg at the moment it writes (`completeReloads`). What does not end stays pending in the database, and the next run
 * of the contract state hands it over again.
 */
export class DeuroFrankencoinReloadsJob extends AccountStatesJob<ReloadsDependencies> {
  private handedOver: { keys: readonly string[]; block: EvmBlock } | null = null;

  constructor(deps: ReloadsDependencies) {
    super(deps, '-reload');
  }

  /**
   * The contract state was compared for these reloads at this block. Each comparison hands over all that are pending, so
   * it takes the place of one no run has taken yet. The caller triggers the run.
   */
  compared(keys: readonly string[], block: EvmBlock): void {
    this.handedOver = { keys, block };
  }

  async run(): Promise<void> {
    if (this.handedOver === null) {
      return;
    }
    const { keys, block } = this.handedOver;
    this.handedOver = null;
    const asked = await this.deps.states.reloads(keys);
    const read = new Set<Hex>();
    const addresses = new Set(asked.flatMap(({ address }) => address ?? []));
    try {
      await untilStopped(this.deps, () => this.readAsked(addresses, read));
    } finally {
      // Also after a failure: what was read before it is done.
      const over = asked.filter(({ address }) => address === null || read.has(address)).map(({ key }) => key);
      if (over.length > 0) {
        await this.deps.endReloads(over, block);
      }
    }
  }

  /** Adds each address to `read` once its state is stored. */
  private async readAsked(addresses: ReadonlySet<Hex>, read: Set<Hex>): Promise<void> {
    const head = await this.head();
    const left = [...addresses].filter((address) => !read.has(address));
    for (let at = 0; head !== null && at < left.length; at += ADDRESSES_AT_ONCE) {
      await this.read(head, left.slice(at, at + ADDRESSES_AT_ONCE), ({ stored }) =>
        stored.forEach((address) => read.add(address)),
      );
    }
  }
}
