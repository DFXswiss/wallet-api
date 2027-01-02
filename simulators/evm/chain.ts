import { keccak256 } from '../../src/ens/keccak';
import {
  ARB_SYS,
  AbiReader,
  MULTICALL3,
  OP_GAS_PRICE_ORACLE,
  decodeAggregate3Calls,
  encodeAggregate3Results,
  encodeWord,
  selectorOf,
} from '../../src/evm/evm-abi';
import { Hex, bytesOf, hexOf } from '../../src/evm/evm-hex';
import type { EvmNetwork } from '../../src/evm/evm-networks';
import {
  ACCOUNT_VIEWS,
  CONTRACT_VIEWS,
  FAUCET,
  FAUCET_CONTRACT,
  NetworkProfile,
  PRICED_CONTRACTS,
  PROFILES,
  UNKNOWN_TOKEN,
} from './profiles';
import { DecodedTransaction, decodeTransaction } from './transaction';

/** An error a node answers. Code 3 is a revert. */
export class NodeError extends Error {
  constructor(
    message: string,
    readonly code = -32000,
  ) {
    super(message);
  }
}

/** The transaction was taken, but the connection breaks before the answer. */
export class LostAnswer extends Error {}

/** A deposit from L1 on Optimism and Base: it pays no fee there, and its receipt names none. */
export const DEPOSIT_TYPE = 0x7e;

/** A movement of the native coin (`contract` null) or of a token (then with a log). */
export type Movement = {
  kind: 'external' | 'internal' | 'erc20';
  contract: Hex | null;
  from: Hex;
  to: Hex;
  value: bigint;
  logIndex: number | null;
};

/** An authorization of a transaction of type 4 (EIP-7702), as a node answers it. */
export type AuthorizationEntry = Readonly<Record<'chainId' | 'address' | 'nonce' | 'yParity' | 'r' | 's', Hex>>;

export type MinedTransaction = {
  hash: Hex;
  type: 0 | 2 | 4 | typeof DEPOSIT_TYPE;
  /** Of a transaction of type 4: what one address signed, and whether it was valid and raised its nonce. */
  authorization?: { authority: Hex; entry: AuthorizationEntry; applied: boolean };
  /** The address whose delegated code created a contract in it, which raised its nonce. No node answers that. */
  creator?: Hex;
  from: Hex;
  to: Hex;
  nonce: number;
  value: bigint;
  height: number;
  success: boolean;
  gasUsed: bigint;
  gasPrice: bigint;
  l1Fee: bigint;
  operatorFee: bigint;
  movements: Movement[];
  /** The signed transaction, which a reorg puts back into the pool; null for a transfer of the faucet. */
  source: PendingTransaction | null;
};

export type PendingTransaction = DecodedTransaction & {
  /** The first block that may hold it. */
  readyAt: number;
  flow: Flow | null;
};

/**
 * What happens to a payment, chosen by a test or by the last three bytes of its recipient (docs/evm-foundation.md,
 * section 5).
 */
export type Flow =
  'stuck' | 'dropped' | 'refused' | 'reverted' | 'reorged' | 'noTransferEvent' | 'answerLost' | 'estimateReverts';

const FLOWS_BY_ENDING: Readonly<Record<string, Flow>> = {
  c0de01: 'stuck',
  c0de02: 'dropped',
  c0de03: 'refused',
  c0de04: 'reverted',
  c0de05: 'reorged',
  c0de06: 'noTransferEvent',
  c0de07: 'answerLost',
  c0de08: 'estimateReverts',
};

/** Everything a chain has to remember; the blocks themselves are computed. */
export type ChainState = {
  /** Each reorg changes the hash of every block from `from` on. */
  reorgs: { from: number; salt: number }[];
  mined: MinedTransaction[];
  pending: PendingTransaction[];
  /** Addresses that have had their start balance. */
  seeded: Hex[];
  faucetNonce: number;
  /** Payments whose flow has happened already: it happens once. */
  spentFlows: Hex[];
};

export const emptyState = (): ChainState => ({
  reorgs: [],
  mined: [],
  pending: [],
  seeded: [],
  faucetNonce: 0,
  spentFlows: [],
});

/** The first block of every simulated chain. */
const GENESIS = Date.UTC(2024, 0, 1);
const DAY = 86_400_000;
/** The newest blocks that are found by their hash: more than the depth of a confirmed block on every network. */
const HASHED_BLOCKS = 1_000;
/** Older blocks whose hash was answered, which are found by it too. */
const TOLD_HASHES = 20_000;
/** The blocks below one whose hashes a contract can read there. */
const KEPT_HASHES = 256;
const BLOCK_GAS_LIMIT = 30_000_000n;
const TRANSFER_GAS = 21_000n;
const TOKEN_TRANSFER_GAS = 52_000n;
const COIN = 10n ** 18n;
/** What the gas oracle of Optimism and Base adds to the unsigned size of a transaction. */
const SIGNATURE_BYTES = 68n;
const OPERATOR_FEE_SCALAR = 1_000n;
const OPERATOR_FEE_CONSTANT = 500_000n;
const ZERO: Hex = `0x${'0'.repeat(40)}`;

const SELECTORS = {
  transfer: selectorOf('transfer(address,uint256)'),
  transferFrom: selectorOf('transferFrom(address,address,uint256)'),
  balanceOf: selectorOf('balanceOf(address)'),
  decimals: selectorOf('decimals()'),
  price: selectorOf('price()'),
  aggregate3: selectorOf('aggregate3((address,bool,bytes)[])'),
  getEthBalance: selectorOf('getEthBalance(address)'),
  getBlockHash: selectorOf('getBlockHash(uint256)'),
  arbBlockHash: selectorOf('arbBlockHash(uint256)'),
  getL1FeeUpperBound: selectorOf('getL1FeeUpperBound(uint256)'),
  getOperatorFee: selectorOf('getOperatorFee(uint256)'),
};

/** `CONTRACT_VIEWS` by contract and calldata. */
const VIEWS: ReadonlyMap<string, (time: number) => bigint> = new Map(
  Object.entries(CONTRACT_VIEWS).flatMap(([contract, views]) =>
    Object.entries(views).map(([signature, view]) => [`${contract}:${selectorOf(signature)}`, view] as const),
  ),
);

/** `ACCOUNT_VIEWS` by contract and selector: what they answer is the same for every address. */
const OF_ACCOUNT: ReadonlyMap<string, (time: number) => readonly bigint[]> = new Map(
  Object.entries(ACCOUNT_VIEWS).flatMap(([contract, views]) =>
    Object.entries(views).map(([signature, view]) => [`${contract}:${selectorOf(signature)}`, view] as const),
  ),
);

const argument = (data: Hex): AbiReader => new AbiReader(bytesOf(data).subarray(4));

export type ChainBlock = { height: number; hash: Hex; parentHash: Hex; time: number };

/**
 * One simulated EVM chain (docs/evm-foundation.md, section 5). Its height follows a clock, so a block exists without
 * being stored: only transactions, reorgs and the pool are kept. A test stops the clock and mines by `mine`.
 */
export class SimulatedChain {
  readonly profile: NetworkProfile;
  private readonly now: () => number;
  private readonly contracts: Set<Hex>;
  /** The decimals of each token the registry lists, by contract. */
  private readonly tokens: Map<Hex, number>;
  /** The stopped clock of a test; null while the chain follows the real one. */
  private stoppedAt: number | null;
  /** Flows a test chose, by hash. */
  private readonly chosenFlows = new Map<Hex, Flow>();
  /** Who may move the tokens of whom, `<owner>:<spender>`; only a test allows it. */
  private readonly allowances = new Set<string>();
  /** A receipt is hidden until its block is this deep: a node whose receipts lag behind its nonces. */
  private receiptLag = 0;
  private readonly toldHashes = new Map<Hex, number>();
  private readonly listeners = new Set<(block: ChainBlock) => void>();
  /** The newest height the listeners were told of. */
  private told = 0;
  private clock: NodeJS.Timeout | undefined;

  constructor(
    readonly network: EvmNetwork,
    readonly state: ChainState,
    options: { manual?: boolean; now?: () => number } = {},
    /** Keeps the state over a restart; called before a listener is told of a block. */
    private readonly persist: () => void = () => undefined,
  ) {
    this.profile = PROFILES[network.id];
    this.now = options.now ?? Date.now;
    this.stoppedAt = options.manual ? this.now() : null;
    this.tokens = new Map(this.profile.tokens.map(({ contract, decimals }) => [contract, decimals]));
    this.contracts = new Set([
      MULTICALL3,
      UNKNOWN_TOKEN,
      FAUCET_CONTRACT,
      ...this.tokens.keys(),
      ...(network.l1DataFee ? [OP_GAS_PRICE_ORACLE] : []),
      ...(network.id === 'Arbitrum' ? [ARB_SYS] : []),
      ...(network.id === 'Ethereum'
        ? (Object.keys({ ...PRICED_CONTRACTS, ...CONTRACT_VIEWS, ...ACCOUNT_VIEWS }) as Hex[])
        : []),
    ]);
  }

  /** Puts a token of the registry on the chain; nobody holds any of it until a transfer says so. */
  addToken(contract: Hex, decimals: number): void {
    this.tokens.set(contract, decimals);
    this.contracts.add(contract);
  }

  /** The tokens of the registry on this chain. */
  tokenContracts(): Hex[] {
    return [...this.tokens.keys()];
  }

  // Commands of a test.

  /** Moves the stopped clock on by whole blocks. */
  mine(blocks = 1): void {
    for (let count = 0; count < blocks; count += 1) {
      this.stoppedAt += this.profile.blockMs;
      this.advance();
      this.tell();
    }
  }

  /** Replaces the newest `depth` blocks. Payments in them wait for a block again, or are gone with `drop`. */
  reorg(depth: number, options: { drop?: boolean } = {}): void {
    this.advance();
    this.reorgFrom(this.height() - depth + 1, options.drop === true);
    this.tell();
  }

  /** Forgets a waiting transaction, as a node with a full pool does. */
  forget(hash: Hex): void {
    this.state.pending = this.state.pending.filter((transaction) => transaction.hash !== hash);
  }

  choose(hash: Hex, flow: Flow): void {
    this.chosenFlows.set(hash, flow);
  }

  /** Lets the spender move every token of the owner with `transferFrom`. */
  allow(owner: Hex, spender: Hex): void {
    this.allowances.add(`${owner}:${spender}`);
  }

  lagReceipts(blocks: number): void {
    this.receiptLag = blocks;
  }

  /**
   * An incoming transfer from the faucet, in the next block or `ago` milliseconds back. On Optimism and Base it is a
   * deposit from L1.
   */
  deposit(to: Hex, contract: Hex | null, value: bigint, options: { ago?: number; internal?: boolean } = {}): Hex {
    const height =
      options.ago === undefined ? this.height() + 1 : this.heightAt(Math.max(GENESIS, this.time() - options.ago));
    const nonce = this.state.faucetNonce;
    this.state.faucetNonce += 1;
    const hash = hexOf(keccak256(Buffer.from(`${this.network.id}:faucet:${nonce}`)));
    const movements: Movement[] = [];
    if (contract !== null) {
      movements.push({ kind: 'erc20', contract, from: FAUCET, to, value, logIndex: this.nextLogIndex(height) });
    } else if (options.internal) {
      movements.push({ kind: 'internal', contract: null, from: FAUCET_CONTRACT, to, value, logIndex: null });
    } else {
      movements.push({ kind: 'external', contract: null, from: FAUCET, to, value, logIndex: null });
    }
    this.state.mined.push({
      hash,
      type: this.network.l1DataFee ? DEPOSIT_TYPE : 2,
      from: FAUCET,
      to: contract ?? (options.internal ? FAUCET_CONTRACT : to),
      nonce,
      value: contract === null && !options.internal ? value : 0n,
      height,
      success: true,
      gasUsed: contract === null ? TRANSFER_GAS : TOKEN_TRANSFER_GAS,
      gasPrice: this.network.l1DataFee ? 0n : this.baseFee(height) + this.profile.priorityFee,
      l1Fee: 0n,
      operatorFee: 0n,
      movements,
      source: null,
    });
    return hash;
  }

  /**
   * An authorization the address signed, in a transaction the faucet sends in the next block. It raises the nonce of the
   * address when it names the next one. The simulator does not look at the signature.
   */
  authorize(authority: Hex, entry: AuthorizationEntry): Hex {
    const applied = Number(entry.nonce) === this.nonce(authority, Infinity);
    const hash = this.deposit(authority, null, 0n);
    Object.assign(this.state.mined.at(-1), { type: 4, authorization: { authority, entry, applied } });
    return hash;
  }

  /**
   * A call of the faucet, with 1 wei, in the next block, in which the delegated code of this address creates a contract.
   * It raises the nonce of the address, and neither a transaction nor an authorization of that nonce exists.
   */
  createContract(creator: Hex): Hex {
    const hash = this.deposit(creator, null, 1n);
    Object.assign(this.state.mined.at(-1), { creator });
    return hash;
  }

  // What the RPC reads.

  /**
   * Tells every new block from now on, and after a reorg every block that replaced one; answers how to end it. A chain
   * that follows the clock looks at the time of each block for as long as somebody listens.
   */
  onBlock(listener: (block: ChainBlock) => void): () => void {
    if (this.listeners.size === 0) {
      this.told = this.height();
      this.tick();
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        clearTimeout(this.clock);
      }
    };
  }

  height(): number {
    return this.heightAt(this.time());
  }

  block(height: number): ChainBlock | null {
    if (height < 0 || height > this.height()) {
      return null;
    }
    return {
      height,
      hash: this.hashAt(height),
      parentHash: this.hashAt(height - 1),
      time: Math.floor((GENESIS + height * this.profile.blockMs) / 1000),
    };
  }

  /**
   * The height of a block on the chain now; undefined for a hash that a reorg replaced. Blocks are computed, not stored,
   * so it knows the newest ones, every one that holds a transaction, and those whose hash it answered.
   */
  heightOfHash(hash: Hex): number | undefined {
    const newest = this.height();
    const told = this.toldHashes.get(hash);
    if (told !== undefined) {
      return told <= newest && this.hashAt(told) === hash ? told : undefined;
    }
    const recent = Array.from({ length: Math.min(HASHED_BLOCKS, newest + 1) }, (_, index) => newest - index);
    const mined = this.minedUntil(newest).map(({ height }) => height);
    return [...recent, ...mined].find((height) => this.hashAt(height) === hash);
  }

  /** Moves between the lowest base fee and 30 % above it, a step every 10 blocks. */
  baseFee(height: number): bigint {
    const step = Math.floor(height / 10) % 60;
    return (this.profile.baseFee * BigInt(100 + Math.abs(step - 30))) / 100n;
  }

  /** The gas price of a network with legacy transactions. */
  gasPrice(): bigint {
    return this.baseFee(this.height()) + this.profile.priorityFee;
  }

  /** Priority fees at the percentiles; an empty block, one in seven, has none. */
  rewards(height: number, percentiles: readonly number[]): { used: number; fees: bigint[] } {
    const empty = height % 7 === 0;
    return {
      used: empty ? 0 : 0.5,
      fees: percentiles.map((percentile) => {
        const factor = percentile < 25 ? 1n : percentile < 75 ? 2n : 4n;
        return empty ? 0n : this.profile.priorityFee * factor;
      }),
    };
  }

  nonce(address: Hex, height = this.height()): number {
    const mined = this.minedUntil(height);
    const authorized = mined.filter(
      ({ authorization }) => authorization?.applied && authorization.authority === address,
    );
    const created = mined.filter(({ creator }) => creator === address);
    return mined.filter((transaction) => transaction.from === address).length + authorized.length + created.length;
  }

  balance(address: Hex, contract: Hex | null, height = this.height()): bigint {
    let balance = 0n;
    for (const transaction of this.minedUntil(height)) {
      if (contract === null && transaction.from === address) {
        balance -= feeOf(transaction);
      }
      for (const movement of transaction.movements) {
        if (movement.contract === contract) {
          balance +=
            (movement.to === address ? movement.value : 0n) - (movement.from === address ? movement.value : 0n);
        }
      }
    }
    return balance;
  }

  /** Mined transactions up to a height, in the order of the chain. */
  minedUntil(height: number): MinedTransaction[] {
    return this.state.mined
      .filter((transaction) => transaction.height <= height)
      .sort((a, b) => a.height - b.height || a.nonce - b.nonce);
  }

  mined(hash: Hex): MinedTransaction | undefined {
    return this.minedUntil(this.height()).find((transaction) => transaction.hash === hash);
  }

  receipt(hash: Hex): MinedTransaction | undefined {
    const transaction = this.mined(hash);
    return transaction && this.height() - transaction.height >= this.receiptLag ? transaction : undefined;
  }

  pending(hash: Hex): PendingTransaction | undefined {
    return this.state.pending.find((transaction) => transaction.hash === hash);
  }

  /** Runs a call without a transaction; a revert throws. An address without a contract answers nothing. */
  call(to: Hex, data: Hex, height: number): Hex {
    if (!this.contracts.has(to)) {
      return '0x';
    }
    const selector = data.slice(0, 10);
    if (to === MULTICALL3) {
      if (selector === SELECTORS.aggregate3) {
        return encodeAggregate3Results(
          decodeAggregate3Calls(data).map((inner) => {
            try {
              return { success: true, data: this.call(inner.target, inner.data, height) };
            } catch {
              return { success: false, data: '0x' };
            }
          }),
        );
      }
      if (selector === SELECTORS.getEthBalance) {
        const address = argument(data).address(0);
        this.seed(address);
        return encodeWord(this.balance(address, null, height));
      }
      if (selector === SELECTORS.getBlockHash) {
        // As `BLOCKHASH`: zero for a block that is not kept. On Arbitrum it is that of a block of Ethereum.
        const isL1 = this.network.id === 'Arbitrum';
        return (isL1 ? null : this.keptHash(Number(argument(data).uint(0)), height)) ?? encodeWord(0);
      }
    } else if (to === ARB_SYS) {
      const kept = this.keptHash(Number(argument(data).uint(0)), height);
      if (selector === SELECTORS.arbBlockHash && kept !== null) {
        return kept;
      }
    } else if (to === OP_GAS_PRICE_ORACLE) {
      if (selector === SELECTORS.getL1FeeUpperBound) {
        // As the contract: it is asked with the unsigned size and adds the signature.
        return encodeWord((this.l1Fee(argument(data).uint(0) + SIGNATURE_BYTES) * 130n) / 100n);
      }
      if (selector === SELECTORS.getOperatorFee) {
        return encodeWord(operatorFee(argument(data).uint(0)));
      }
    } else if (VIEWS.has(`${to}:${data}`)) {
      return encodeWord(VIEWS.get(`${to}:${data}`)(this.block(height).time));
    } else if (OF_ACCOUNT.has(`${to}:${selector}`)) {
      const words = OF_ACCOUNT.get(`${to}:${selector}`)(this.block(height).time);
      return `0x${words.map((word) => encodeWord(word).slice(2)).join('')}`;
    } else if (selector === SELECTORS.price && PRICED_CONTRACTS[to] !== undefined) {
      return encodeWord(PRICED_CONTRACTS[to]);
    } else if (selector === SELECTORS.decimals) {
      return encodeWord(this.tokens.get(to) ?? 18);
    } else if (selector === SELECTORS.balanceOf) {
      const address = argument(data).address(0);
      this.seed(address);
      return encodeWord(this.balance(address, to, height));
    }
    throw new NodeError('execution reverted', 3);
  }

  estimateGas(call: { from: Hex; to: Hex; value: bigint; data: Hex }): bigint {
    this.seed(call.from);
    if (call.value > this.balance(call.from, null)) {
      throw new NodeError('insufficient funds for transfer');
    }
    if (this.flowOf(call) === 'estimateReverts' || !this.succeeds(call)) {
      throw new NodeError('execution reverted', 3);
    }
    return this.gasOf(call);
  }

  /** Takes a signed transaction into the pool, or refuses it as a node does. */
  submit(raw: Hex): Hex {
    let transaction: DecodedTransaction;
    try {
      transaction = decodeTransaction(raw);
    } catch (error) {
      throw new NodeError((error as Error).message);
    }
    const { hash, from, nonce } = transaction;
    this.seed(from);
    if (transaction.chainId !== this.network.simulatedChainId) {
      throw new NodeError('invalid chain id for signer');
    }
    if (transaction.type !== (this.network.transactionType === 'legacy' ? 0 : 2)) {
      throw new NodeError('transaction type not supported');
    }
    if (nonce < this.nonce(from)) {
      throw new NodeError('nonce too low');
    }
    if (this.pending(hash)) {
      throw new NodeError('already known');
    }
    const replaced = this.state.pending.find((other) => other.from === from && other.nonce === nonce);
    this.checkFees(transaction, replaced);
    const flow = this.state.spentFlows.includes(hash) ? null : (this.chosenFlows.get(hash) ?? this.flowOf(transaction));
    if (flow === 'refused') {
      throw new NodeError('intrinsic gas too low');
    }
    this.state.pending = this.state.pending.filter((other) => other !== replaced);
    this.state.pending.push({
      ...transaction,
      readyAt: this.height() + 1,
      // The replacement of a stuck payment has the same recipient, and is mined.
      flow: flow === 'stuck' && replaced ? null : flow,
    });
    if (flow === 'answerLost') {
      this.state.spentFlows.push(hash);
      throw new LostAnswer();
    }
    return hash;
  }

  /** Brings the pool up to the height of the clock. Called before every request. */
  advance(): void {
    const height = this.height();
    for (const { hash, height: minedAt, source } of [...this.state.mined]) {
      if (source?.flow === 'reorged' && !this.state.spentFlows.includes(hash) && height >= minedAt + 2) {
        this.state.spentFlows.push(hash);
        this.reorgFrom(minedAt, false);
      }
    }
    for (let moved = true; moved;) {
      moved = false;
      for (const transaction of [...this.state.pending]) {
        if (transaction.readyAt > height || transaction.flow === 'stuck') {
          continue;
        }
        if (transaction.flow === 'dropped') {
          this.state.spentFlows.push(transaction.hash);
          this.forget(transaction.hash);
          continue;
        }
        if (transaction.nonce === this.nonce(transaction.from, Infinity)) {
          this.include(transaction);
          moved = true;
        }
      }
    }
  }

  /** Gives an address its start balances the first time it is asked for. */
  seed(address: Hex): void {
    if (address === FAUCET || address === ZERO || this.contracts.has(address) || this.state.seeded.includes(address)) {
      return;
    }
    this.state.seeded.push(address);
    const [first, second] = this.profile.tokens;
    this.deposit(address, null, 2n * COIN, { ago: 730 * DAY });
    this.deposit(address, null, COIN / 100n, { ago: 365 * DAY, internal: true });
    this.deposit(address, first.contract, 250n * 10n ** BigInt(first.decimals), { ago: 30 * DAY });
    this.deposit(address, UNKNOWN_TOKEN, 1_000_000n * COIN, { ago: 30 * DAY });
    this.deposit(address, second.contract, 40n * 10n ** BigInt(second.decimals));
    this.deposit(address, UNKNOWN_TOKEN, 1_000_000n * COIN);
  }

  private tell(): void {
    // First: after a restart the chain must be the one that was told.
    this.persist();
    while (this.listeners.size > 0 && this.told < this.height()) {
      this.told += 1;
      const block = this.block(this.told);
      this.listeners.forEach((listener) => listener(block));
    }
  }

  private tick(): void {
    if (this.stoppedAt !== null) {
      return;
    }
    const { blockMs } = this.profile;
    this.clock = setTimeout(
      () => {
        this.advance();
        this.tell();
        this.tick();
      },
      blockMs - ((this.now() - GENESIS) % blockMs),
    ).unref();
  }

  private time(): number {
    return this.stoppedAt ?? this.now();
  }

  private heightAt(time: number): number {
    return Math.floor((time - GENESIS) / this.profile.blockMs);
  }

  private hashAt(height: number): Hex {
    const salt = this.state.reorgs.filter((reorg) => reorg.from <= height).length;
    return hexOf(keccak256(Buffer.from(`${this.network.id}:${height}:${salt}`)));
  }

  /** The hash of a block a contract can read in the state after the block `at`; null for one it does not keep. */
  private keptHash(height: number, at: number): Hex | null {
    if (height >= at || height < at - KEPT_HASHES || height < 0) {
      return null;
    }
    const hash = this.hashAt(height);
    this.toldHashes.set(hash, height);
    if (this.toldHashes.size > TOLD_HASHES) {
      this.toldHashes.delete(this.toldHashes.keys().next().value);
    }
    return hash;
  }

  private reorgFrom(from: number, drop: boolean): void {
    this.state.reorgs.push({ from, salt: this.state.reorgs.length + 1 });
    this.told = Math.min(this.told, from - 1);
    // A transfer of the faucet is in the new blocks at the same height, unless it is dropped.
    const removed = this.state.mined.filter(({ height, source }) => height >= from && (drop || source !== null));
    this.state.mined = this.state.mined.filter((transaction) => !removed.includes(transaction));
    if (!drop) {
      this.state.pending.push(...removed.map(({ source }) => ({ ...source, readyAt: this.height() + 1 })));
    }
  }

  private include(transaction: PendingTransaction): void {
    this.forget(transaction.hash);
    const { hash, type, from, to, nonce, value, gasLimit, maxFee, priorityFee, flow } = transaction;
    const height = Math.max(
      transaction.readyAt,
      ...this.state.mined.filter((other) => other.from === from).map((other) => other.height),
    );
    const enough = gasLimit >= this.gasOf(transaction);
    const success = enough && flow !== 'reverted' && this.succeeds(transaction);
    const gasUsed = enough ? this.gasOf(transaction) : gasLimit;
    const best = this.baseFee(height) + priorityFee;
    const token = this.tokenTransfer(transaction);
    const movements: Movement[] = [];
    if (success && value > 0n) {
      movements.push({ kind: 'external', contract: null, from, to, value, logIndex: null });
    }
    if (success && token && flow !== 'noTransferEvent') {
      const logIndex = this.nextLogIndex(height);
      const owner = token.owner ?? from;
      movements.push({ kind: 'erc20', contract: to, from: owner, to: token.to, value: token.value, logIndex });
    }
    this.state.mined.push({
      hash,
      type,
      from,
      to,
      nonce,
      value,
      height,
      success,
      gasUsed,
      gasPrice: best < maxFee ? best : maxFee,
      l1Fee: this.l1Fee(transaction.size),
      operatorFee: this.network.l1DataFee ? operatorFee(gasUsed) : 0n,
      movements,
      source: transaction,
    });
  }

  /** The index of a log is unique in its block, not in its transaction. */
  private nextLogIndex(height: number): number {
    const logs = this.state.mined
      .filter((transaction) => transaction.height === height)
      .flatMap((transaction) => transaction.movements.map((movement) => movement.logIndex ?? -1));
    return Math.max(-1, ...logs) + 1;
  }

  private checkFees(transaction: DecodedTransaction, replaced: PendingTransaction | undefined): void {
    const { maxFee, priorityFee, gasLimit, value, from, size } = transaction;
    if (priorityFee > maxFee) {
      throw new NodeError('max priority fee per gas higher than max fee per gas');
    }
    if (gasLimit < TRANSFER_GAS) {
      throw new NodeError('intrinsic gas too low');
    }
    if (gasLimit > BLOCK_GAS_LIMIT) {
      throw new NodeError('exceeds block gas limit');
    }
    if (maxFee < this.baseFee(this.height())) {
      throw new NodeError('max fee per gas less than block base fee');
    }
    if (transaction.type === 0 && maxFee < this.gasPrice()) {
      throw new NodeError('transaction underpriced');
    }
    if (replaced && (maxFee * 100n < replaced.maxFee * 110n || priorityFee * 100n < replaced.priorityFee * 110n)) {
      throw new NodeError('replacement transaction underpriced');
    }
    if (value + gasLimit * maxFee + this.l1Fee(size) > this.balance(from, null)) {
      throw new NodeError('insufficient funds for gas * price + value');
    }
  }

  private l1Fee(bytes: number | bigint): bigint {
    return this.profile.l1FeePerByte * BigInt(bytes);
  }

  private isToken(contract: Hex): boolean {
    return contract === UNKNOWN_TOKEN || this.tokens.has(contract);
  }

  /** `owner` is null when the sender moves tokens of its own. */
  private tokenTransfer(call: { to: Hex; data: Hex }): { owner: Hex | null; to: Hex; value: bigint } | null {
    const selector = call.data.slice(0, 10);
    if (!this.isToken(call.to) || (selector !== SELECTORS.transfer && selector !== SELECTORS.transferFrom)) {
      return null;
    }
    const reader = argument(call.data);
    return selector === SELECTORS.transfer
      ? { owner: null, to: reader.address(0), value: reader.uint(32) }
      : { owner: reader.address(0), to: reader.address(32), value: reader.uint(64) };
  }

  /** Whether the call moves what it says: enough tokens, or no contract that would refuse it. */
  private succeeds(call: { from: Hex; to: Hex; data: Hex }): boolean {
    const token = this.tokenTransfer(call);
    if (!token) {
      return !this.contracts.has(call.to);
    }
    const owner = token.owner ?? call.from;
    const allowed = token.owner === null || this.allowances.has(`${owner}:${call.from}`);
    return allowed && token.value <= this.balance(owner, call.to);
  }

  private gasOf(call: { to: Hex; data: Hex }): bigint {
    return this.tokenTransfer(call) ? TOKEN_TRANSFER_GAS : TRANSFER_GAS + 16n * BigInt((call.data.length - 2) / 2);
  }

  private flowOf(call: { to: Hex; data: Hex }): Flow | null {
    const recipient = this.tokenTransfer(call)?.to ?? call.to;
    return FLOWS_BY_ENDING[recipient.slice(-6)] ?? null;
  }
}

const operatorFee = (gas: bigint): bigint => gas * OPERATOR_FEE_SCALAR + OPERATOR_FEE_CONSTANT;

export const OPERATOR_FEE_FIELDS = { scalar: OPERATOR_FEE_SCALAR, constant: OPERATOR_FEE_CONSTANT };

export const feeOf = (transaction: MinedTransaction): bigint =>
  transaction.gasUsed * transaction.gasPrice + transaction.l1Fee + transaction.operatorFee;
