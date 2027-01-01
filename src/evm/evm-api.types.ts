import type { Hex } from './evm-hex';
import type { EvmNetworkId } from './evm-networks';

// The answers of the EVM routes (docs/evm-foundation.md, section 10, "Types"); the client library has the same types.

/** A whole number in the smallest unit of the asset, decimal. */
export type Amount = string;

export type EvmAccount = {
  network: EvmNetworkId;
  /** With the EIP-55 checksum, like every address in an answer. */
  address: Hex;
  chainId: number;
  syncedAt: string | null;
  /** False while the first sync, the old history, a token balance or an unexplained difference is open. */
  complete: boolean;
  /** True while a comparison with the chain the user asked for has not ended. */
  refreshing: boolean;
  balances: { assetId: string; amount: Amount }[];
  /** The payments of the account. Empty as long as the service has no route that sends. */
  outgoing: never[];
  /** True while a payment is `queued`. */
  unresolved: boolean;
};

export const EVM_TRANSACTION_KINDS = ['native', 'internal', 'token', 'fee', 'adjustment'] as const;
export type EvmTransactionKind = (typeof EVM_TRANSACTION_KINDS)[number];

export type EvmTransactionEntry = {
  id: string;
  /** Null only for an `adjustment`. */
  hash: Hex | null;
  kind: EvmTransactionKind;
  assetId: string;
  /** Signed: negative for what left the address. */
  amount: Amount;
  counterparty: Hex | null;
  /**
   * The whole fee the address paid for the transaction, in the native coin; null when another address paid it, and when
   * a part of it is not known.
   */
  fee: Amount | null;
  /** False when the address paid and a part is not known: the `amount` of the entry of kind `fee` is the known part. */
  feeKnown: boolean;
  time: string;
  confirmations: number;
  success: boolean;
};

export type EvmTransactionPage = {
  entries: EvmTransactionEntry[];
  nextCursor: string | null;
  syncedAt: string | null;
  complete: boolean;
  refreshing: boolean;
};

export const EVM_FEE_CHOICES = ['slow', 'normal', 'fast'] as const;
export type EvmFeeChoice = (typeof EVM_FEE_CHOICES)[number];

export type EvmGasPrice =
  { type: 'eip1559'; maxFeePerGas: Amount; maxPriorityFeePerGas: Amount } | { type: 'legacy'; gasPrice: Amount };

/**
 * `transferCost`: an estimate of a plain transfer of the native coin to an address without code at this price, in the
 * native coin; no upper bound (`feeCeiling`).
 */
export type EvmFees = Record<EvmFeeChoice, EvmGasPrice & { transferCost: Amount }> & { syncedAt: string };
