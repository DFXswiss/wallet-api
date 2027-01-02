import type { TransferEvent } from '../../evm/evm-abi';
import type { Hex } from '../../evm/evm-hex';

/**
 * What the sync service asks of an RPC provider (docs/evm-foundation.md, section 4). Everything else in `src/sync/evm/`
 * uses this interface; no type of a provider leaves its implementation. Amounts are in the smallest unit; addresses and
 * hashes are lower-case hex.
 *
 * Whatever is no definite answer (no connection, a timeout, a limit, an error the code does not know, a malformed
 * answer) is thrown as `EvmProviderUnavailable` and never read as a result.
 */
export interface EvmProvider {
  chainId(): Promise<bigint>;
  /** The newest block, or the block of a height; null when the chain has none there. */
  block(height: 'latest' | number): Promise<EvmBlock | null>;
  /** The block of a height with the hash of the one below it; null when the chain has none there. */
  header(height: number): Promise<{ hash: Hex; parentHash: Hex } | null>;
  /**
   * The transactions of the block of a height, with what each one sends; null when the chain has none there. The block
   * does not say which of them reverted, and not what a contract moved inside a call.
   */
  blockTransactions(height: number): Promise<EvmBlockTransactions | null>;
  /**
   * The hash of the block of this height, from the state after the block of this hash, which is at most
   * {@link ANCESTOR_BLOCKS} above it. The chain itself keeps these, so the answer is an ancestor of that very block,
   * whatever chain the node is on now; one it does not keep is no answer.
   */
  ancestor(blockHash: Hex, height: number): Promise<Hex>;
  /**
   * Who used this nonce of the address in the block of a height; null when the chain has none there. `user` is the
   * transaction the address sent with it, or else the one with its authorization of that nonce (EIP-7702). The whole
   * block is read for that, and the authorizations a page at a time: `next` is where the next one begins, null once
   * there is none left. Only a list that is proven to be complete is an answer: each transaction names this block and its
   * place in it, the places have no gap, and there are as many as the node counts for the hash of the block when it is
   * asked for that alone.
   */
  nonceUser(height: number, address: Hex, nonce: number, skip?: number): Promise<EvmNonceRead | null>;
  /**
   * One subscription to the new blocks of the chain, also to those that replace others in a reorg. Answers how to end
   * it. It does not connect again by itself: `EvmHeadSubscription` does.
   */
  subscribeHeads(listener: EvmHeadListener): () => void;
  fees(): Promise<EvmFeeData>;
  /**
   * Native and token balances of many addresses at the block of this hash. Once a reorg has replaced the block there is
   * no answer (`EvmBlockUnknown`), so values read at one hash always belong together.
   */
  balances(addresses: readonly Hex[], tokens: readonly Hex[], blockHash: Hex): Promise<EvmBalances>;
  /**
   * The next nonce of an address after the block of this hash: how many transactions it had sent, and how many
   * authorizations of its own had been carried out (EIP-7702).
   */
  nonce(address: Hex, blockHash: Hex): Promise<number>;
  /** Transfer events of the named contracts from or to the addresses, in a short range at the head of the chain. */
  recentTokenTransfers(query: RecentTransferQuery): Promise<EvmTokenTransfer[]>;
  /** Every address the events of these contracts name in the block of this hash, and maybe words that only look like one. */
  eventAddresses(contracts: readonly Hex[], blockHash: Hex): Promise<Hex[]>;
  /** Transfers of one address from the provider's index, for any range, newest first, in pages. */
  indexedTransfers(query: IndexedTransferQuery): Promise<{ transfers: EvmIndexedTransfer[]; next: string | null }>;
  /** A transaction the node knows, in a block or waiting for one; null when it knows none. */
  transaction(hash: Hex): Promise<EvmTransactionState | null>;
  /** Null while the transaction is in no block. */
  receipt(hash: Hex): Promise<EvmReceipt | null>;
  /** Gas of the transaction; a revert and missing funds are answers, not errors. */
  estimateGas(call: EvmCall): Promise<{ gas: bigint } | { refused: 'reverted' | 'insufficientFunds' }>;
  /**
   * A read of a contract at this block (`EvmBlockUnknown` when the node does not have it), or at the newest one, which
   * is asked for first.
   */
  read(contract: Hex, data: Hex, at?: EvmBlock): Promise<{ result: Hex; block: EvmBlock }>;
  /**
   * Fee of the L1 data of an unsigned transaction of this size; 0n where the network charges none. At the block of this
   * hash (`EvmBlockUnknown` when the node does not have it), or at the newest one the node knows.
   */
  l1DataFee(unsignedBytes: number, gas: bigint, blockHash?: Hex): Promise<bigint>;
  /**
   * `known` when the node has it already; `refused` only for an answer to this very request that is one of the closed list
   * of definite refusals (`evm-send-refusals.ts`). The wait for the
   * budget can be long, so `mayGo` is asked after it and right before the request: `withheld` when it says no, or when
   * the request did not start soon after its yes, and nothing was sent then. Whatever is thrown after its yes, also
   * `EvmBudgetUsedUp`, can be about bytes that reached a node.
   */
  broadcast(raw: Hex, mayGo?: () => Promise<boolean>): Promise<EvmBroadcastAnswer | 'withheld'>;
}

export type EvmBroadcastAnswer = 'accepted' | 'known' | { refused: EvmRefusal };

/** No definite answer of the provider. The text names the network and the request, never a key or an address. */
export class EvmProviderUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvmProviderUnavailable';
  }
}

/**
 * The asked node does not have the block of this hash on its chain: a reorg replaced it, or the node is a moment ahead of
 * or behind the one that told of it. It says something about the block and nothing about what was asked.
 */
export class EvmBlockUnknown extends EvmProviderUnavailable {
  constructor(message: string) {
    super(message);
    this.name = 'EvmBlockUnknown';
  }
}

/** The request budget is used up, or the provider asked to wait: no failure of what was asked, only too early. */
export class EvmBudgetUsedUp extends EvmProviderUnavailable {
  constructor(message: string) {
    super(message);
    this.name = 'EvmBudgetUsedUp';
  }
}

export type EvmBlock = {
  height: number;
  hash: Hex;
  time: Date;
  /** The block below it, as the provider named it; absent for a head that was read from the database. */
  parentHash?: Hex;
};

/** How far below a block `ancestor` reaches: every network keeps the hashes of the 256 blocks below each one. */
export const ANCESTOR_BLOCKS = 250;

/**
 * One page of `nonceUser`: the block that was read with the hashes of all its transactions, the one of them that used the
 * nonce, and where the next page begins.
 */
export type EvmNonceRead = { hash: Hex; transactions: readonly Hex[]; user: Hex | null; next: number | null };

export type EvmBlockTransactions = {
  hash: Hex;
  parentHash: Hex;
  time: Date;
  /** It holds more authorizations than are read, so `authorities` lacks signers; absent when it names all of them. */
  hasMoreAuthorities?: true;
  transactions: {
    hash: Hex;
    from: Hex;
    /** Null for the creation of a contract. */
    to: Hex | null;
    nonce: number;
    value: bigint;
    /**
     * Who signed an authorization the transaction carries (EIP-7702); absent without one. The nonce of each of them can
     * have grown with this block, although somebody else sent the transaction: a node also takes an authorization in that
     * is not valid.
     */
    authorities?: readonly Hex[];
  }[];
};

/** What a subscription to the new blocks tells. Nothing is told after `onEnd`, nor once it was ended by its owner. */
export type EvmHeadListener = {
  /** The provider confirmed it: every block from now on is told. */
  onOpen(): void;
  onHead(head: EvmBlock): void;
  /** It is over, or never came to be. */
  onEnd(error: EvmProviderUnavailable): void;
};

/**
 * Base fee and the priority fees of the three choices, in wei per gas. On a network with legacy transactions the base
 * fee is 0n and the three are the whole gas price.
 */
export type EvmFeeData = {
  baseFee: bigint;
  slow: bigint;
  normal: bigint;
  fast: bigint;
  /** The newest block the node knew when it answered; null for `eth_gasPrice`, which names none. */
  height: number | null;
};

/** By address; a token that cannot be read (its contract reverts or answers nothing) is null. */
export type EvmBalances = ReadonlyMap<Hex, { native: bigint; tokens: ReadonlyMap<Hex, bigint | null> }>;

export type RecentTransferQuery = {
  contracts: readonly Hex[];
  addresses: readonly Hex[];
  fromHeight: number;
  toHeight: number;
};

export type EvmTransferEvent = TransferEvent & { logIndex: number };

export type EvmTokenTransfer = EvmTransferEvent & { hash: Hex; height: number; blockHash: Hex };

export type IndexedTransferQuery = {
  address: Hex;
  direction: 'in' | 'out';
  fromHeight: number;
  toHeight: number;
  /** `next` of the page before; null or absent for the first one. */
  page?: string | null;
} & ({ kind: 'native' } | { kind: 'token'; contracts: readonly Hex[] });

export type EvmIndexedTransfer = {
  /** The provider's id of the transfer, the same in every answer. */
  id: string;
  hash: Hex;
  kind: 'native' | 'internal' | 'token';
  from: Hex;
  /** Null for the creation of a contract. */
  to: Hex | null;
  /** The token contract; null for the native coin. */
  contract: Hex | null;
  value: bigint;
  /** The log of a token transfer; null for the native coin. */
  logIndex: number | null;
  height: number;
  time: Date;
};

export type EvmTransactionState = {
  hash: Hex;
  from: Hex;
  to: Hex | null;
  nonce: number;
  value: bigint;
  /** Null while it waits for a block. */
  height: number | null;
};

export type EvmReceipt = {
  hash: Hex;
  height: number;
  blockHash: Hex;
  from: Hex;
  /** Null for the creation of a contract. */
  to: Hex | null;
  success: boolean;
  /** Everything the sender paid beside the value, with the L1 part. */
  fee: bigint;
  /** The part of `fee` for the L1 data and the operator of an OP Stack chain; 0n elsewhere. */
  l1Fee: bigint;
  /**
   * False when the operator charged a fee whose amount no node says anymore: `fee` and `l1Fee` are then without it.
   */
  feeKnown: boolean;
  /** The ERC-20 `Transfer` events of the transaction; none when it reverted. */
  transfers: EvmTransferEvent[];
};

export type EvmCall = { from: Hex; to: Hex; value: bigint; data: Hex };

export type EvmRefusal = 'nonceTooLow' | 'underpriced' | 'insufficientFunds' | 'invalid';

/**
 * The proof that a token payment moved what it says: its receipt succeeded and holds the matching `Transfer` of the
 * registry contract. A successful receipt alone proves nothing, because a contract may return without a transfer.
 */
export function hasTransfer(receipt: EvmReceipt, expected: TransferEvent): boolean {
  return (
    receipt.success &&
    receipt.transfers.some(
      (event) =>
        event.contract === expected.contract &&
        event.from === expected.from &&
        event.to === expected.to &&
        event.value === expected.value,
    )
  );
}
