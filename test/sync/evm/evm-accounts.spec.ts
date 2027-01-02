import type { SimulatedChain } from '../../../simulators/evm/chain';
import { UNKNOWN_TOKEN } from '../../../simulators/evm/profiles';
import { decodeTransaction } from '../../../simulators/evm/transaction';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../../src/evm/evm-networks';
import { ComputeBudget, UNITS_PER_MINUTE } from '../../../src/sync/evm/compute-budget';
import {
  EvmAccountStore,
  EvmCandidate,
  EvmDueAddress,
  EvmHistoryKind,
  EvmHistoryScan,
  EvmSnapshot,
  NEW_ADDRESSES,
  OVERLAP_BLOCKS,
} from '../../../src/sync/evm/evm-account-store';
import { MAX_EVENT_BLOCKS } from '../../../src/sync/evm/evm-account-reader';
import { EvmAccountDependencies, EvmHeadMissing, untilStopped } from '../../../src/sync/evm/evm-account-run';
import { MAX_RECEIPTS, wakeIn } from '../../../src/sync/evm/evm-addresses.job';
import { MAX_READ_BLOCKS } from '../../../src/sync/evm/evm-blocks';
import { ALL_ADDRESSES_MS, MAX_NONCES, NONCE_MS } from '../../../src/sync/evm/evm-changes.job';
import { RECEIPTS_PER_TURN, REQUESTS_PER_TURN } from '../../../src/sync/evm/evm-history.job';
import { MAX_INDEX_REQUESTS, MAX_SEARCHES } from '../../../src/sync/evm/evm-index.job';
import { ADJUST_AFTER_MS, EvmMovement, EvmStoredTransaction } from '../../../src/sync/evm/evm-ledger';
import { createEvmProvider } from '../../../src/sync/evm/evm-module';
import {
  EvmBlock,
  EvmBlockTransactions,
  EvmBlockUnknown,
  EvmBudgetUsedUp,
  EvmIndexedTransfer,
  EvmProvider,
  EvmProviderUnavailable,
  EvmReceipt,
  EvmTransactionState,
  IndexedTransferQuery,
} from '../../../src/sync/evm/evm-provider';
import { EVM_METHOD_COSTS, EvmMethod } from '../../../src/sync/evm/evm-rpc-client';
import { TestKey, recipientOf, startSimulator, tokenTransfer, tokenTransferFrom } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { accountJobs, simulatedRegistry } from './support/accounts.fixtures';

const REGISTRY = simulatedRegistry('Ethereum');
const [FIRST, SECOND] = [...REGISTRY.tokens.keys()];
const NATIVE = REGISTRY.native;
const MARK = 'asked|read';

/** `EvmAccountStore` with the rows a test gives it, recording what is stored: its SQL has evm-accounts.db-spec.ts. */
class StubStore implements Pick<EvmAccountStore, keyof EvmAccountStore> {
  headBlock: EvmBlock | null = null;
  assets = REGISTRY;
  /** Whether the block a run read at is still stored. */
  holds = true;
  registered = 0;
  /** New addresses that wait for `register`. */
  newAddresses: Hex[] = [];
  /** What the address sent, as far as the history job stored it. */
  storedSent: { hash: Hex; height: number }[] = [];
  /** `addresses` began the history anew while a turn reads it. */
  isRestarted = false;
  rows: EvmDueAddress[] = [];
  /** The addresses each look for due ones left out. */
  readonly excepted: Hex[][] = [];
  native = 0n;
  /** What the ledger says of the tokens, by registry id. */
  tokens = new Map<string, bigint>();
  /** What the last sync left open of the native coin, and since when. */
  open = 0n;
  openSince = new Date(0);
  /** Addresses their users asked for since the last run. */
  requests: Hex[] = [];
  lost: Hex[] = [];
  recent: EvmCandidate[] = [];
  others: EvmCandidate[] = [];
  /** The addresses the network keeps, as far as a test wants their transactions noticed. */
  watching: Hex[] = [];
  /** What each run said of the blocks they sent something in. */
  readonly sent: [Hex, number][][] = [];
  /** The addresses each check knew every transaction of. */
  readonly known: (readonly Hex[])[] = [];
  readonly asked: boolean[] = [];
  readonly checked: { changed: readonly Hex[]; unchanged: readonly Hex[] }[] = [];
  readonly snapshots: EvmSnapshot[] = [];
  /** What the looks at the index stored after them. */
  readonly looks: { address: Hex; height: number; hasNewer: boolean; snapshot: EvmSnapshot }[] = [];
  readonly failures: { address: Hex; message: string }[] = [];
  readonly scans = new Map<Hex, EvmHistoryScan>();
  readonly turns: Hex[] = [];
  readonly reached: number[] = [];
  readonly movements: EvmMovement[] = [];
  readonly stored = new Map<Hex, EvmStoredTransaction>();
  reopened = 0;

  async head() {
    return this.headBlock;
  }

  async registry() {
    return this.assets;
  }

  async register() {
    this.registered += 1;
    return this.newAddresses.splice(0, NEW_ADDRESSES);
  }

  async sentAbove() {
    return this.storedSent;
  }

  async due(_network: string, _height: number, limit: number, except: readonly Hex[]) {
    this.excepted.push([...except]);
    const due = this.rows.filter(({ address }) => !except.includes(address)).slice(0, limit);
    this.rows = this.rows.filter((row) => !due.includes(row));
    return due;
  }

  async watched(_network: string, addresses: readonly Hex[]) {
    return this.watching.filter((address) => addresses.includes(address));
  }

  async markSent(_network: string, sent: ReadonlyMap<Hex, number>) {
    const isNew = JSON.stringify([...sent]) !== JSON.stringify(this.sent.at(-1));
    this.sent.push([...sent]);
    return isNew;
  }

  async addressesOf() {
    return new Map<string, Hex>();
  }

  async makeDue() {}

  async takeRequests() {
    return this.requests.splice(0);
  }

  async ledger() {
    return new Map([[this.assets.native, this.native], ...this.tokens]);
  }

  async unexplained() {
    return this.open === 0n ? null : { amount: this.open, since: this.openSince };
  }

  async transactions(_network: string, hashes: readonly Hex[]) {
    return hashes.filter((hash) => this.stored.has(hash)).map((hash) => this.stored.get(hash));
  }

  async withoutBlock(_network: string, _address: Hex, limit: number) {
    return { hashes: this.lost.slice(0, limit), more: this.lost.length > limit };
  }

  async saveSnapshots(_network: string, _head: EvmBlock, _registry: unknown, snapshots: readonly EvmSnapshot[]) {
    this.snapshots.push(...(this.holds ? snapshots : []));
    return this.holds;
  }

  async saveLook(
    _network: string,
    { height }: EvmBlock,
    _registry: unknown,
    { address, mark }: Pick<EvmDueAddress, 'address' | 'mark'>,
    snapshot: EvmSnapshot,
    hasNewer: boolean,
  ) {
    expect(mark).toBe(MARK);
    this.looks.push(...(this.holds ? [{ address, height, hasNewer, snapshot }] : []));
    return this.holds;
  }

  async fail(_network: string, address: Hex, message: string) {
    this.failures.push({ address, message });
  }

  async candidates(_network: string, _height: number, _native: string, options: { all: boolean; limit: number }) {
    this.asked.push(options.all);
    return (options.all ? this.others : this.recent).splice(0, options.limit);
  }

  async saveChecked(
    _network: string,
    _head: EvmBlock,
    { changed, unchanged, sent }: { changed: readonly Hex[]; unchanged: readonly Hex[]; sent: readonly Hex[] },
  ) {
    this.checked.push({ changed, unchanged });
    this.known.push(sent);
    return this.holds;
  }

  async reopenHistories() {
    this.reopened += 1;
  }

  async nextHistory(_network: string, after: string, kind: EvmHistoryKind) {
    const ofKind = [...this.scans].filter(([, { from }]) => from > 0 === (kind === 'gap')).map(([address]) => address);
    return ofKind.sort().find((address) => address > after) ?? null;
  }

  async openHistory(_network: string, address: Hex) {
    this.turns.push(address);
    return this.scans.get(address);
  }

  async saveHistory(
    _network: string,
    _address: Hex,
    _head: EvmBlock,
    part: { transactions: readonly EvmStoredTransaction[]; movements: readonly EvmMovement[] },
  ) {
    if (this.holds) {
      part.transactions.forEach((transaction) => this.stored.set(transaction.hash, transaction));
      this.movements.push(...part.movements);
    }
    return this.holds;
  }

  async historyReached(_network: string, address: Hex, scan: EvmHistoryScan, height: number) {
    if (this.isRestarted) {
      return false;
    }
    expect(scan).toEqual(this.scans.get(address));
    this.reached.push(height);
    this.scans.set(address, { ...scan, to: height });
    return true;
  }

  async finishHistory(_network: string, address: Hex, scan: EvmHistoryScan) {
    if (this.isRestarted) {
      return false;
    }
    expect(scan).toEqual(this.scans.get(address));
    return this.scans.delete(address);
  }
}

describe('the wake-up of the address job for a look at the index that had to wait', () => {
  afterEach(() => jest.useRealTimers());

  it('comes once, at the moment the look is due, and not again', () => {
    jest.useFakeTimers();
    const wake = jest.fn();
    wakeIn(wake)(4_001);
    jest.advanceTimersByTime(4_000);
    expect(wake).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(wake).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(600_000);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('the account jobs of an EVM network', () => {
  let started: Awaited<ReturnType<typeof startSimulator>>;
  let chain: SimulatedChain;
  let store: StubStore;
  let now: number;

  beforeEach(async () => {
    started = await startSimulator();
    chain = started.simulator.chain('Ethereum');
    store = new StubStore();
    now = 0;
    takeHead();
  });

  afterEach(() => started.simulator.close());

  /** The newest block of the simulator is the stored head. */
  function takeHead(): number {
    const height = chain.height();
    const { hash, time } = chain.block(height);
    store.headBlock = { height, hash, time: new Date(time * 1000) };
    return height;
  }

  /** The jobs; `answers` replaces methods of the provider. */
  const jobsWith = (
    answers: (provider: EvmProvider) => Partial<EvmProvider> = () => ({}),
    budget?: ComputeBudget,
    network: EvmNetworkId = 'Ethereum',
  ) =>
    accountJobs(
      network,
      started,
      { store: store as unknown as EvmAccountStore },
      {
        budget,
        now: () => now,
        wrap: (provider) => Object.assign(Object.create(provider), answers(provider)),
      },
    );

  const down = async (): Promise<never> => {
    throw new EvmProviderUnavailable('Ethereum: no answer');
  };
  const usedUp = async (): Promise<never> => {
    throw new EvmBudgetUsedUp('Ethereum: used up');
  };
  const outage = () => ({ balances: down, block: down, nonce: down, indexedTransfers: down });
  const stops = (jobs: ReturnType<typeof jobsWith>) =>
    jobs.metrics.get('wallet_sync_evm_budget_stops_total', { network: 'Ethereum' }) ?? 0;
  const methods = () => started.simulator.requests.map(({ method }) => method);
  /** The block of this height holds more authorizations than are read: it names nobody who signed one. */
  const cutAt =
    (height: number) =>
    (provider: EvmProvider): Partial<EvmProvider> => ({
      blockTransactions: async (at) => {
        const block = await provider.blockTransactions(at);
        const transactions = block.transactions.map((transaction) => ({ ...transaction, authorities: undefined }));
        return at === height ? { ...block, transactions, hasMoreAuthorities: true } : block;
      },
    });

  it('ask nothing before the chain id is confirmed and before there is a head', async () => {
    const jobs = jobsWith();
    const runAll = () => Promise.all([jobs.changes.run(), jobs.addresses.run(), jobs.history.run()]);
    jobs.state.confirmed = false;
    await runAll();
    expect(store).toMatchObject({ registered: 0, reopened: 0, asked: [] });
    jobs.state.confirmed = true;
    store.headBlock = null;
    await runAll();
    expect(store).toMatchObject({ registered: 1, reopened: 0, asked: [] });
    expect(methods()).toEqual([]);
  });

  it('are named after their network', () => {
    const { changes, addresses, index, history } = jobsWith();
    expect([changes, addresses, index, history].map(({ name, intervalMs }) => [name, intervalMs])).toEqual([
      ['evm.Ethereum.changes', 60_000],
      ['evm.Ethereum.addresses', 60_000],
      ['evm.Ethereum.index', 60_000],
      ['evm.Ethereum.history', 30_000],
    ]);
  });

  describe('changes', () => {
    const [A, B, C, D] = [1, 2, 3, 4].map((seed) => new TestKey(seed).address);
    const row = (address: Hex, fields: Partial<EvmCandidate> = {}): EvmCandidate => ({
      address,
      syncedHeight: chain.height(),
      native: chain.balance(address, null),
      nonce: 0,
      nonceHeight: chain.height(),
      asked: false,
      isOpen: false,
      ...fields,
    });

    it('finds a changed native balance, a new Transfer event and a gap, and moves the others on', async () => {
      // The simulator gives a new address its last start payment in the next block.
      [A, B, C, D].forEach((address) => chain.seed(address));
      chain.mine(1);
      store.recent = [row(A), row(B), row(C), row(D, { syncedHeight: chain.height() - MAX_EVENT_BLOCKS - 4 })];
      chain.deposit(B, null, 1n);
      chain.deposit(C, FIRST, 1n);
      chain.deposit(A, UNKNOWN_TOKEN, 1n);
      chain.mine(3);
      takeHead();
      const jobs = jobsWith();
      await jobs.changes.run();
      expect(store.checked).toEqual([
        { changed: [D], unchanged: [] },
        { changed: [B, C], unchanged: [A] },
      ]);
      expect(jobs.state.changed).toBe(2);
    });

    it('looks at those requested lately in every run, and at all every five minutes', async () => {
      const jobs = jobsWith();
      await jobs.changes.run();
      expect(store.asked).toEqual([false, true]);
      now += ALL_ADDRESSES_MS - 1;
      await jobs.changes.run();
      expect(store.asked).toEqual([false, true, false]);
      now += 1;
      await jobs.changes.run();
      expect(store.asked).toEqual([false, true, false, false, true]);
    });

    /** Address A paid, and exactly what that cost came in two blocks later; its row is the one before. */
    const payAndRefill = () => {
      const before = row(A);
      chain.submit(new TestKey(1).sign('Ethereum', { to: B, value: 5n, nonce: chain.nonce(A) }));
      chain.mine(1);
      const height = chain.height();
      chain.deposit(A, null, before.native - chain.balance(A, null));
      chain.mine(1);
      takeHead();
      expect(chain.balance(A, null)).toBe(before.native);
      return { before, height };
    };
    /** Jobs that note the heights of the blocks they ask for. */
    const readingJobs = (answer: (height: number) => boolean = () => true) => {
      const read: number[] = [];
      const jobs = jobsWith((provider) => ({
        blockTransactions: async (height) => {
          read.push(height);
          return answer(height) ? provider.blockTransactions(height) : null;
        },
      }));
      return { read, jobs };
    };
    const nonces = () => methods().filter((method) => method === 'eth_getTransactionCount').length;

    it('reads the senders of each new block once, also of those no event told, and makes them due at once', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      const first = takeHead();
      store.watching = [A];
      const { read, jobs } = readingJobs();
      await jobs.changes.run();
      expect(read).toHaveLength(Math.min(MAX_READ_BLOCKS, first + 1));
      expect(jobs.state.changed).toBe(0);
      read.length = 0;
      // Two blocks came with one head, and the wallet of the address is closed.
      const { height } = payAndRefill();
      await jobs.changes.run();
      expect(read).toEqual([height + 1, height]);
      expect(store.sent).toEqual([[[A, height]]]);
      expect(jobs.state.changed).toBe(1);
      expect(nonces()).toBe(0);
      // The same head again reads nothing, but says it again for an address that was just being read.
      await jobs.changes.run();
      expect(read).toHaveLength(2);
      expect(store.sent).toEqual([[[A, height]], [[A, height]]]);
      expect(jobs.state.changed).toBe(1);
      expect(jobs.log.entries).toEqual([]);
      // Long after it nothing is said anymore.
      chain.mine(MAX_READ_BLOCKS);
      takeHead();
      await jobs.changes.run();
      expect(store.sent).toHaveLength(2);
    });

    it('does not pass an address whose transaction a block named, whatever its balance says', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      store.watching = [A];
      const { before } = payAndRefill();
      const jobs = jobsWith();
      store.recent = [before, row(B)];
      await jobs.changes.run();
      expect(store.checked).toEqual([{ changed: [A], unchanged: [B] }]);
      expect(store.known).toEqual([expect.arrayContaining([A, B])]);
      expect(jobs.log.entries).toEqual([]);
      // Read since then: it goes on with the others.
      store.recent = [{ ...before, nonce: 1, nonceHeight: chain.height() }];
      await jobs.changes.run();
      expect(store.checked.at(-1)).toEqual({ changed: [], unchanged: [A] });
    });

    it('reads the senders again after a reorg, and compares the nonce where the blocks do not reach', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(MAX_READ_BLOCKS + 5);
      store.watching = [A];
      const { read, jobs } = readingJobs();
      const { height } = payAndRefill();
      await jobs.changes.run();
      expect(store.sent.at(-1)).toEqual([[A, height]]);
      chain.reorg(2);
      chain.mine(3);
      takeHead();
      read.length = 0;
      await jobs.changes.run();
      // The two replaced blocks and the three new ones, each once; those below are kept.
      expect(read.sort()).toEqual([0, 1, 2, 3, 4].map((above) => height + above));
      expect(store.sent.at(-1)[0][1]).toBeGreaterThanOrEqual(height);

      // A stop longer than the blocks that are read: every nonce is compared at once, and no event was lost.
      const passed = payAndRefill().before;
      chain.mine(MAX_READ_BLOCKS);
      takeHead();
      for (const isKnown of [false, true]) {
        store.recent = [{ ...passed, nonce: isKnown ? chain.nonce(A) : passed.nonce }];
        await jobs.changes.run();
        expect(store.checked.at(-1)).toEqual(
          isKnown ? { changed: [], unchanged: [A] } : { changed: [A], unchanged: [] },
        );
      }
      expect(nonces()).toBe(2);
      expect(store.known.at(-1)).toEqual([A]);
      expect(jobs.log.entries).toEqual([]);
      // Nobody looks at it: it moves on, but its transactions are not called known.
      store.others = [{ ...passed, nonce: chain.nonce(A) }];
      now += ALL_ADDRESSES_MS;
      await jobs.changes.run();
      expect(store.checked.at(-1)).toEqual({ changed: [], unchanged: [A] });
      expect(store.known.at(-1)).toEqual([]);
    });

    it('says when a block could not be read, and leaves those below it to the nonces', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      const { before, height } = payAndRefill();
      store.watching = [A];
      const { jobs } = readingJobs((asked) => asked !== height);
      store.recent = [before];
      await jobs.changes.run();
      expect(store.sent).toEqual([]);
      expect(store.checked).toEqual([{ changed: [A], unchanged: [] }]);
      expect(jobs.log.entries).toEqual([
        { level: 'warn', message: 'evm block senders not read', fields: { network: 'Ethereum', below: height + 1 } },
      ]);
    });

    it('asks again with the next head for a block that could not be read, and says it once', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      const { height } = payAndRefill();
      store.watching = [A];
      let isMissing = true;
      const { read, jobs } = readingJobs((asked) => asked !== height || !isMissing);
      await jobs.changes.run();
      chain.mine(1);
      takeHead();
      await jobs.changes.run();
      expect(store.sent).toEqual([]);
      isMissing = false;
      chain.mine(1);
      takeHead();
      read.length = 0;
      await jobs.changes.run();
      expect(store.sent).toEqual([[[A, height]]]);
      expect(jobs.log.messages('warn')).toEqual(['evm block senders not read']);
      // Every block is there now: the next head costs the new one alone.
      expect(read).toContain(height);
      chain.mine(1);
      const next = takeHead();
      read.length = 0;
      await jobs.changes.run();
      expect(read).toEqual([next]);
    });

    it('makes the signer of an authorization due that somebody else sent', async () => {
      chain.seed(A);
      chain.mine(1);
      const before = row(A);
      store.watching = [A];
      chain.authorize(A, new TestKey(1).authorize('Ethereum', 0));
      chain.mine(1);
      const height = takeHead();
      store.recent = [before];
      const jobs = jobsWith();
      await jobs.changes.run();
      expect(chain.nonce(A)).toBe(1);
      expect(store.sent).toEqual([[[A, height]]]);
      expect(store.checked).toEqual([{ changed: [A], unchanged: [] }]);
      expect(nonces()).toBe(0);
      expect(jobs.log.entries).toEqual([]);
    });

    it('compares the nonces after a block that holds more authorizations than are read, and loses no event', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      const [a, b] = [row(A), row(B)];
      store.watching = [A, B];
      chain.authorize(A, new TestKey(1).authorize('Ethereum', 0));
      chain.mine(1);
      const height = takeHead();
      const jobs = jobsWith(cutAt(height));
      store.recent = [a, b];
      // Nobody looks at this one: it moves on, but its nonce is not called known.
      store.others = [b];
      await jobs.changes.run();
      expect(store.checked).toEqual([
        { changed: [A], unchanged: [B] },
        { changed: [], unchanged: [B] },
      ]);
      expect(store.known).toEqual([[B], []]);
      expect(nonces()).toBe(2);
      // The next heads keep it in mind, for whoever is not known up to that block.
      chain.mine(1);
      takeHead();
      store.recent = [b];
      await jobs.changes.run();
      expect(nonces()).toBe(3);
      store.recent = [{ ...b, nonceHeight: height }];
      await jobs.changes.run();
      expect(nonces()).toBe(3);
      expect(store.known.at(-1)).toEqual([B]);
      expect(jobs.log.entries).toEqual([]);
    });

    it('compares a nonce again when another one of the same comparison was not answered', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      const { before } = payAndRefill();
      const rows = () => [before, row(B)];
      let refusals = 1;
      const jobs = jobsWith((provider) => ({
        nonce: (address, blockHash) => {
          if (address === A || refusals === 0) {
            return provider.nonce(address, blockHash);
          }
          refusals -= 1;
          store.recent = rows();
          return Promise.reject(new EvmBlockUnknown('Ethereum: error -32000'));
        },
      }));
      store.recent = rows();
      await jobs.changes.run();
      expect(jobs.state.waited).toEqual([100]);
      expect(store.checked).toEqual([{ changed: [A], unchanged: [B] }]);
      expect(jobs.metrics.get('wallet_sync_evm_sender_event_gaps_total', { network: 'Ethereum' })).toBe(1);
    });

    it('finds by the nonce what no block named, at a request and in a distance, and logs it as a lost event', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      const { before } = payAndRefill();
      const jobs = jobsWith();
      const run = async (fields: Partial<EvmCandidate>) => {
        store.recent = [{ ...before, ...fields }];
        await jobs.changes.run();
        return store.checked.at(-1);
      };
      const gaps = () => jobs.metrics.get('wallet_sync_evm_sender_event_gaps_total', { network: 'Ethereum' }) ?? 0;
      // The wallet has just been opened.
      expect(await run({})).toEqual({ changed: [A], unchanged: [] });
      expect(gaps()).toBe(1);
      expect(jobs.log.entries).toEqual([
        { level: 'warn', message: 'evm sender event gap', fields: { network: 'Ethereum' } },
      ]);
      expect(await run({ nonce: 1 })).toEqual({ changed: [], unchanged: [A] });
      expect(nonces()).toBe(1);
      // A reload compares at once.
      expect(await run({ asked: true })).toEqual({ changed: [A], unchanged: [] });
      expect(nonces()).toBe(2);
      now += NONCE_MS - 1;
      expect(await run({})).toEqual({ changed: [], unchanged: [A] });
      now += 1;
      expect(await run({})).toEqual({ changed: [A], unchanged: [] });
      // For the five minutes over all addresses it is not asked: nobody looks at them.
      store.others = [row(B)];
      now += ALL_ADDRESSES_MS;
      await jobs.changes.run();
      expect(store.checked.at(-1)).toEqual({ changed: [], unchanged: [B] });
      expect([nonces(), gaps()]).toEqual([3, 3]);
    });

    it('leaves the nonce of an open history to the address job, but not a new transaction', async () => {
      [A, B].forEach((address) => chain.seed(address));
      chain.mine(1);
      store.watching = [A];
      const { before, height } = payAndRefill();
      const jobs = jobsWith();
      const run = async (syncedHeight: number) => {
        store.recent = [{ ...before, isOpen: true, asked: true, syncedHeight }];
        await jobs.changes.run();
        return store.checked.at(-1);
      };
      // Its block was passed: the address job knows, and has its own pause.
      expect(await run(height)).toEqual({ changed: [], unchanged: [A] });
      // Nothing is said of what it sent, so the count goes on from the old nonce.
      expect(store.known.at(-1)).toEqual([]);
      expect(nonces()).toBe(0);
      expect(jobs.log.entries).toEqual([]);
      expect(await run(height - 1)).toEqual({ changed: [A], unchanged: [] });
    });

    it('compares a bounded number of nonces with a head, and the others with the next ones', async () => {
      const addresses = Array.from({ length: MAX_NONCES + 5 }, (_value, at) => recipientOf(`${100_000 + at}`));
      addresses.forEach((address) => chain.seed(address));
      chain.mine(1);
      takeHead();
      const asked = new Set<Hex>();
      const perRun: number[] = [];
      const jobs = jobsWith((provider) => ({
        nonce: (address, blockHash) => {
          asked.add(address);
          perRun[perRun.length - 1] += 1;
          return provider.nonce(address, blockHash);
        },
      }));
      for (const isAsked of [true, false, false]) {
        perRun.push(0);
        store.recent = addresses.map((address) => row(address, { asked: isAsked }));
        await jobs.changes.run();
      }
      expect(perRun).toEqual([MAX_NONCES, 5, 0]);
      expect(asked.size).toBe(addresses.length);
    });

    it('looks at all again in the next run when the budget ended this one', async () => {
      let balances = usedUp as EvmProvider['balances'];
      const jobs = jobsWith(() => ({ balances: (...args) => balances(...args) }));
      store.others = [row(A)];
      await jobs.changes.run();
      expect(stops(jobs)).toBe(1);
      expect(store.checked).toEqual([]);
      const provider = started.provider('Ethereum');
      balances = (...args) => provider.balances(...args);
      store.others = [row(A)];
      await jobs.changes.run();
      expect(store.checked).toHaveLength(1);
    });

    it('hands an address that cannot be compared to the address job, and compares the others', async () => {
      [A, B, C].forEach((address) => chain.seed(address));
      chain.mine(1);
      store.recent = [row(A), row(B), row(C)];
      takeHead();
      const jobs = jobsWith((provider) => ({
        balances: (addresses, ...rest) => (addresses.includes(B) ? down() : provider.balances(addresses, ...rest)),
      }));
      await jobs.changes.run();
      expect(store.checked.flatMap(({ changed }) => changed)).toEqual([B]);
      expect(store.checked.flatMap(({ unchanged }) => unchanged)).toEqual([A, C]);
    });

    it('fails in an outage and splits nothing', async () => {
      store.recent = [row(A), row(B)];
      await expect(jobsWith(outage).changes.run()).rejects.toThrow('no answer');
      expect(store.checked).toEqual([]);
    });

    it.each(['balances', 'recentTokenTransfers', 'nonce'] as const)(
      'says nothing of an address when a reorg comes right before it asks for the %s, and compares it with the next head',
      async (read) => {
        chain.seed(A);
        chain.mine(1);
        const before = row(A);
        chain.deposit(A, FIRST, 1n);
        chain.mine(1);
        takeHead();
        let isMoved = false;
        const moving = <T>(method: typeof read, answer: () => Promise<T>) => {
          if (method === read && !isMoved) {
            isMoved = true;
            chain.reorg(1);
          }
          return answer();
        };
        const jobs = jobsWith((provider) => ({
          balances: (...args) => moving('balances', () => provider.balances(...args)),
          nonce: (...args) => moving('nonce', () => provider.nonce(...args)),
          // The event of this block would make the address due without its nonce.
          recentTokenTransfers: (query) =>
            moving('recentTokenTransfers', () =>
              read === 'nonce' ? Promise.resolve([]) : provider.recentTokenTransfers(query),
            ),
        }));
        store.recent = [before];
        await jobs.changes.run();
        expect(isMoved).toBe(true);
        expect(store.checked).toEqual([]);
        expect(jobs.state.changed).toBe(0);
        expect(jobs.log.entries).toEqual([]);
        takeHead();
        store.recent = [before];
        await jobs.changes.run();
        expect(store.checked).toHaveLength(1);
      },
    );

    it.each(['balances', 'nonce'] as const)(
      'begins again when one node does not have the block for the %s and another still has, and splits nothing',
      async (read) => {
        [A, B].forEach((address) => chain.seed(address));
        chain.mine(1);
        takeHead();
        const rows = () => [row(A), row(B)];
        let refusals = 2;
        const answer = <T>(method: typeof read, asked: () => Promise<T>): Promise<T> => {
          if (method !== read || refusals === 0) {
            return asked();
          }
          refusals -= 1;
          store.recent = rows();
          return Promise.reject(new EvmBlockUnknown('Ethereum: error -32000'));
        };
        const jobs = jobsWith((provider) => ({
          balances: (...args) => answer('balances', () => provider.balances(...args)),
          // Asked for both addresses at once: only the first one is refused.
          nonce: (...args) =>
            args[0] === A ? answer('nonce', () => provider.nonce(...args)) : provider.nonce(...args),
        }));
        store.recent = rows();
        await jobs.changes.run();
        expect(jobs.state.waited).toEqual([100, 250]);
        expect(store.checked).toEqual([{ changed: [], unchanged: [A, B] }]);
        expect(jobs.state.changed).toBe(0);
      },
    );

    it('ends quietly when a reorg removed its block', async () => {
      store.holds = false;
      store.recent = [row(A)];
      const jobs = jobsWith();
      await jobs.changes.run();
      expect(jobs.state.changed).toBe(0);
      expect(store.asked).toEqual([false]);
    });
  });

  describe('addresses', () => {
    const key = new TestKey(1);
    const others = [2, 3].map((seed) => new TestKey(seed).address);
    const newRow = (address: Hex, fields: Partial<EvmDueAddress> = {}): EvmDueAddress => ({
      address,
      syncedHeight: null,
      explainedHeight: null,
      nonce: null,
      nonceHeight: null,
      historyDone: false,
      historyAt: null,
      indexDue: false,
      failed: false,
      mark: MARK,
      ...fields,
    });
    /** An address that is read up to the newest block and has its whole history. */
    const knownRow = (address: Hex, fields: Partial<EvmDueAddress> = {}): EvmDueAddress => {
      chain.seed(address);
      store.native = chain.balance(address, null);
      store.tokens = new Map([...store.assets.tokens].map(([contract, id]) => [id, chain.balance(address, contract)]));
      return newRow(address, {
        syncedHeight: chain.height(),
        explainedHeight: chain.height(),
        nonce: chain.nonce(address),
        nonceHeight: chain.height(),
        historyDone: true,
        ...fields,
      });
    };

    const newAddress = (count: number): Hex => `0x${count.toString(16).padStart(40, '0')}`;

    it('looks for new addresses at the start, once a minute, and when one was added', async () => {
      const { addresses } = jobsWith();
      const runs = async () => {
        await addresses.run();
        await addresses.run();
        return store.registered;
      };
      expect(await runs()).toBe(1);
      now += 59_999;
      expect(await runs()).toBe(1);
      now += 1;
      expect(await runs()).toBe(2);
      addresses.addressAdded(newAddress(1));
      expect(await runs()).toBe(3);
      addresses.addressAdded(null);
      expect(await runs()).toBe(4);
    });

    it.each([
      [0, 1],
      [NEW_ADDRESSES - 1, 1],
      [2 * NEW_ADDRESSES + 1, 3],
    ])('takes up all of %i new addresses in the run of the start, and of a notification', async (count, statements) => {
      const { addresses } = jobsWith();
      for (let run = 1; run <= 2; run += 1) {
        store.newAddresses = Array.from({ length: count }, (_value, at) => newAddress(at + 1));
        addresses.addressAdded(null);
        await addresses.run();
        expect(store).toMatchObject({ newAddresses: [], registered: run * statements });
      }
    });

    it('logs a new address that only the safety net found', async () => {
      const { addresses, log, metrics } = jobsWith();
      const gaps = () => metrics.get('wallet_sync_evm_address_event_gaps_total', { network: 'Ethereum' }) ?? 0;
      // At the start, after its notification, and when the connection for them opened: no event was lost.
      store.newAddresses = [newAddress(1)];
      await addresses.run();
      addresses.addressAdded(newAddress(2));
      store.newAddresses = [newAddress(2)];
      await addresses.run();
      addresses.addressAdded(null);
      store.newAddresses = [newAddress(3)];
      await addresses.run();
      now += 5_000;
      await addresses.run();
      expect({ gaps: gaps(), log: log.entries }).toEqual({ gaps: 0, log: [] });
      now += 60_000;
      store.newAddresses = [newAddress(4)];
      await addresses.run();
      // Its notification may still be on the way.
      now += 4_999;
      await addresses.run();
      expect(gaps()).toBe(0);
      now += 1;
      await addresses.run();
      await addresses.run();
      expect(gaps()).toBe(1);
      expect(log.entries).toEqual([
        { level: 'warn', message: 'evm address event gap', fields: { network: 'Ethereum' } },
      ]);
    });

    it('logs no gap for a notification that comes during or right after the look of the safety net', async () => {
      const { addresses, log } = jobsWith();
      await addresses.run();
      now += 60_000;
      const register = jest.spyOn(store, 'register').mockImplementationOnce(async () => {
        addresses.addressAdded(newAddress(1));
        return [newAddress(1)];
      });
      await addresses.run();
      now += 5_000;
      await addresses.run();
      now += 60_000;
      store.newAddresses = [newAddress(2)];
      await addresses.run();
      addresses.addressAdded(newAddress(2));
      now += 5_000;
      await addresses.run();
      // Told during a look that came too early to find it: the next one does.
      now += 60_000;
      register.mockImplementationOnce(async () => {
        addresses.addressAdded(newAddress(3));
        return [];
      });
      await addresses.run();
      store.newAddresses = [newAddress(3)];
      await addresses.run();
      now += 5_000;
      await addresses.run();
      expect(register).toHaveBeenCalledTimes(6);
      expect(log.entries).toEqual([]);
    });

    it('logs a lost notification although that of another address comes, before or after the grace', async () => {
      const { addresses, log, metrics } = jobsWith();
      const gaps = () => metrics.get('wallet_sync_evm_address_event_gaps_total', { network: 'Ethereum' }) ?? 0;
      await addresses.run();
      now += 60_000;
      store.newAddresses = [newAddress(1)];
      await addresses.run();
      // No run in between: the notification itself is what looks at the time.
      now += 5_000;
      addresses.addressAdded(newAddress(2));
      expect(gaps()).toBe(1);
      // The look it starts finds one more, whose own notification does not come; another connection changes nothing.
      store.newAddresses = [newAddress(2), newAddress(3)];
      await addresses.run();
      now += 1_000;
      addresses.addressAdded(newAddress(4));
      addresses.addressAdded(null);
      await addresses.run();
      expect(gaps()).toBe(1);
      now += 4_000;
      await addresses.run();
      expect(gaps()).toBe(2);
      now += 60_000;
      await addresses.run();
      expect(log.entries).toEqual(
        Array(2).fill({ level: 'warn', message: 'evm address event gap', fields: { network: 'Ethereum' } }),
      );
    });

    it('reads balances and nonce of a new address at one block, and leaves its history to the history job', async () => {
      store.rows = [newRow(key.address)];
      const jobs = jobsWith();
      await jobs.addresses.run();
      expect(jobs.state.histories).toBe(1);
      const [snapshot] = store.snapshots;
      expect(snapshot).toMatchObject({ address: key.address, nonce: 0, movements: [], gone: [], waiting: false });
      expect(Object.fromEntries(snapshot.balances)).toEqual({
        [NATIVE]: chain.balance(key.address, null),
        [REGISTRY.tokens.get(FIRST)]: chain.balance(key.address, FIRST),
        [REGISTRY.tokens.get(SECOND)]: 0n,
      });
      expect(methods()).not.toContain('alchemy_getAssetTransfers');
      const blocks = started.simulator.requests
        .filter(({ method }) => method === 'eth_call' || method === 'eth_getTransactionCount')
        .map(({ params }) => params[1]);
      expect(blocks).toEqual(Array(2).fill({ blockHash: store.headBlock.hash, requireCanonical: true }));
    });

    it('stores payments with receipt and fee, a Transfer event once, and no unknown token', async () => {
      const row = knownRow(key.address);
      const native = key.sign('Ethereum', { to: others[0], value: 5n, nonce: 0 });
      const token = key.sign('Ethereum', { to: FIRST, data: tokenTransfer(others[0], 7n), nonce: 1 });
      const silent = key.sign('Ethereum', { to: FIRST, data: tokenTransfer(recipientOf('c0de06'), 9n), nonce: 2 });
      [native, token, silent].forEach((raw) => chain.submit(raw));
      chain.deposit(key.address, UNKNOWN_TOKEN, 1n);
      chain.mine(1);
      takeHead();
      // The index is asked for the tokens as well, so every token transfer comes from both sources.
      store.tokens.clear();
      store.rows = [{ ...row, indexDue: true, historyAt: '2026-01-01 00:00:00+00' }];
      await jobsWith().compare();
      const [{ movements, transactions, nonce, toHistory, historyAt }] = store.snapshots;
      // The version its history had when the read began goes along: only the store knows whether it still holds.
      expect({ nonce, toHistory, historyAt }).toEqual({
        nonce: 3,
        toHistory: false,
        historyAt: '2026-01-01 00:00:00+00',
      });
      const hashes = [native, token, silent].map((raw) => decodeTransaction(raw).hash);
      expect(new Set(transactions.map(({ hash }) => hash))).toEqual(new Set(hashes));
      const of = (hash: Hex) =>
        movements
          .filter((movement) => movement.hash === hash)
          .map(({ kind, amount }) => (kind === 'fee' ? kind : `${kind} ${amount}`))
          .sort();
      expect(hashes.map(of)).toEqual([['fee', 'native -5'], ['fee', 'token -7'], ['fee']]);
      expect(new Set(movements.map(({ id }) => id)).size).toBe(movements.length);
      const named = store.looks[0].snapshot.movements;
      for (const { assetId } of [...movements, ...named]) {
        expect(assetId).toMatch(/^Ethereum:/);
      }
      // The same transfer has the same id from the index.
      const again = named.filter((movement) => movement.hash === hashes[1]).map(({ id }) => id);
      expect(again).toHaveLength(2);
      expect(movements.map(({ id }) => id)).toEqual(expect.arrayContaining(again));
    });

    /** A node that has the state of the head alone. */
    const withoutOldState = (provider: EvmProvider): Partial<EvmProvider> => ({
      nonce: (address, blockHash) => (blockHash === store.headBlock.hash ? provider.nonce(address, blockHash) : down()),
    });

    /** An index that never names anything. */
    const silentIndex = () =>
      jest.fn(async () => ({ transfers: [] as EvmIndexedTransfer[], next: null as string | null }));

    it('stores native and token transfers from their block, without the index', async () => {
      const row = knownRow(key.address);
      const incoming = chain.deposit(key.address, null, 11n);
      const token = chain.deposit(key.address, FIRST, 13n);
      const outgoing = key.sign('Ethereum', { to: others[0], value: 5n, nonce: 0 });
      const reverted = key.sign('Ethereum', { to: FIRST, data: tokenTransfer(recipientOf('c0de04'), 9n), nonce: 1 });
      [outgoing, reverted].forEach((raw) => chain.submit(raw));
      chain.mine(3);
      takeHead();
      store.rows = [row];
      const indexedTransfers = silentIndex();
      await jobsWith(() => ({ indexedTransfers })).addresses.run();
      expect(indexedTransfers).not.toHaveBeenCalled();
      const [{ movements, transactions }] = store.snapshots;
      const [sent, failed] = [outgoing, reverted].map((raw) => decodeTransaction(raw).hash);
      expect(movements).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ hash: incoming, kind: 'native', amount: 11n, id: `${incoming}:external` }),
          expect.objectContaining({ hash: token, kind: 'token', amount: 13n }),
          expect.objectContaining({ hash: sent, kind: 'native', amount: -5n, counterparty: others[0] }),
          expect.objectContaining({ hash: sent, kind: 'fee' }),
          expect.objectContaining({ hash: failed, kind: 'fee' }),
        ]),
      );
      expect(movements.filter(({ hash }) => hash === failed)).toHaveLength(1);
      // Those of others are in no row of their own.
      expect(transactions.map(({ hash }) => hash)).toEqual([sent, failed]);
      const natives = movements
        .filter(({ assetId }) => assetId === NATIVE)
        .reduce((sum, { amount }) => sum + amount, 0n);
      expect(store.native + natives).toBe(chain.balance(key.address, null));
    });

    it('stores the balance of an internal transfer at once, and its row by itself once the index has it', async () => {
      const row = knownRow(key.address);
      const incoming = chain.deposit(key.address, null, 11n);
      chain.deposit(key.address, null, 12n, { internal: true });
      chain.mine(1);
      takeHead();
      let isBehind = true;
      const silent = silentIndex();
      const jobs = jobsWith((provider) => ({
        indexedTransfers: (query) => (isBehind ? silent() : provider.indexedTransfers(query)),
      }));
      const natives = (at: number) => store.snapshots[at].movements.filter(({ assetId }) => assetId === NATIVE);
      store.rows = [row];
      await jobs.compare();
      expect(silent).toHaveBeenCalledTimes(2);
      expect(store.snapshots[0]).toMatchObject({ index: 'pending', toHistory: false });
      expect(store.looks[0].snapshot).toMatchObject({ index: 'asked', toHistory: false, movements: [] });
      expect(store.snapshots[0].balances.get(NATIVE)).toBe(store.native + 23n);
      expect(natives(0)).toEqual([expect.objectContaining({ hash: incoming, amount: 11n })]);
      // The index catches up. A later head finds it without a request of the user, and the known one keeps its id.
      isBehind = false;
      now += 2_000;
      chain.mine(1);
      takeHead();
      store.rows = [row];
      await jobs.compare();
      const { movements } = store.looks[1].snapshot;
      expect(movements).toHaveLength(2);
      expect(movements).toEqual(
        expect.arrayContaining([natives(0)[0], expect.objectContaining({ kind: 'internal', amount: 12n })]),
      );
    });

    it('stores the balances of all addresses before it asks the index, and those of the next head while it waits', async () => {
      const addresses = [key.address, others[0]];
      const rows = addresses.map((address) => knownRow(address));
      addresses.forEach((address) => chain.deposit(address, null, 12n, { internal: true }));
      chain.mine(1);
      const first = takeHead();
      let answer: () => void;
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      /** How many comparisons were stored at each request to the index. */
      const stored: number[] = [];
      const jobs = jobsWith((provider) => ({
        indexedTransfers: async (query) => {
          stored.push(store.snapshots.length);
          await answered;
          return provider.indexedTransfers(query);
        },
      }));
      store.rows = [...rows];
      // It ends without an answer of the index.
      await jobs.addresses.run();
      expect(store.snapshots.map(({ address, index }) => [address, index])).toEqual(
        addresses.map((address) => [address, 'pending']),
      );
      expect(jobs.state.looks).toBe(2);
      expect(stored).toEqual([]);
      const looks = jobs.index.run();
      expect(stored).toEqual([2]);
      // The next block comes while the index has answered nothing.
      chain.deposit(key.address, null, 5n);
      chain.mine(1);
      const second = takeHead();
      store.rows = [rows[0]];
      await jobs.addresses.run();
      expect(store.snapshots).toHaveLength(3);
      expect(store.snapshots[2].balances.get(NATIVE)).toBe(store.native + 17n);
      expect([stored, store.looks]).toEqual([[2], []]);
      answer();
      await looks;
      // The first look was for a comparison that is not the newest anymore; the new one has its own.
      expect(store.looks.map(({ address, height, hasNewer }) => [address, height, hasNewer])).toEqual([
        [addresses[0], first, true],
        [addresses[1], first, false],
        [addresses[0], second, false],
      ]);
      for (const { snapshot } of store.looks) {
        expect(snapshot.movements).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: 'internal', amount: 12n })]),
        );
      }
      expect(jobs.index.isOpen()).toBe(false);
    });

    it('stores what the chain says at once and opens the look at the index at the moment it may, for a request right after the last look', async () => {
      const row = knownRow(key.address, { indexDue: true, indexHeldMs: 4_000 });
      chain.deposit(key.address, null, 12n, { internal: true });
      chain.mine(1);
      takeHead();
      const indexed = () => methods().filter((method) => method === 'alchemy_getAssetTransfers').length;
      const jobs = jobsWith();
      store.rows = [row];
      await jobs.compare();
      expect(indexed()).toBe(0);
      expect(store.snapshots).toHaveLength(1);
      expect(store.snapshots[0]).toMatchObject({ index: 'held', toHistory: false });
      expect(store.snapshots[0].balances.get(NATIVE)).toBe(chain.balance(key.address, null));
      // No look opened for it.
      expect([jobs.state.looks, jobs.index.isOpen()]).toEqual([0, false]);
      // One wake-up, at the end of the time that was left when the row was read: the clock of this test stands.
      expect(jobs.state.held).toEqual([4_001]);
      // That run finds the address due and the index free.
      store.rows = [{ ...row, indexHeldMs: 0 }];
      await jobs.compare();
      expect(indexed()).toBeGreaterThan(0);
      expect(store.snapshots.at(-1).index).toBe('pending');
      expect(store.looks.at(-1).snapshot.index).toBe('asked');
      expect(jobs.state.held).toHaveLength(1);
    });

    it('holds nothing back of an address the blocks explain: no index is asked for it, so nothing waits', async () => {
      const row = knownRow(key.address, { indexDue: true, indexHeldMs: 4_000 });
      chain.deposit(key.address, FIRST, 13n);
      chain.mine(1);
      takeHead();
      const jobs = jobsWith();
      store.rows = [row];
      await jobs.compare();
      expect(store.snapshots).toHaveLength(1);
      expect(store.snapshots[0]).toMatchObject({ index: 'notAsked', toHistory: false });
      expect([jobs.state.held, jobs.state.looks]).toEqual([[], 0]);
    });

    describe('a look at the index', () => {
      /** Jobs with the looks of two addresses open. */
      const opened = async (answers?: Parameters<typeof jobsWith>[0]) => {
        const addresses = [key.address, others[0]];
        store.rows = addresses.map((address) => knownRow(address));
        addresses.forEach((address) => chain.deposit(address, null, 12n, { internal: true }));
        chain.mine(1);
        takeHead();
        const jobs = jobsWith(answers);
        await jobs.addresses.run();
        expect(store.snapshots).toHaveLength(2);
        return jobs;
      };

      it('stores nothing of a block that is not on the chain anymore, and fails no address', async () => {
        let isMoved = false;
        const jobs = await opened((provider) => ({
          indexedTransfers: async (query) => {
            const answer = await provider.indexedTransfers(query);
            if (!isMoved) {
              isMoved = true;
              chain.reorg(1);
            }
            return answer;
          },
        }));
        await jobs.index.run();
        expect(isMoved).toBe(true);
        expect(store).toMatchObject({ looks: [], failures: [] });
        expect(jobs.index.isOpen()).toBe(false);
        expect(jobs.log.entries).toEqual([]);
      });

      it('stores nothing when the head job has removed its block, and goes on with the next one', async () => {
        const jobs = await opened();
        jest.spyOn(store, 'saveLook').mockResolvedValueOnce(false);
        await jobs.index.run();
        expect(store.looks.map(({ address }) => address)).toEqual([others[0]]);
        expect(jobs.index.isOpen()).toBe(false);
      });

      it('stays open while the budget, a node or the provider stops it, and goes on where it was', async () => {
        let stop: 'budget' | 'node' | 'provider' | null = 'budget';
        const jobs = await opened((provider) => ({
          indexedTransfers: (query) => (stop === 'budget' ? usedUp() : provider.indexedTransfers(query)),
          block: (at) => (stop === 'node' ? Promise.resolve(null) : stop === 'provider' ? down() : provider.block(at)),
        }));
        await jobs.index.run();
        expect(stops(jobs)).toBe(1);
        stop = 'node';
        await jobs.index.run();
        expect(jobs.state.waited).toEqual([100, 250, 500]);
        stop = 'provider';
        await expect(jobs.index.run()).rejects.toThrow('no answer');
        expect(store).toMatchObject({ looks: [], failures: [] });
        expect([key.address, others[0], others[1]].map((address) => jobs.index.isOpen(address))).toEqual([
          true,
          true,
          false,
        ]);
        stop = null;
        await jobs.index.run();
        expect(store.looks).toHaveLength(2);
        expect(jobs.index.isOpen()).toBe(false);
      });

      it('leaves the balances their budget, however many looks are open', async () => {
        const clock = { now: 0 };
        const budget = new ComputeBudget(
          () => clock.now,
          async (ms) => {
            clock.now += ms;
          },
        );
        const addresses = Array.from({ length: 40 }, (_value, at) => new TestKey(at + 1).address);
        const rows = addresses.map((address) => knownRow(address));
        addresses.forEach((address) => chain.deposit(address, null, 12n, { internal: true }));
        chain.mine(1);
        takeHead();
        // Each look needs all the requests it may have.
        const jobs = jobsWith(
          (provider) => ({
            indexedTransfers: async (query) => ({
              ...(await provider.indexedTransfers({ ...query, page: null })),
              next: 'more',
            }),
          }),
          budget,
        );
        store.rows = [...rows];
        await jobs.addresses.run();
        expect([store.snapshots.length, stops(jobs)]).toEqual([addresses.length, 0]);
        await jobs.index.run();
        // The looks have used up all they may have, and some are left.
        expect([stops(jobs), jobs.index.isOpen()]).toEqual([1, true]);
        addresses.forEach((address) => chain.deposit(address, null, 5n));
        chain.mine(1);
        takeHead();
        store.rows = [...rows];
        await jobs.addresses.run();
        expect(clock.now).toBeLessThan(60_000);
        expect(stops(jobs)).toBe(1);
        const stored = store.snapshots.slice(addresses.length);
        expect(stored.map(({ address }) => address)).toEqual(addresses);
        expect(stored.every(({ balances }) => balances.get(NATIVE) === store.native + 17n)).toBe(true);
      });

      it('ends when a newer comparison explains the balance', async () => {
        const jobs = await opened();
        const [{ balances }] = store.snapshots;
        store.native = balances.get(NATIVE);
        store.rows = [knownRow(key.address)];
        await jobs.addresses.run();
        expect(store.snapshots[2].index).toBe('notAsked');
        expect([key.address, others[0]].map((address) => jobs.index.isOpen(address))).toEqual([false, true]);
      });
    });

    describe('an open difference of the native balance', () => {
      let row: EvmDueAddress;
      let index: ReturnType<typeof silentIndex>;
      let jobs: ReturnType<typeof jobsWith>;

      beforeEach(() => {
        row = knownRow(key.address);
        chain.deposit(key.address, null, 12n, { internal: true });
        chain.mine(1);
        takeHead();
        index = silentIndex();
        jobs = jobsWith(() => ({ indexedTransfers: index }));
      });

      /** One read of the address `ms` after the last one; how often it asked the index, and what it says of the look. */
      const readAfter = async (ms: number, fields: Partial<EvmDueAddress> = {}) => {
        now += ms;
        const before = index.mock.calls.length;
        store.rows = [{ ...row, ...fields }];
        await jobs.compare();
        const { index: state, lookedAgo, toHistory } = store.snapshots.at(-1);
        expect(toHistory).toBe(false);
        return { requests: index.mock.calls.length - before, state, lookedAgo };
      };
      const asked = { requests: 2, state: 'pending', lookedAgo: undefined as number | undefined };
      const paused = (lookedAgo: number) => ({ requests: 0, state: 'notAsked', lookedAgo });

      it('is asked for again after 2 s while it is young, then after 2 min, however often the address is read', async () => {
        expect(await readAfter(0)).toEqual(asked);
        store.open = 12n;
        store.openSince = store.headBlock.time;
        expect(await readAfter(1_999)).toEqual(paused(1_999));
        expect(await readAfter(1)).toEqual(asked);
        store.openSince = new Date(store.headBlock.time.getTime() - 60_000);
        expect(await readAfter(2_000)).toEqual(paused(2_000));
        expect(await readAfter(117_999)).toEqual(paused(119_999));
        expect(await readAfter(1)).toEqual(asked);
        // Another internal transfer: the difference is a new one, and young again.
        store.open = 11n;
        expect(await readAfter(2_000)).toEqual(asked);
        // The user does not wait for the pause, and their look counts as one.
        store.open = 12n;
        expect(await readAfter(0, { indexDue: true })).toEqual(asked);
        expect(await readAfter(1_000)).toEqual(paused(1_000));
      });

      it.each(['Arbitrum', 'Optimism'] as const)(
        'is asked for on %s, whose index names no internal transfer, only when it is to become an adjustment',
        async (network) => {
          chain = started.simulator.chain(network);
          store.assets = simulatedRegistry(network);
          row = knownRow(key.address);
          chain.deposit(key.address, null, 12n, { internal: true });
          chain.mine(1);
          takeHead();
          jobs = jobsWith(() => ({ indexedTransfers: index }), undefined, network);
          const { time } = store.headBlock;
          expect(await readAfter(0)).toEqual(paused(Infinity));
          store.open = 12n;
          store.openSince = new Date(time.getTime() - ADJUST_AFTER_MS + 1);
          expect(await readAfter(ADJUST_AFTER_MS - 1)).toEqual(paused(Infinity));
          store.openSince = new Date(time.getTime() - ADJUST_AFTER_MS);
          expect(await readAfter(1)).toEqual(asked);
          // An index that did not answer is asked again after the usual pause.
          expect(await readAfter(119_999)).toEqual(paused(119_999));
          expect(await readAfter(1)).toEqual(asked);
          // The user does not wait.
          store.openSince = time;
          expect(await readAfter(0, { indexDue: true })).toEqual(asked);
          expect(await readAfter(2_000)).toEqual(paused(2_000));
        },
      );

      it('stays open when the index does not answer, and starts no load of the history', async () => {
        jobs = jobsWith(() => ({ indexedTransfers: down }));
        store.open = 12n;
        store.openSince = store.headBlock.time;
        expect(await readAfter(0)).toMatchObject({ state: 'pending', lookedAgo: undefined });
        expect(store.looks.map(({ snapshot }) => snapshot)).toMatchObject([{ index: 'notAsked', toHistory: false }]);
        expect(jobs.log.messages('warn')).toEqual(['evm transfer index not read']);
        expect(await readAfter(1_000)).toEqual(paused(1_000));
        expect(jobs.state.histories).toBe(0);
        // Without the budget it was not asked: the look stays open for the next head.
        jobs = jobsWith(() => ({ indexedTransfers: usedUp }));
        expect(await readAfter(0)).toMatchObject({ state: 'pending' });
        expect(stops(jobs)).toBe(1);
        expect([store.looks.length, jobs.index.isOpen(key.address)]).toEqual([1, true]);
      });

      it('has the index asked, one of a token alone does not', async () => {
        store.native = chain.balance(key.address, null);
        store.tokens.set(REGISTRY.tokens.get(SECOND), 9n);
        expect(await readAfter(0)).toEqual({ ...asked, requests: 0, state: 'notAsked' });
        // With the native one, the look covers both.
        store.native -= 1n;
        expect(await readAfter(0)).toEqual({ ...asked, requests: 4 });
      });
    });

    it('stores the balance in every case, whatever becomes of the index', async () => {
      const row = knownRow(key.address, { indexDue: true });
      chain.deposit(key.address, null, 12n, { internal: true });
      const token = chain.deposit(key.address, FIRST, 13n);
      chain.mine(1);
      takeHead();
      const answers = [down, usedUp].map((indexedTransfers) => () => ({ indexedTransfers }));
      const logs: string[][] = [];
      for (const answer of answers) {
        store.rows = [row];
        const jobs = jobsWith(answer);
        await jobs.compare();
        logs.push(jobs.log.messages('warn'));
        expect(jobs.state.histories).toBe(answer === answers[0] ? 1 : 0);
        expect(JSON.stringify(jobs.log.entries)).not.toContain(key.address.slice(2));
        expect(stops(jobs)).toBe(answer === answers[1] ? 1 : 0);
      }
      expect(logs).toEqual([['evm transfer index not read'], []]);
      expect(store.snapshots.map(({ index }) => index)).toEqual(['pending', 'pending']);
      // An index that did not answer is asked again by the history job; without the budget the look stays open.
      expect(store.looks.map(({ snapshot }) => snapshot)).toMatchObject([{ index: 'notAsked', toHistory: true }]);
      // While the history is read, and after a gap, the index is the history job's.
      for (const fields of [{ historyDone: false }, { syncedHeight: row.syncedHeight - MAX_EVENT_BLOCKS }]) {
        store.rows = [{ ...row, ...fields }];
        await jobsWith(answers[0]).compare();
      }
      expect(store.looks).toHaveLength(1);
      expect(store.snapshots.map(({ toHistory }) => toHistory)).toEqual([false, false, false, true]);
      for (const { balances, movements } of store.snapshots) {
        expect(balances.get(NATIVE)).toBe(store.native + 12n);
        expect(movements.filter(({ hash }) => hash === token)).toEqual([expect.objectContaining({ amount: 13n })]);
      }
      expect(store.failures).toEqual([]);
      store.rows = [row];
      const broken = jobsWith(() => ({ indexedTransfers: () => Promise.reject(new Error('a defect')) }));
      await expect(broken.compare()).rejects.toThrow('a defect');
      expect(broken.index.isOpen()).toBe(false);
    });

    it('reads a failed address again at the same head when its user asks', async () => {
      let answers = false;
      const jobs = jobsWith((provider) => ({
        nonce: (...args) => (answers ? provider.nonce(...args) : down()),
      }));
      store.rows = [newRow(key.address), newRow(others[0])];
      await jobs.addresses.run();
      expect(store.failures).toHaveLength(2);
      answers = true;
      store.rows = [newRow(key.address, { failed: true }), newRow(others[0], { failed: true })];
      store.requests = [key.address];
      await jobs.addresses.run();
      expect(store.snapshots.map(({ address }) => address)).toEqual([key.address]);
      expect(store.excepted.at(-1)).toEqual([others[0]]);
    });

    it('hands what the blocks do not answer to the history job, or to the index when the user asks', async () => {
      const row = knownRow(key.address);
      const incoming = chain.deposit(key.address, null, 11n);
      chain.mine(1);
      takeHead();
      const receiptOf = await started.provider('Ethereum').receipt(incoming);
      const cases: ((provider: EvmProvider) => Partial<EvmProvider>)[] = [
        () => ({ blockTransactions: down }),
        () => ({ blockTransactions: async () => null }),
        () => ({ receipt: down }),
        () => ({ receipt: async () => null }),
        () => ({ receipt: async () => ({ ...receiptOf, success: false }) }),
      ];
      for (const answers of cases) {
        store.rows = [{ ...row, indexDue: true }];
        const indexedTransfers = silentIndex();
        const jobs = jobsWith((provider) => ({ ...answers(provider), indexedTransfers }));
        await jobs.compare();
        expect(indexedTransfers).toHaveBeenCalledTimes(2);
        expect(jobs.log.entries).toEqual([]);
      }
      expect([store.snapshots.length, store.looks.length]).toEqual([cases.length, cases.length]);
      const stored = [...store.snapshots, ...store.looks.map(({ snapshot }) => snapshot)];
      expect(stored.every(({ toHistory }) => !toHistory)).toBe(true);
      for (const answers of cases) {
        store.rows = [row];
        await jobsWith(answers).addresses.run();
      }
      // A transfer that reverted is an answer: nothing is missing then.
      const handedOver = store.snapshots.slice(cases.length).map(({ toHistory }) => toHistory);
      expect(handedOver).toEqual([true, true, true, true, false]);
      expect(store.snapshots.flatMap(({ movements }) => movements).some(({ hash }) => hash === incoming)).toBe(false);
      // The end of the budget ends the run.
      store.rows = [row];
      const jobs = jobsWith(() => ({ blockTransactions: usedUp }));
      await jobs.addresses.run();
      expect(stops(jobs)).toBe(1);
      expect(store.snapshots).toHaveLength(2 * cases.length);
    });

    it.each([MAX_READ_BLOCKS + 1, MAX_EVENT_BLOCKS])(
      'catches up by itself with the native transfers of %i blocks nobody read, once',
      async (blocks) => {
        const row = knownRow(key.address);
        const candidate = {
          address: key.address,
          syncedHeight: row.syncedHeight,
          native: store.native,
          nonce: 0,
          nonceHeight: row.syncedHeight,
          asked: false,
          isOpen: false,
        };
        const incoming = chain.deposit(key.address, null, 11n);
        const payment = key.sign('Ethereum', { to: others[0], value: 5n, nonce: 0 });
        chain.submit(payment);
        chain.mine(blocks);
        const head = takeHead();
        // The service starts anew: the stored head is all that wakes it, and nobody asks.
        const jobs = jobsWith();
        store.recent = [candidate];
        await jobs.changes.run();
        expect(store.checked).toEqual([{ changed: [key.address], unchanged: [] }]);
        store.rows = [row];
        await jobs.addresses.run();
        expect(jobs.state.histories).toBe(1);
        expect(methods()).not.toContain('eth_getTransactionReceipt');
        expect(methods()).not.toContain('alchemy_getAssetTransfers');
        const [snapshot] = store.snapshots;
        expect(snapshot.toHistory).toBe(true);
        expect(snapshot.balances.get(NATIVE)).toBe(chain.balance(key.address, null));

        const scan = { to: head, from: row.syncedHeight, first: true, contracts: [FIRST, SECOND], version: '1' };
        store.scans.set(key.address, scan);
        await jobs.history.run();
        expect(jobs.state.read).toBe(1);
        const { hash } = decodeTransaction(payment);
        expect(store.movements).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ hash: incoming, kind: 'native', amount: 11n }),
            expect.objectContaining({ hash, kind: 'native', amount: -5n }),
            expect.objectContaining({ hash, kind: 'fee' }),
          ]),
        );
        expect(store.scans.size).toBe(0);

        // What the index did not know either stays open, and starts no second load after the next long gap.
        store.open = chain.balance(key.address, null) - store.native;
        store.rows = [{ ...row, nonce: 1 }];
        await jobs.addresses.run();
        expect(store.snapshots[1].toHistory).toBe(false);
        expect(jobs.state.histories).toBe(1);
      },
    );

    describe('a payment that left the balance as it was', () => {
      /** The address paid, and exactly what that cost came in; both are in the same comparison. */
      const payAndRefill = () => {
        // The simulator gives a new address its last start payment in the next block.
        chain.seed(key.address);
        chain.mine(1);
        const row = knownRow(key.address);
        const raw = key.sign('Ethereum', { to: others[0], value: 5n, nonce: row.nonce });
        chain.submit(raw);
        chain.mine(1);
        const incoming = chain.deposit(key.address, null, store.native - chain.balance(key.address, null));
        chain.mine(1);
        takeHead();
        expect(chain.balance(key.address, null)).toBe(store.native);
        return { row, hash: decodeTransaction(raw).hash, incoming };
      };

      it('is read from its blocks with what came in', async () => {
        const { row, hash, incoming } = payAndRefill();
        store.rows = [row];
        await jobsWith().addresses.run();
        const [{ movements, toHistory }] = store.snapshots;
        expect(toHistory).toBe(false);
        expect(movements).toHaveLength(3);
        expect(movements).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ hash, kind: 'native', amount: -5n }),
            expect.objectContaining({ hash, kind: 'fee' }),
            expect.objectContaining({ hash: incoming, kind: 'native' }),
          ]),
        );
        expect(methods()).not.toContain('alchemy_getAssetTransfers');
      });

      it('is read from its blocks also when only the block says so', async () => {
        const { row, hash } = payAndRefill();
        store.watching = [key.address];
        const jobs = jobsWith((provider) => ({
          nonce: async () => row.nonce,
          balances: provider.balances.bind(provider),
        }));
        await jobs.changes.run();
        store.rows = [row];
        await jobs.addresses.run();
        expect(store.snapshots[0].movements.map((movement) => movement.hash)).toContain(hash);
        // Each block was asked for once by both jobs.
        const blocks = started.simulator.requests.filter(
          ({ method, params }) => method === 'eth_getBlockByNumber' && params[1] === true,
        );
        expect(new Set(blocks.map(({ params }) => params[0])).size).toBe(blocks.length);
      });

      it('goes to the history job when its blocks were passed, or to the index when the user asks', async () => {
        const { row, hash } = payAndRefill();
        const passed = { ...row, syncedHeight: store.headBlock.height };
        chain.mine(1);
        takeHead();
        // A history that is being read is not begun again for it: its end compares the nonce, which stays the old one.
        for (const historyDone of [true, false]) {
          store.rows = [{ ...passed, historyDone }];
          await jobsWith().addresses.run();
          expect(store.snapshots.at(-1)).toMatchObject({ toHistory: historyDone, lacksSent: 1 });
        }
        store.rows = [{ ...passed, indexDue: true }];
        await jobsWith().compare();
        expect(store.snapshots.at(-1)).toMatchObject({ toHistory: false, index: 'pending', lacksSent: 1 });
        expect(store.looks[0].snapshot).toMatchObject({ toHistory: false, index: 'asked', lacksSent: 0 });
        expect(store.looks[0].snapshot.movements).toEqual(
          expect.arrayContaining([expect.objectContaining({ hash, kind: 'native', amount: -5n })]),
        );
        store.rows = [{ ...passed, indexDue: true }];
        await jobsWith(() => ({ indexedTransfers: usedUp })).compare();
        expect(store.snapshots.at(-1)).toMatchObject({ toHistory: false, index: 'pending', lacksSent: 1 });
        expect(store.looks).toHaveLength(1);
      });

      it('stays open while the index answers without it, until a row of it is stored', async () => {
        const { row, hash } = payAndRefill();
        const passed = { ...row, syncedHeight: store.headBlock.height, indexDue: true };
        chain.mine(1);
        takeHead();
        store.rows = [passed];
        const jobs = jobsWith((provider) => ({ indexedTransfers: silentIndex(), ...withoutOldState(provider) }));
        await jobs.compare();
        const sentUpTo = { nonce: row.nonce, height: row.nonceHeight };
        expect(store.looks[0].snapshot).toMatchObject({ toHistory: false, index: 'asked', lacksSent: 1, sentUpTo });
        expect(jobs.log.messages('warn')).toEqual(['evm nonce not searched', 'evm transfer index lacks a payment']);
        expect(JSON.stringify(jobs.log.entries)).not.toContain(key.address.slice(2));
        // The history job had it: nothing is asked for, and the nonce is explained.
        store.storedSent = [{ hash, height: row.nonceHeight + 1 }];
        store.rows = [passed];
        const next = jobsWith(() => ({ indexedTransfers: down }));
        await next.compare();
        expect(store.snapshots.at(-1)).toMatchObject({ toHistory: false, index: 'notAsked', lacksSent: 0 });
        expect(next.log.entries).toEqual([]);
      });

      /** Every block since then was passed, and the user asks. */
      const passedBy = (row: EvmDueAddress, blocks: number): EvmDueAddress => {
        chain.mine(blocks);
        const syncedHeight = takeHead();
        chain.mine(1);
        takeHead();
        return { ...row, syncedHeight, indexDue: true };
      };

      it.each([1, MAX_READ_BLOCKS + 5])(
        'is found by its nonce %i blocks later when the index lacks it',
        async (blocks) => {
          const { row, hash } = payAndRefill();
          store.rows = [passedBy(row, blocks)];
          const jobs = jobsWith(() => ({ indexedTransfers: silentIndex() }));
          await jobs.compare();
          expect(store.snapshots).toMatchObject([{ toHistory: false, index: 'pending', lacksSent: 1 }]);
          const [{ snapshot }] = store.looks;
          expect(snapshot).toMatchObject({ toHistory: false, index: 'asked', lacksSent: 0 });
          expect(snapshot.transactions).toEqual([expect.objectContaining({ hash, height: row.nonceHeight + 1 })]);
          expect(snapshot.movements).toEqual([
            expect.objectContaining({ hash, kind: 'native', amount: -5n }),
            expect.objectContaining({ hash, kind: 'fee' }),
          ]);
          expect(jobs.log.entries).toEqual([]);
        },
      );

      it('is searched a bounded number of times in a run, and what was found is not searched again', async () => {
        chain.seed(key.address);
        chain.mine(1);
        const row = knownRow(key.address);
        // No index names a payment that reverted.
        const data = tokenTransfer(recipientOf('c0de04'), 1n);
        for (let nonce = 0; nonce <= MAX_SEARCHES; nonce += 1) {
          chain.submit(key.sign('Ethereum', { to: FIRST, data, nonce }));
          chain.mine(1);
        }
        const passed = passedBy(row, 1);
        store.rows = [passed];
        const jobs = jobsWith();
        await jobs.compare();
        const first = store.looks[0].snapshot;
        const sentUpTo = { nonce: MAX_SEARCHES, height: row.nonceHeight + MAX_SEARCHES };
        expect(first).toMatchObject({ lacksSent: 1, sentUpTo });
        expect(first.movements.map(({ kind }) => kind)).toEqual(Array(MAX_SEARCHES).fill('fee'));
        expect(jobs.log.messages('warn')).toEqual(['evm transfer index lacks a payment']);
        store.rows = [{ ...passed, nonce: sentUpTo.nonce, nonceHeight: sentUpTo.height }];
        await jobsWith().compare();
        expect(store.looks[1].snapshot).toMatchObject({ lacksSent: 0 });
        expect(store.looks[1].snapshot.transactions).toHaveLength(1);
      });

      it('stays open when no receipt is left for what is found by the nonce', async () => {
        const { row } = payAndRefill();
        store.rows = [passedBy(row, 1)];
        store.lost = Array.from({ length: MAX_RECEIPTS }, (_value, at): Hex => `0x${`${at + 1}`.padStart(64, '0')}`);
        await jobsWith(() => ({ indexedTransfers: silentIndex() })).compare();
        const sentUpTo = { nonce: row.nonce, height: row.nonceHeight };
        expect(store.looks[0].snapshot).toMatchObject({ toHistory: false, movements: [], lacksSent: 1, sentUpTo });
      });

      it('is read in several looks when one block holds more of them than a look has receipts for', async () => {
        chain.seed(key.address);
        chain.mine(1);
        const row = knownRow(key.address);
        const data = tokenTransfer(recipientOf('c0de04'), 1n);
        for (let nonce = 0; nonce <= MAX_RECEIPTS; nonce += 1) {
          chain.submit(key.sign('Ethereum', { to: FIRST, data, nonce }));
        }
        chain.mine(1);
        const passed = passedBy(row, 1);
        const receipts = () => methods().filter((method) => method === 'eth_getTransactionReceipt').length;
        store.rows = [passed];
        await jobsWith().compare();
        const first = store.looks[0].snapshot;
        // Its block is not done, and what was read of it is stored.
        const sentUpTo = { nonce: row.nonce, height: row.nonceHeight };
        expect(first).toMatchObject({ toHistory: false, index: 'asked', lacksSent: 1, sentUpTo });
        expect(first.transactions).toHaveLength(MAX_RECEIPTS);
        expect(receipts()).toBe(MAX_RECEIPTS);
        first.transactions.forEach((transaction) => store.stored.set(transaction.hash, transaction));
        store.storedSent = first.transactions.map(({ hash, height }) => ({ hash, height }));
        store.rows = [passed];
        await jobsWith().compare();
        expect(store.looks[1].snapshot).toMatchObject({
          toHistory: false,
          lacksSent: 0,
          sentUpTo: { nonce: MAX_RECEIPTS + 1, height: row.nonceHeight + 1 },
        });
        expect(store.looks[1].snapshot.transactions).toHaveLength(MAX_RECEIPTS + 1);
        expect(receipts()).toBe(MAX_RECEIPTS + 1);
      });

      it('ends the search with its budget, and shows a defect', async () => {
        const { row } = payAndRefill();
        const passed = passedBy(row, 1);
        const refusing = (refuse: () => Promise<never>) => (provider: EvmProvider) => ({
          indexedTransfers: silentIndex(),
          nonce: (address: Hex, blockHash: Hex) =>
            blockHash === store.headBlock.hash ? provider.nonce(address, blockHash) : refuse(),
        });
        store.rows = [passed];
        const jobs = jobsWith(refusing(usedUp));
        await jobs.compare();
        expect(store.snapshots[0]).toMatchObject({ index: 'pending', lacksSent: 1 });
        expect([stops(jobs), jobs.index.isOpen(key.address), store.looks]).toEqual([1, true, []]);
        store.rows = [passed];
        const broken = jobsWith(refusing(() => Promise.reject(new Error('a defect'))));
        await expect(broken.compare()).rejects.toThrow('a defect');
      });

      it.each(['block', 'blockTransactions'] as const)(
        'stays open when the %s of an old block is not there, and stores nothing of another chain',
        async (read) => {
          const { row, hash } = payAndRefill();
          const { height } = await started.provider('Ethereum').receipt(hash);
          const passed = passedBy(row, MAX_READ_BLOCKS + 5);
          const isOld = (at: unknown) => (read === 'block' ? at !== store.headBlock.height : at === height);
          store.rows = [passed];
          const jobs = jobsWith((provider) => ({
            indexedTransfers: silentIndex(),
            [read]: async (at: number) => (isOld(at) ? null : provider[read](at)),
          }));
          await jobs.compare();
          expect(store.looks[0].snapshot).toMatchObject({ lacksSent: 1, toHistory: false });
          expect(jobs.log.messages('warn')).toContain('evm nonce not searched');
          if (read === 'blockTransactions') {
            store.rows = [passed];
            const moved = jobsWith((provider) => ({
              indexedTransfers: silentIndex(),
              blockTransactions: async (at) => {
                const block = await provider.blockTransactions(at);
                return at === height ? { ...block, hash: `0x${'ab'.repeat(32)}` } : block;
              },
            }));
            await moved.compare();
            expect([store.looks.length, moved.index.isOpen()]).toEqual([1, false]);
          }
        },
      );

      it('is asked for since the last block up to which every payment is known, however long ago', async () => {
        const { row, hash } = payAndRefill();
        chain.mine(MAX_EVENT_BLOCKS + 500);
        // The ledger explained the balance all the time.
        const passed = { ...passedBy(row, 1), explainedHeight: takeHead() - 1 };
        store.rows = [passed];
        await jobsWith(withoutOldState).compare();
        const [{ snapshot }] = store.looks;
        expect(snapshot).toMatchObject({ index: 'asked', lacksSent: 0 });
        expect(snapshot.transactions.map((transaction) => transaction.hash)).toEqual([hash]);

        // Too much for one run: the newer blocks alone, and the history job is not sent over the old ones again.
        const ranges: number[] = [];
        store.rows = [passed];
        const jobs = jobsWith((provider) => ({
          ...withoutOldState(provider),
          indexedTransfers: async ({ fromHeight }) => {
            ranges.push(fromHeight);
            return { transfers: [], next: fromHeight < passed.explainedHeight - OVERLAP_BLOCKS ? 'more' : null };
          },
        }));
        await jobs.compare();
        // Both ranges share the requests of a look: the newer one has one for what came in and one for what went out.
        expect(ranges).toEqual([
          ...Array(MAX_INDEX_REQUESTS - 2).fill(row.nonceHeight - OVERLAP_BLOCKS),
          ...Array(2).fill(passed.explainedHeight - OVERLAP_BLOCKS),
        ]);
        expect(store.looks[1].snapshot).toMatchObject({ index: 'asked', lacksSent: 1, toHistory: false });
      });
    });

    describe('an authorization of the address in a transaction of somebody else', () => {
      const authorized = (nonce = 0): EvmDueAddress => {
        chain.seed(key.address);
        chain.mine(1);
        const row = knownRow(key.address);
        chain.authorize(key.address, key.authorize('Ethereum', nonce));
        return row;
      };
      const mined = (blocks = 1): number => {
        chain.mine(blocks);
        return takeHead();
      };

      it('explains the nonce it used, alone and beside a payment in the same block', async () => {
        const row = authorized();
        mined();
        store.rows = [row];
        const jobs = jobsWith();
        await jobs.addresses.run();
        expect(store.snapshots[0]).toMatchObject({ nonce: 1, lacksSent: 0, toHistory: false, transactions: [] });
        const next = authorized(1);
        chain.submit(key.sign('Ethereum', { to: others[0], value: 5n, nonce: 2 }));
        mined();
        store.rows = [next];
        await jobs.addresses.run();
        expect(store.snapshots[1]).toMatchObject({ nonce: 3, lacksSent: 0, toHistory: false });
        expect(store.snapshots[1].transactions).toHaveLength(1);
        expect(methods()).not.toContain('alchemy_getAssetTransfers');
        expect(jobs.log.entries).toEqual([]);
      });

      it('explains the nonce it used also in a block that holds more of them than are read', async () => {
        const row = authorized();
        mined();
        store.rows = [row];
        await jobsWith(cutAt(chain.height())).addresses.run();
        expect(store.snapshots[0]).toMatchObject({ nonce: 1, lacksSent: 0, toHistory: false });
      });

      it('explains nothing when it was not valid', async () => {
        const row = authorized(7);
        chain.submit(key.sign('Ethereum', { to: others[0], value: 5n, nonce: 0 }));
        chain.mine(1);
        store.native = chain.balance(key.address, null);
        const syncedHeight = mined();
        mined();
        store.rows = [{ ...row, syncedHeight }];
        await jobsWith().addresses.run();
        expect(store.snapshots[0]).toMatchObject({ nonce: 1, lacksSent: 1, toHistory: true });
      });

      it('is found by the nonce in blocks nobody read', async () => {
        const row = authorized();
        const syncedHeight = mined(MAX_READ_BLOCKS + 5);
        mined();
        store.rows = [{ ...row, syncedHeight, indexDue: true }];
        const jobs = jobsWith();
        await jobs.compare();
        const [{ snapshot }] = store.looks;
        expect(snapshot).toMatchObject({ index: 'asked', lacksSent: 0, transactions: [], movements: [] });
        expect(jobs.log.entries).toEqual([]);
      });

      it('leaves the nonce open, and the balance stored, when a node cannot say it', async () => {
        const row = authorized();
        mined();
        store.rows = [row];
        await jobsWith(withoutOldState).addresses.run();
        expect(store.failures).toEqual([]);
        expect(store.snapshots[0]).toMatchObject({ lacksSent: 1, toHistory: true });
        store.rows = [row];
        const broken = jobsWith((provider) => ({
          nonce: (address, blockHash) =>
            blockHash === store.headBlock.hash
              ? provider.nonce(address, blockHash)
              : Promise.reject(new Error('a defect')),
        }));
        await expect(broken.addresses.run()).rejects.toThrow('a defect');
      });
    });

    it('counts an entry of the index in the newest blocks only when its transaction is there, with its time', async () => {
      const row = knownRow(key.address, { indexDue: true });
      const hash = chain.deposit(key.address, null, 12n, { internal: true });
      chain.mine(1);
      const height = takeHead();
      store.rows = [row];
      await jobsWith((provider) => ({
        indexedTransfers: async (query) => {
          const { transfers, next } = await provider.indexedTransfers(query);
          // The index still names the block a reorg replaced: another time, and a transfer that is gone.
          const stale = transfers.map((transfer) => ({ ...transfer, time: new Date(0) }));
          const gone = stale.map((transfer) => ({ ...transfer, id: 'gone', hash: `0x${'98'.repeat(32)}` as Hex }));
          return { transfers: [...stale, ...gone], next };
        },
      })).compare();
      const movements = store.looks[0].snapshot.movements.filter(({ kind }) => kind === 'internal');
      expect(movements).toEqual([expect.objectContaining({ hash, amount: 12n, height })]);
      expect(movements[0].time).toEqual(store.headBlock.time);
    });

    /** A known address whose user asks, and whose last start payment is in a block already. */
    const settledRow = (): EvmDueAddress => {
      chain.seed(key.address);
      chain.mine(1);
      return knownRow(key.address, { indexDue: true });
    };
    const moved = (receipt: EvmReceipt): EvmReceipt => ({
      ...receipt,
      transfers: receipt.transfers.map((event) => ({ ...event, logIndex: event.logIndex + 1 })),
    });
    const reverted = (receipt: EvmReceipt): EvmReceipt => ({ ...receipt, success: false, transfers: [] });

    it.each([
      ['what it still is', (receipt: EvmReceipt) => receipt, ['internal', 'token']],
      ['a log at another place', moved, ['internal']],
      ['nothing, because it reverted', reverted, []],
    ])(
      'counts an entry of the index in the newest blocks as its receipt says there: %s',
      async (_what, now, expected) => {
        const row = settledRow();
        chain.deposit(key.address, null, 12n, { internal: true });
        chain.deposit(key.address, FIRST, 13n);
        chain.mine(1);
        takeHead();
        store.rows = [row];
        // The same transactions are in the block of the same height again; the index still has the entries of the old one.
        await jobsWith((provider) => ({
          receipt: async (hash) => now(await provider.receipt(hash)),
          recentTokenTransfers: async () => [],
        })).compare();
        const [{ snapshot }] = store.looks;
        expect(snapshot).toMatchObject({ index: 'asked', toHistory: false });
        expect(snapshot.movements.map(({ kind }) => kind).sort()).toEqual(expected);
      },
    );

    it('leaves entries of the newest blocks that need too many receipts to the history job', async () => {
      const row = settledRow();
      for (let count = 0; count <= MAX_RECEIPTS; count += 1) {
        chain.deposit(key.address, null, 1n, { internal: true });
      }
      chain.mine(1);
      takeHead();
      store.rows = [row];
      await jobsWith().compare();
      expect(store.looks[0].snapshot).toMatchObject({ toHistory: true, movements: [] });
      expect(methods()).not.toContain('eth_getTransactionReceipt');
    });

    it('takes no entry of the index from a newest block that is not known to be on the chain', async () => {
      const row = settledRow();
      chain.deposit(key.address, null, 12n, { internal: true });
      chain.mine(1);
      takeHead();
      const jobs = jobsWith(() => ({ blockTransactions: async () => null }));
      store.rows = [row];
      await jobs.compare();
      // The look begins again once; then it ends without the entry, and the history job asks again.
      expect(jobs.state.waited).toEqual([100]);
      expect(jobs.log.messages('warn')).toEqual(['evm block not at the node yet', 'evm transfer index not read']);
      expect(store.snapshots).toHaveLength(1);
      expect(store.looks.map(({ snapshot }) => snapshot)).toMatchObject([
        { index: 'notAsked', toHistory: true, movements: [] },
      ]);
    });

    it('begins a look again once when the index leads to a block a node lacks, and then ends it all the same', async () => {
      const row = knownRow(key.address, { indexDue: true });
      chain.deposit(key.address, null, 12n, { internal: true });
      chain.mine(1);
      for (const [refused, expected, warnings] of [
        [1, { index: 'asked', toHistory: false }, ['evm block not at the node yet']],
        [
          Infinity,
          { index: 'notAsked', toHistory: true },
          ['evm block not at the node yet', 'evm transfer index not read'],
        ],
      ] as const) {
        chain.mine(1);
        takeHead();
        let refusals: number = refused;
        const jobs = jobsWith((provider) => ({
          indexedTransfers: (query) => {
            if (refusals === 0) {
              return provider.indexedTransfers(query);
            }
            refusals -= 1;
            return Promise.reject(new EvmBlockUnknown('Ethereum: error -32000'));
          },
        }));
        store.rows = [row];
        await jobs.compare();
        expect(jobs.state.waited).toEqual([100]);
        expect(jobs.log.messages('warn')).toEqual(warnings);
        expect(store.looks.at(-1).snapshot).toMatchObject(expected);
        expect(store.snapshots.at(-1).balances.get(NATIVE)).toBe(store.native + 12n);
      }
      expect([store.snapshots.length, store.looks.length]).toEqual([2, 2]);
      expect(store.failures).toEqual([]);
    });

    it('reads each block once for all addresses, and hands a longer gap to the history job unread', async () => {
      const rows = [key.address, others[0]].map((address) => knownRow(address));
      rows.forEach(({ address }) => chain.deposit(address, null, 11n));
      chain.mine(MAX_READ_BLOCKS);
      takeHead();
      const read: number[] = [];
      const jobs = () =>
        jobsWith((provider) => ({
          blockTransactions: (height) => {
            read.push(height);
            return provider.blockTransactions(height);
          },
        }));
      store.rows = rows;
      await jobs().addresses.run();
      expect(new Set(read).size).toBe(MAX_READ_BLOCKS);
      expect(read).toHaveLength(MAX_READ_BLOCKS);
      expect(store.snapshots.map(({ toHistory }) => toHistory)).toEqual([false, false]);
      chain.mine(1);
      takeHead();
      store.rows = rows;
      await jobs().addresses.run();
      expect(read).toHaveLength(MAX_READ_BLOCKS);
      expect(store.snapshots.slice(2).map(({ toHistory }) => toHistory)).toEqual([true, true]);
    });

    it('reads a bounded number of receipts of a block full of transfers', async () => {
      const row = knownRow(key.address);
      for (let count = 0; count <= MAX_RECEIPTS; count += 1) {
        chain.deposit(key.address, null, 1n);
      }
      chain.mine(1);
      takeHead();
      store.rows = [row];
      await jobsWith(() => ({ indexedTransfers: silentIndex() })).addresses.run();
      expect(methods().filter((method) => method === 'eth_getTransactionReceipt')).toHaveLength(MAX_RECEIPTS);
      expect(store.snapshots[0].movements.filter(({ kind }) => kind === 'native')).toHaveLength(MAX_RECEIPTS);
      expect(store.snapshots[0].toHistory).toBe(true);
      // More of its own than a run may read: the history job takes them.
      const own = knownRow(key.address);
      for (let nonce = 0; nonce <= MAX_RECEIPTS; nonce += 1) {
        chain.submit(key.sign('Ethereum', { to: others[0], value: 1n, nonce }));
      }
      chain.mine(1);
      takeHead();
      store.rows = [own];
      await jobsWith().addresses.run();
      expect(store.snapshots[1]).toMatchObject({ toHistory: true, movements: [] });
    });

    it('shares one number of receipts among what came in, what it paid, what is lost and what the index names', async () => {
      const receipts = () => methods().filter((method) => method === 'eth_getTransactionReceipt').length;
      const receive = (count: number) => {
        for (let at = 0; at < count; at += 1) {
          chain.deposit(key.address, null, 1n);
        }
      };
      const pay = () =>
        chain.submit(key.sign('Ethereum', { to: others[0], value: 1n, nonce: chain.nonce(key.address) }));
      const gone = (count: number) =>
        Array.from({ length: count }, (_value, at): Hex => `0x${(at + 1).toString(16).padStart(64, '0')}`);
      // In and lost: the lost ones that are left over are the next run's.
      store.rows = [knownRow(key.address)];
      receive(MAX_RECEIPTS - 10);
      chain.mine(1);
      takeHead();
      store.lost = gone(30);
      await jobsWith().addresses.run();
      expect(receipts()).toBe(MAX_RECEIPTS);
      expect(store.snapshots[0]).toMatchObject({ gone: gone(10), hasMoreLost: true, toHistory: false });
      // In and paid: too much for one run.
      store.lost = [];
      store.rows = [knownRow(key.address)];
      receive(MAX_RECEIPTS);
      pay();
      chain.mine(1);
      takeHead();
      await jobsWith().addresses.run();
      expect(receipts()).toBe(2 * MAX_RECEIPTS);
      expect(store.snapshots[1]).toMatchObject({ toHistory: true, movements: [] });
      // Lost and named by the index, in a block nobody read.
      const row = knownRow(key.address, { indexDue: true });
      pay();
      chain.mine(MAX_READ_BLOCKS + 1);
      takeHead();
      store.lost = gone(MAX_RECEIPTS);
      store.rows = [row];
      await jobsWith().compare();
      expect(receipts()).toBe(3 * MAX_RECEIPTS);
      expect(store.snapshots[2]).toMatchObject({ toHistory: false, index: 'pending' });
      expect(store.looks.map(({ snapshot }) => snapshot)).toMatchObject([{ toHistory: true, movements: [] }]);
    });

    it('goes on with the lost transactions while there are more than one run asks for', async () => {
      const lost = Array.from(
        { length: MAX_RECEIPTS + 1 },
        (_value, at): Hex => `0x${`${at + 100}`.padStart(64, '0')}`,
      );
      const row = knownRow(key.address);
      const run = async (hashes: Hex[], state?: Partial<EvmProvider>) => {
        store.lost = hashes;
        store.rows = [row];
        await jobsWith(() => state ?? {}).addresses.run();
        const { gone, waiting, hasMoreLost } = store.snapshots.at(-1);
        return { gone: gone.length, waiting, hasMoreLost };
      };
      expect(await run(lost)).toEqual({ gone: MAX_RECEIPTS, waiting: false, hasMoreLost: true });
      expect(await run(lost.slice(1))).toEqual({ gone: MAX_RECEIPTS, waiting: false, hasMoreLost: false });
      // All of them wait: the next head has nothing to ask, the pause of a waiting one is enough.
      const waits = { transaction: async () => ({}) as EvmTransactionState };
      expect(await run(lost, waits)).toEqual({ gone: 0, waiting: true, hasMoreLost: false });
    });

    it('does not ask the index for a user while the ledger explains the balances, else for what it lacks', async () => {
      const row = knownRow(key.address, { indexDue: true });
      chain.deposit(key.address, FIRST, 3n);
      chain.mine(1);
      takeHead();
      store.rows = [row];
      const jobs = jobsWith();
      await jobs.compare();
      expect(jobs.state.histories).toBe(0);
      expect(store.snapshots[0].movements.map(({ amount }) => amount)).toContain(3n);
      expect(methods()).not.toContain('alchemy_getAssetTransfers');
      // One more in: the balance is not explained anymore.
      store.rows = [row];
      store.native -= 1n;
      await jobsWith().compare();
      const queries = () =>
        started.simulator.requests
          .filter(({ method }) => method === 'alchemy_getAssetTransfers')
          .map(({ params }) => (params[0] as { contractAddresses?: Hex[] }).contractAddresses);
      expect(queries()).toEqual([undefined, undefined]);
      // A token alone.
      store.rows = [row];
      store.native += 1n;
      store.tokens.set(REGISTRY.tokens.get(SECOND), 9n);
      await jobsWith().compare();
      expect(queries().slice(2)).toEqual([[SECOND], [SECOND]]);
    });

    it('hands an address with too many events or too many pages to the history job', async () => {
      const busy = knownRow(key.address);
      for (let count = 0; count <= MAX_RECEIPTS; count += 1) {
        chain.deposit(key.address, FIRST, 1n);
        chain.mine(1);
      }
      takeHead();
      store.rows = [busy];
      store.lost = [`0x${'98'.repeat(32)}`];
      const jobs = jobsWith();
      await jobs.addresses.run();
      expect(jobs.state.histories).toBe(1);
      // What a reorg took out of its block is the next head's.
      expect(store.snapshots[0]).toMatchObject({ hasMoreLost: true, gone: [] });
      store.lost = [];
      let requests = 0;
      store.rows = [knownRow(others[0], { indexDue: true })];
      store.native -= 1n;
      await jobsWith(() => ({
        indexedTransfers: async () => {
          requests += 1;
          return { transfers: [], next: 'more' };
        },
      })).compare();
      expect(requests).toBe(MAX_INDEX_REQUESTS);
      expect(store.snapshots).toHaveLength(2);
      expect(store.snapshots[1]).toMatchObject({ hasMoreLost: false, toHistory: false, index: 'pending' });
      for (const snapshot of [store.snapshots[0], store.looks[0].snapshot]) {
        expect(snapshot).toMatchObject({ toHistory: true, movements: [], transactions: [] });
        expect(snapshot.balances.size).toBe(3);
      }
    });

    it('asks again for transactions a reorg took out of their block', async () => {
      chain.submit(key.sign('Ethereum', { to: others[0], value: 1n, nonce: 0 }));
      chain.mine(1);
      const again = decodeTransaction(key.sign('Ethereum', { to: others[0], value: 1n, nonce: 0 })).hash;
      const waits = key.sign('Ethereum', { to: others[0], value: 2n, nonce: 1 });
      chain.submit(waits);
      const gone: Hex = `0x${'99'.repeat(32)}`;
      takeHead();
      store.lost = [again, decodeTransaction(waits).hash, gone];
      store.rows = [knownRow(key.address)];
      await jobsWith().addresses.run();
      const [snapshot] = store.snapshots;
      expect(snapshot).toMatchObject({ gone: [gone], waiting: true });
      expect(snapshot.transactions.map(({ hash }) => hash)).toEqual([again]);
      expect(snapshot.movements.map(({ kind }) => kind)).toEqual(['fee']);
      // Mined above the block of the run: the next run takes it.
      chain.mine(1);
      store.lost = [decodeTransaction(waits).hash];
      store.rows = [knownRow(key.address, { syncedHeight: store.headBlock.height })];
      store.native = chain.balance(key.address, null, store.headBlock.height);
      await jobsWith().addresses.run();
      expect(store.snapshots[1]).toMatchObject({ gone: [], waiting: true, transactions: [] });
    });

    it('finds a transfer again that somebody else paid, without a fee for the address', async () => {
      const row = knownRow(key.address);
      const spender = new TestKey(4);
      const raw = spender.sign('Ethereum', { to: FIRST, data: tokenTransferFrom(key.address, others[0], 6n) });
      const { hash } = decodeTransaction(raw);
      chain.allow(key.address, spender.address);
      chain.submit(raw);
      store.lost = [hash];
      chain.mine(1);
      chain.reorg(1);
      const known = { ...row, syncedHeight: takeHead() - 1 };
      store.rows = [known];
      await jobsWith().addresses.run();
      expect(store.snapshots[0]).toMatchObject({ gone: [], waiting: true, transactions: [] });
      chain.mine(1);
      takeHead();
      store.rows = [known];
      await jobsWith().addresses.run();
      const [, { movements, transactions, waiting }] = store.snapshots;
      expect(waiting).toBe(false);
      expect(transactions).toEqual([expect.objectContaining({ hash, from: spender.address })]);
      expect(movements.filter((movement) => movement.hash === hash)).toEqual([
        expect.objectContaining({ kind: 'token', amount: -6n, counterparty: others[0] }),
      ]);
    });

    it('stores the others when one address cannot be read, alone or in the shared reads', async () => {
      const [bad, large] = others;
      store.rows = [key.address, bad, large].map((address) => newRow(address));
      const jobs = jobsWith((provider) => ({
        nonce: (address, blockHash) => (address === bad ? down() : provider.nonce(address, blockHash)),
        balances: (addresses, ...rest) => (addresses.includes(large) ? down() : provider.balances(addresses, ...rest)),
      }));
      await jobs.addresses.run();
      expect(store.snapshots.map(({ address }) => address)).toEqual([key.address]);
      expect(store.failures.map(({ address }) => address)).toEqual([bad, large]);
      expect(store.failures[0].message).toBe('Ethereum: no answer');
      expect(jobs.log.messages('warn')).toEqual(['evm address not read', 'evm address not read']);
      expect(JSON.stringify(jobs.log.entries)).not.toContain(bad.slice(2));
    });

    it('reads an address that failed before alone', async () => {
      store.rows = [newRow(key.address), newRow(others[0], { failed: true }), newRow(others[1])];
      const groups: number[] = [];
      await jobsWith((provider) => ({
        balances: (addresses, ...rest) => {
          groups.push(addresses.length);
          return provider.balances(addresses, ...rest);
        },
      })).addresses.run();
      expect(groups).toEqual([2, 1]);
      expect(store.snapshots).toHaveLength(3);
    });

    it('fails in an outage and holds it against no address', async () => {
      store.rows = [newRow(key.address), newRow(others[0])];
      await expect(jobsWith(outage).addresses.run()).rejects.toThrow('no answer');
      expect(store.failures).toEqual([]);
    });

    it('leaves a failed address to the next head, which reads it again', async () => {
      store.rows = [newRow(key.address)];
      let answers = false;
      const jobs = jobsWith((provider) => ({
        nonce: (...args) => (answers ? provider.nonce(...args) : down()),
      }));
      await jobs.addresses.run();
      expect(store.failures).toHaveLength(1);
      answers = true;
      // Still due, but this head has read it already, also in another run.
      store.rows = [newRow(key.address, { failed: true })];
      await jobs.addresses.run();
      expect(store.snapshots).toEqual([]);
      expect(store.excepted.at(-1)).toEqual([key.address]);
      chain.mine(1);
      takeHead();
      await jobs.addresses.run();
      expect(store.snapshots.map(({ address }) => address)).toEqual([key.address]);
    });

    it('begins again shortly when the node does not have the new block yet, and logs it', async () => {
      const due = () => [newRow(key.address), newRow(others[0])];
      const waiting = (ms: number | null) => ({
        level: 'warn',
        message: 'evm block not at the node yet',
        fields: { network: 'Ethereum', retryMs: ms },
      });
      // Before the reads, and at the end, when what was read is confirmed.
      for (const early of [true, false]) {
        let missing = 2;
        const jobs = jobsWith((provider) => ({
          balances: (...args) => (early && missing > 0 ? down() : provider.balances(...args)),
          block: async (at) => {
            if (missing === 0) {
              return provider.block(at);
            }
            missing -= 1;
            store.rows = due();
            return null;
          },
        }));
        const before = store.snapshots.length;
        store.rows = due();
        await jobs.addresses.run();
        expect(store.snapshots.length - before).toBe(2);
        expect(jobs.state.waited).toEqual([100, 250]);
        expect(jobs.log.entries).toEqual([waiting(100), waiting(250)]);
      }
      const stored = store.snapshots.length;
      const jobs = jobsWith(() => ({
        ...outage(),
        block: async () => {
          store.rows = due();
          return null;
        },
      }));
      store.rows = due();
      await jobs.addresses.run();
      expect(store.snapshots).toHaveLength(stored);
      expect(store.failures).toEqual([]);
      expect(jobs.log.entries).toEqual([100, 250, 500, null].map(waiting));
    });

    it('waits with a real clock between the attempts', async () => {
      const { log } = jobsWith();
      const work = jest.fn().mockRejectedValueOnce(new EvmHeadMissing());
      const deps = { network: EVM_NETWORKS.Ethereum, isConfirmed: () => true, log };
      await untilStopped(deps as unknown as EvmAccountDependencies, work);
      expect(work).toHaveBeenCalledTimes(2);
    });

    it('stores what it has when the budget is used up, and holds it against no address', async () => {
      store.rows = [key.address, ...others].map((address) => newRow(address));
      const jobs = jobsWith((provider) => ({
        nonce: (address, blockHash) => (address === others[1] ? usedUp() : provider.nonce(address, blockHash)),
      }));
      await jobs.addresses.run();
      expect(store.snapshots.map(({ address }) => address)).toEqual([key.address, others[0]]);
      expect(store.failures).toEqual([]);
      expect(stops(jobs)).toBe(1);
      expect(jobs.log.entries).toEqual([]);
    });

    it('stores nothing read at a block that is not on the chain anymore', async () => {
      store.rows = [newRow(key.address)];
      const jobs = jobsWith((provider) => ({
        nonce: (...args) => {
          chain.reorg(1);
          return provider.nonce(...args);
        },
      }));
      await jobs.addresses.run();
      expect(store).toMatchObject({ snapshots: [], failures: [] });
      // The head job was faster and removed it.
      takeHead();
      store.holds = false;
      store.rows = [newRow(key.address)];
      await jobsWith().addresses.run();
      expect(store).toMatchObject({ snapshots: [], failures: [] });
    });

    describe('when a node answers from another chain than the one of the head', () => {
      const elsewhere: Hex = `0x${'ab'.repeat(32)}`;
      const payment = () => key.sign('Ethereum', { to: others[0], value: 1n, nonce: 0 });
      /** A known address something happened to in the block below the head. */
      const happened = (what: () => void): EvmDueAddress => {
        // The simulator gives a new address its last start payment in the next block.
        chain.seed(key.address);
        chain.mine(1);
        const row = knownRow(key.address);
        what();
        chain.mine(2);
        takeHead();
        store.rows = [row];
        return row;
      };
      const otherReceipt = (provider: EvmProvider): Partial<EvmProvider> => ({
        receipt: async (hash) => ({ ...(await provider.receipt(hash)), blockHash: elsewhere }),
      });
      /** The head is the same; the block below it is another one. */
      const otherBlock = (provider: EvmProvider): Partial<EvmProvider> => ({
        block: async (at) => {
          const block = await provider.block(at);
          return at === store.headBlock.height ? block : { ...block, hash: elsewhere };
        },
      });
      /** The next answer for the block of the head names another one: a node that has not followed a reorg yet. */
      let isHeadElsewhere = false;
      const cases: [string, () => void, (provider: EvmProvider) => Partial<EvmProvider>][] = [
        [
          'the time of a transfer',
          () => chain.deposit(key.address, FIRST, 3n),
          (provider) => ({ ...otherBlock(provider), blockTransactions: async () => null }),
        ],
        [
          'a transfer and its block alike, against the parent the head names',
          () => chain.deposit(key.address, FIRST, 3n),
          (provider) => ({
            ...otherBlock(provider),
            recentTokenTransfers: async (query) =>
              (await provider.recentTokenTransfers(query)).map((event) => ({ ...event, blockHash: elsewhere })),
          }),
        ],
        [
          'a transaction that is again in a block of the height of the head',
          () => {
            chain.submit(payment());
            store.lost = [decodeTransaction(payment()).hash];
            isHeadElsewhere = true;
          },
          // Receipt and block agree, so only the hash of the head itself tells that they are of another chain.
          (provider) => ({
            blockTransactions: async () => null,
            block: async (at) => {
              const block = await provider.block(at);
              const hash = isHeadElsewhere ? elsewhere : block.hash;
              isHeadElsewhere = false;
              return { ...block, hash };
            },
            receipt: async (hash) => ({
              ...(await provider.receipt(hash)),
              height: store.headBlock.height,
              blockHash: elsewhere,
            }),
          }),
        ],
        ['the receipt of what came in', () => chain.deposit(key.address, null, 3n), otherReceipt],
        ['the receipt of a payment', () => chain.submit(payment()), otherReceipt],
        [
          'the time of a transaction that is in a block again',
          () => {
            chain.submit(payment());
            store.lost = [decodeTransaction(payment()).hash];
          },
          (provider) => ({ ...otherBlock(provider), blockTransactions: async () => null }),
        ],
      ];

      it.each(cases)('stores nothing and fails no address for %s', async (_what, what, answers) => {
        const row = happened(what);
        const jobs = jobsWith(answers);
        await jobs.addresses.run();
        expect(store).toMatchObject({ snapshots: [], failures: [] });
        expect(jobs.log.entries).toEqual([]);
        store.rows = [row];
        await jobsWith().addresses.run();
        expect(store.snapshots).toHaveLength(1);
      });

      it('refuses a transfer whose block says the same while the parents of the head do not lead to it', async () => {
        const row = happened(() => chain.deposit(key.address, FIRST, 3n));
        const agreeing = (provider: EvmProvider): Partial<EvmProvider> => ({
          ...otherBlock(provider),
          recentTokenTransfers: async (query) =>
            (await provider.recentTokenTransfers(query)).map((event) => ({ ...event, blockHash: elsewhere })),
        });
        // The row of parents stops at the head: a node has no answer for the blocks below it, or one of another chain.
        for (const below of [async (): Promise<EvmBlockTransactions> => null, down]) {
          store.rows = [row];
          const jobs = jobsWith((provider) => ({
            ...agreeing(provider),
            blockTransactions: (at) => (at === store.headBlock.height ? provider.blockTransactions(at) : below()),
          }));
          await jobs.addresses.run();
          expect(store.snapshots).toEqual([]);
          const message = 'Ethereum: a block is not known to be on the chain of the head';
          expect(store.failures.splice(0)).toEqual([{ address: key.address, message }]);
        }
        store.rows = [row];
        await jobsWith().addresses.run();
        expect(store.snapshots).toHaveLength(1);
      });

      it.each(['balances', 'nonce', 'receipt'] as const)(
        'begins again when one does not have the block for the %s and another still has, and fails no address',
        async (read) => {
          const row = happened(() => chain.deposit(key.address, null, 3n));
          let refusals = 2;
          const answer = <T>(method: typeof read, asked: () => Promise<T>): Promise<T> => {
            if (method !== read || refusals === 0) {
              return asked();
            }
            refusals -= 1;
            store.rows = [row];
            return Promise.reject(new EvmBlockUnknown('Ethereum: error -32000'));
          };
          const jobs = jobsWith((provider) => ({
            balances: (...args) => answer('balances', () => provider.balances(...args)),
            nonce: (...args) => answer('nonce', () => provider.nonce(...args)),
            receipt: (...args) => answer('receipt', () => provider.receipt(...args)),
          }));
          await jobs.addresses.run();
          expect(jobs.state.waited).toEqual([100, 250]);
          expect(store.failures).toEqual([]);
          expect(store.snapshots).toHaveLength(1);
          // As long as they do not agree, the next head is the one that starts it again.
          refusals = Infinity;
          store.rows = [row];
          await jobs.addresses.run();
          expect(store.failures).toEqual([]);
          expect(store.snapshots).toHaveLength(1);
        },
      );
    });

    it('fails with an error of its own code', async () => {
      store.rows = [newRow(key.address)];
      const broken = jobsWith(() => ({ nonce: () => Promise.reject(new Error('a defect')) }));
      await expect(broken.addresses.run()).rejects.toThrow('a defect');
      expect(store.failures).toEqual([]);
    });

    it('takes no time from a block the provider does not have', async () => {
      const row = knownRow(key.address);
      chain.deposit(key.address, FIRST, 3n);
      chain.mine(2);
      const height = takeHead();
      store.rows = [row];
      await jobsWith((provider) => ({
        block: (at) => (at === height ? provider.block(at) : Promise.resolve(null)),
        blockTransactions: async () => null,
      })).addresses.run();
      expect(store.failures).toEqual([{ address: key.address, message: 'Ethereum: a block is missing' }]);
    });
  });

  describe('history', () => {
    const [A, B] = [1, 2].map((seed) => new TestKey(seed).address).sort();
    const scan = (fields: Partial<EvmHistoryScan> = {}): EvmHistoryScan => ({
      to: chain.height(),
      from: 0,
      first: true,
      contracts: [FIRST, SECOND],
      version: '1',
      ...fields,
    });
    const hash = (count: number): Hex => `0x${count.toString(16).padStart(64, '0')}`;
    /** Payments of the address in the index, newest first. */
    const sent = (address: Hex, count: number): EvmIndexedTransfer[] =>
      Array.from({ length: count }, (_value, at) => ({
        id: `sent-${at}`,
        hash: hash(at + 1),
        kind: 'native',
        contract: null,
        from: address,
        to: B,
        value: 1n,
        logIndex: null,
        height: 10_000 - at,
        time: new Date(0),
      })) as unknown as EvmIndexedTransfer[];
    const receiptOf = async (transaction: Hex): Promise<EvmReceipt> => ({
      hash: transaction,
      blockHash: hash(0),
      transfers: [],
      height: 10_001 - Number(BigInt(transaction)),
      from: A,
      to: B,
      success: true,
      fee: 2n,
      l1Fee: 0n,
      feeKnown: true,
    });
    const onlySent = (transfers: EvmIndexedTransfer[]) => async (query: IndexedTransferQuery) => ({
      transfers: query.kind === 'native' && query.direction === 'out' ? transfers : [],
      next: null as string | null,
    });

    it('reads the whole history of an address once', async () => {
      store.scans.set(A, scan());
      const jobs = jobsWith();
      await jobs.history.run();
      expect(store.scans.size).toBe(0);
      // Its end wakes the address job, which completes it.
      expect(jobs.state.read).toBe(1);
      expect(store.turns).toEqual([A]);
      expect(store.movements.map(({ kind }) => kind).sort()).toEqual(['internal', 'native', 'token']);
      const queries = started.simulator.requests.map(({ params }) => params[0] as { contractAddresses?: Hex[] });
      expect(queries).toHaveLength(4);
      expect(queries.filter(({ contractAddresses }) => contractAddresses)).toHaveLength(2);
    });

    it('reads new tokens alone after the first history, and nothing when there are none', async () => {
      store.scans.set(A, scan({ first: false, contracts: [SECOND] }));
      store.scans.set(B, scan({ first: false, contracts: [] }));
      await jobsWith().history.run();
      expect(store.scans.size).toBe(0);
      expect(started.simulator.requests).toHaveLength(2);
      for (const { params } of started.simulator.requests) {
        expect(params[0]).toMatchObject({ contractAddresses: [SECOND] });
      }
    });

    it('gives everybody the same number of requests, and goes on where it stopped', async () => {
      store.scans.set(A, scan({ to: 5_000 }));
      store.scans.set(B, scan({ to: 5_000 }));
      const asked = new Map<Hex, number[]>();
      const jobs = jobsWith(() => ({
        indexedTransfers: async ({ address, toHeight, page, direction, kind }) => {
          asked.set(address, [...(asked.get(address) ?? []), toHeight]);
          const at = Number(page ?? 0) + 1;
          const [transfer] = sent(B, 1);
          const height = toHeight - at;
          return {
            transfers: [{ ...transfer, id: `${direction}-${kind}-${height}`, from: `0x${'ee'.repeat(20)}`, height }],
            next: String(at),
          };
        },
      }));
      await jobs.history.run();
      expect(store.turns).toEqual([A, B]);
      expect([...asked.values()].map(({ length }) => length)).toEqual([REQUESTS_PER_TURN, REQUESTS_PER_TURN]);
      // Four streams take turns, so all are ten blocks further.
      const reached = 5_000 - REQUESTS_PER_TURN / 4;
      expect(store.scans.get(A).to).toBe(reached);
      expect(store.reached.slice(0, 10)).toEqual([...store.reached.slice(0, 10)].sort((a, b) => b - a));
      await jobs.history.run();
      expect(asked.get(A).slice(REQUESTS_PER_TURN)).toEqual(Array(REQUESTS_PER_TURN).fill(reached));
    });

    it('ends its turn when the history began anew meanwhile, at a page and at the end', async () => {
      store.isRestarted = true;
      const [transfer] = sent(B, 1);
      const pages = jest.fn(async ({ toHeight }: IndexedTransferQuery) => ({
        transfers: [{ ...transfer, from: `0x${'ee'.repeat(20)}` as Hex, height: toHeight - 1 }],
        next: 'more',
      }));
      for (const indexedTransfers of [pages, onlySent([])]) {
        store.scans.set(A, scan({ first: false, contracts: [FIRST] }));
        const jobs = jobsWith(() => ({ indexedTransfers }));
        await jobs.history.run();
        expect(store.scans.has(A)).toBe(true);
        expect(jobs.state.read).toBe(0);
      }
      // Both directions, then nothing more of the old scan.
      expect(pages).toHaveBeenCalledTimes(2);
      expect(store.reached).toEqual([]);
    });

    it('reads a bounded number of receipts per turn, and none twice', async () => {
      const count = RECEIPTS_PER_TURN + 30;
      store.scans.set(A, scan());
      const receipt = jest.fn(receiptOf);
      const jobs = jobsWith(() => ({ indexedTransfers: onlySent(sent(A, count)), receipt }));
      await jobs.history.run();
      expect(receipt).toHaveBeenCalledTimes(RECEIPTS_PER_TURN);
      expect(store.scans.has(A)).toBe(true);
      await jobs.history.run();
      expect(receipt).toHaveBeenCalledTimes(count);
      expect(store.scans.has(A)).toBe(false);
      expect(store.stored.size).toBe(count);
      expect(new Set(store.movements.map(({ id }) => id)).size).toBe(2 * count);
    });

    it('tells of every batch of transactions right after it is stored, whatever becomes of the next page', async () => {
      const [first, second] = [sent(A, 30), sent(A, 31).slice(30)];
      let answer: (page: { transfers: EvmIndexedTransfer[]; next: string | null }) => void;
      let fail: (error: Error) => void;
      store.scans.set(A, scan({ contracts: [] }));
      const jobs = jobsWith(() => ({
        receipt: receiptOf,
        indexedTransfers: async ({ direction, page }) => {
          if (direction === 'in') {
            return { transfers: [], next: null };
          }
          return page === null || page === undefined
            ? { transfers: first, next: 'second' }
            : new Promise((resolve, reject) => ([answer, fail] = [resolve, reject]));
        },
      }));
      const run = jobs.history.run();
      await pollUntil(() => answer !== undefined);
      // The scan stands at its second page. Both batches of the first one are told of, and the history has not ended.
      expect([store.stored.size, jobs.state.stored, jobs.state.read]).toEqual([30, 2, 0]);
      fail(new EvmProviderUnavailable('Ethereum: no answer'));
      await run;
      expect([jobs.state.stored, jobs.state.read]).toEqual([2, 0]);
      answer = undefined;
      const again = jobs.history.run();
      await pollUntil(() => answer !== undefined);
      answer({ transfers: second, next: null });
      await again;
      expect(store.stored.size).toBe(31);
      expect(jobs.state.read).toBe(1);
    });

    it('tells of nothing that is not stored, and of nothing without a transaction', async () => {
      store.scans.set(A, scan({ contracts: [] }));
      const incoming = sent(B, 3).map((transfer) => ({ ...transfer, to: A }));
      const jobs = jobsWith(() => ({
        indexedTransfers: async ({ direction }) => ({ transfers: direction === 'in' ? incoming : [], next: null }),
      }));
      await jobs.history.run();
      expect([store.movements.length, jobs.state.stored]).toEqual([3, 0]);
      store.holds = false;
      store.scans.set(A, scan({ contracts: [] }));
      const gone = jobsWith(() => ({ receipt: receiptOf, indexedTransfers: onlySent(sent(A, 3)) }));
      await gone.history.run();
      expect(gone.state.stored).toBe(0);
    });

    it('compares a gap that came up in the run with the head of its own turn', async () => {
      [A, B].forEach((address) => chain.seed(address));
      // Their last start payments are below the gap.
      chain.mine(2);
      const from = takeHead();
      store.scans.set(A, scan({ from }));
      let incoming: Hex;
      const jobs = jobsWith((provider) => ({
        indexedTransfers: async (query) => {
          if (query.address === A && incoming === undefined) {
            // While the turn of the first one is read, new blocks come, and the other one has a gap up to the newest.
            incoming = chain.deposit(B, null, 11n);
            chain.mine(3);
            takeHead();
            store.scans.set(B, scan({ from }));
          }
          const { transfers, next } = await provider.indexedTransfers(query);
          // A reorg took this one out, and the index still has it.
          const gone = transfers.map((transfer) => ({ ...transfer, id: 'gone', hash: hash(9) }));
          return { transfers: [...transfers, ...gone], next };
        },
      }));
      await jobs.history.run();
      expect(store.turns).toEqual([A, B]);
      expect(store.movements).toEqual([expect.objectContaining({ hash: incoming, amount: 11n })]);
      expect(store.scans.size).toBe(0);
    });

    it('leaves a history that goes above the head, as right after a reorg, to a later run', async () => {
      store.scans.set(A, scan({ to: chain.height() + 1 }));
      const jobs = jobsWith();
      await jobs.history.run();
      expect(methods()).toEqual([]);
      expect(store.scans.has(A)).toBe(true);
      chain.mine(1);
      takeHead();
      await jobs.history.run();
      expect(store.scans.has(A)).toBe(false);
    });

    it('stores of the newest blocks only what the receipts say there, and the fee of what reverted', async () => {
      const key = [1, 2].map((seed) => new TestKey(seed)).find(({ address }) => address === A);
      chain.seed(A);
      chain.mine(1);
      const token = chain.deposit(A, FIRST, 13n);
      const raw = key.sign('Ethereum', { to: B, value: 5n, nonce: 0 });
      chain.submit(raw);
      chain.mine(1);
      takeHead();
      const payment = decodeTransaction(raw).hash;
      store.scans.set(A, scan());
      const jobs = jobsWith((provider) => ({
        receipt: async (asked) => {
          const receipt = await provider.receipt(asked);
          return asked === payment
            ? { ...receipt, success: false }
            : { ...receipt, transfers: receipt.transfers.map((event) => ({ ...event, logIndex: event.logIndex + 1 })) };
        },
      }));
      await jobs.history.run();
      expect(store.scans.size).toBe(0);
      const of = (transaction: Hex) =>
        store.movements.filter((movement) => movement.hash === transaction).map(({ kind }) => kind);
      expect([of(token), of(payment)]).toEqual([[], ['fee']]);
      expect(store.stored.get(payment)).toMatchObject({ success: false });
    });

    it('waits with a page that needs too many receipts of the newest blocks until they are old', async () => {
      chain.seed(A);
      chain.mine(1);
      for (let count = 0; count <= RECEIPTS_PER_TURN; count += 1) {
        chain.deposit(A, null, 1n, { internal: true });
      }
      chain.mine(1);
      takeHead();
      store.scans.set(A, scan());
      const jobs = jobsWith();
      await jobs.history.run();
      expect(store.scans.has(A)).toBe(true);
      expect(store.movements).toEqual([]);
      expect(methods()).not.toContain('eth_getTransactionReceipt');
      chain.mine(MAX_READ_BLOCKS);
      takeHead();
      await jobs.history.run();
      expect(store.scans.has(A)).toBe(false);
      expect(store.movements.filter(({ amount }) => amount === 1n)).toHaveLength(RECEIPTS_PER_TURN + 1);
    });

    it('goes on with the next address when one cannot be read, and fails in an outage', async () => {
      store.scans.set(A, scan());
      store.scans.set(B, scan());
      const jobs = jobsWith((provider) => ({
        indexedTransfers: (query) => (query.address === A ? down() : provider.indexedTransfers(query)),
      }));
      await jobs.history.run();
      expect([...store.scans.keys()]).toEqual([A]);
      expect(jobs.log.messages('warn')).toEqual(['evm history not read']);
      await expect(jobsWith(outage).history.run()).rejects.toThrow('no answer');
      const broken = jobsWith(() => ({ indexedTransfers: () => Promise.reject(new Error('a defect')) }));
      await expect(broken.history.run()).rejects.toThrow('a defect');
    });

    it('stores no payment without the receipt of its block', async () => {
      store.scans.set(A, scan());
      for (const answer of [null, { ...(await receiptOf(hash(1))), height: 7 }]) {
        const jobs = jobsWith(() => ({ indexedTransfers: onlySent(sent(A, 1)), receipt: async () => answer }));
        await jobs.history.run();
        expect((jobs.log.entries[0].fields.error as Error).message).toBe(
          'Ethereum: the receipt of a transaction is missing',
        );
      }
      expect(store.movements).toEqual([]);
      expect(store.scans.has(A)).toBe(true);
    });

    it('ends quietly when a reorg removed its block', async () => {
      store.holds = false;
      store.scans.set(A, scan());
      const jobs = jobsWith();
      await jobs.history.run();
      expect(store.scans.has(A)).toBe(true);
      expect(jobs.log.entries).toEqual([]);
    });

    it('ends quietly when a reorg is why the provider refuses a read', async () => {
      store.scans.set(A, scan());
      const jobs = jobsWith(() => ({
        indexedTransfers: () => {
          chain.reorg(1);
          return down();
        },
      }));
      await jobs.history.run();
      expect(store.scans.has(A)).toBe(true);
      expect(jobs.log.entries).toEqual([]);
    });

    it('reads the blocks after a gap first, and also when the old histories have used up their share', async () => {
      const clock = { now: 0 };
      const budget = new ComputeBudget(
        () => clock.now,
        async (ms) => {
          clock.now += ms;
        },
      );
      const [gap, ...old] = Array.from({ length: 12 }, (_value, at) => new TestKey(at + 1).address)
        .sort()
        .reverse();
      old.forEach((address) => store.scans.set(address, scan()));
      const jobs = jobsWith(
        (provider) => ({
          indexedTransfers: async (query) => {
            const answer = await provider.indexedTransfers({ ...query, page: null });
            return query.fromHeight === 0 ? { ...answer, next: 'more' } : answer;
          },
        }),
        budget,
      );
      await jobs.history.run();
      expect(stops(jobs)).toBe(1);
      const before = store.turns.length;
      store.scans.set(gap, scan({ from: chain.height() - MAX_EVENT_BLOCKS }));
      await jobs.history.run();
      expect(clock.now).toBeLessThan(60_000);
      expect(store.turns[before]).toBe(gap);
      expect(store.scans.has(gap)).toBe(false);
      expect(store.scans.size).toBe(old.length);
      expect(jobs.state.read).toBe(1);
    });

    it('never takes the budget of a payment or of the balances, however many histories are read at once', async () => {
      const clock = { now: 0 };
      const budget = new ComputeBudget(
        () => clock.now,
        async (ms) => {
          clock.now += ms;
        },
      );
      const customers = Array.from({ length: 12 }, (_value, at) => new TestKey(at + 1).address).sort();
      customers.forEach((address) => store.scans.set(address, scan()));
      const endless = (provider: EvmProvider): Partial<EvmProvider> => ({
        indexedTransfers: async (query) => ({
          ...(await provider.indexedTransfers({ ...query, page: null })),
          next: 'more',
        }),
      });
      const jobs = jobsWith(endless, budget);
      store.rows = customers.map((address) => ({
        address,
        syncedHeight: null,
        explainedHeight: null,
        nonce: null,
        nonceHeight: null,
        historyDone: false,
        historyAt: null,
        indexDue: false,
        failed: false,
        mark: MARK,
      }));
      await Promise.all([jobs.history.run(), jobs.addresses.run(), jobs.history.run()]);
      const units = (method: string) => EVM_METHOD_COSTS[method as EvmMethod].units;
      const spent = started.simulator.requests.reduce((sum, { method }) => sum + units(method), 0);
      expect(clock.now).toBeLessThan(60_000);
      expect(spent).toBeLessThanOrEqual(UNITS_PER_MINUTE * 0.85);
      expect(store.snapshots).toHaveLength(customers.length);
      expect(stops(jobs)).toBeGreaterThan(0);
      const access = { kind: 'simulator', origin: started.origin } as const;
      const payment = createEvmProvider(EVM_NETWORKS.Ethereum, access, 'payment', budget);
      expect(await payment.nonce(A, store.headBlock.hash)).toBe(0);
      // A minute later it is the turn of those who were not served.
      const served = new Set(store.turns);
      expect(served.size).toBeLessThan(customers.length);
      const before = store.turns.length;
      clock.now += 60_000;
      await jobs.history.run();
      expect(served.has(store.turns[before])).toBe(false);
    });
  });
});
