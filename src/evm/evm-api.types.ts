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
  /**
   * One row per version: first those that are `queued` or `broadcast`, then those that ended in the last 7 days, each
   * newest first, together at most 50.
   */
  outgoing: EvmPayment[];
  /** True while a payment is `queued`: `prepare` refuses then. */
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

export type EvmPrepareRequest = {
  assetId: string;
  recipient: Hex;
  fee: EvmFeeChoice;
  allowOwnDestination?: boolean;
} & ({ amount: Amount } | { max: true });

/** What the payment does. Other features add members; a client refuses to sign a `type` it does not know. */
export type EvmAction = {
  type: 'transfer';
  assetId: string;
  recipient: Hex;
  /** Null while a `max` payment has no amount yet, and so for a speed-up of one in the native coin. */
  amount: Amount | null;
};

export const EVM_PAYMENT_STATES = [
  'estimating',
  'prepared',
  'refused',
  'queued',
  'broadcast',
  'confirmed',
  'rejected',
  'reverted',
  'replaced',
  'expired',
] as const;
export type EvmPaymentState = (typeof EVM_PAYMENT_STATES)[number];

export type EvmPaymentRefusal =
  | { code: 'WouldRevert' }
  | {
      code: 'InsufficientFunds' | 'InsufficientFundsForFee';
      assetId: string;
      required: Amount;
      available: Amount;
      missing: Amount;
    };

/** The unsigned transaction. The access list is always empty. */
export type EvmUnsignedTransaction = EvmGasPrice & {
  chainId: number;
  nonce: number;
  to: Hex;
  value: Amount;
  data: Hex;
  gasLimit: Amount;
};

/** `reason` is the error code the route would answer; it is there exactly when `possible` is false. */
export type EvmPossible = { possible: true } | { possible: false; reason: string };

export type EvmPayment = {
  prepareId: string;
  network: EvmNetworkId;
  /** The address the nonce was read for and that has to sign, as `evm_prepared_payment` stores it. */
  from: Hex;
  state: EvmPaymentState;
  kind: 'payment' | 'speedUp' | 'cancel';
  /** For a `speedUp` and a `cancel`, the `prepareId` of the payment itself, its first version. */
  replaces: string | null;
  /**
   * For a `speedUp` and a `cancel` while `signing` is there: the signed transactions of all versions so far, from the
   * payment itself to the newest. Else empty.
   */
  versionTransactions: Hex[];
  /**
   * For a `speedUp` and a `cancel`, the action of the payment they replace; a `speedUp` of `max` of the native coin has
   * an amount of its own, which is never higher.
   */
  action: EvmAction;
  /** `signing` is there exactly while the state is `prepared`. */
  signing: { transaction: EvmUnsignedTransaction; signingHash: Hex } | null;
  /** In the native coin. `l1DataFee` is an estimate within `ceiling`. Null while it is not known. */
  fee: { assetId: string; ceiling: Amount; l1DataFee: Amount } | null;
  speedUp: EvmPossible;
  cancel: EvmPossible;
  /** Only while `refused`. */
  refusal: EvmPaymentRefusal | null;
  /** Until when it can be submitted. */
  expiresAt: string;
  hash: Hex | null;
  confirmations: number;
  /**
   * Only on a payment that pays an OpenCryptoPay payment, and on the cancellation that takes it back: that payment
   * (README.md, "OpenCryptoPay"). Absent for every other one.
   */
  openCryptoPayId?: string;
};

/** The answer of `confirm/begin`; `kind` tells the two forms apart. */
export type EvmConfirmationBegin = {
  /** base64url of 64 bytes: 32 random ones, then the digest of docs/evm-foundation.md, section 9. */
  challenge: string;
  /** Goes into `confirmation.challengeId` of the submit. */
  challengeId: string;
  prepareId: string;
} & (
  | {
      /** The WebAuthn request options for the active passkeys of the account; `challenge` belongs to them. */
      kind: 'passkey';
      rpId?: string;
      timeout?: number;
      userVerification?: string;
      allowCredentials?: object[];
    }
  | {
      /** An e-mail account. */
      kind: 'password';
      /** How the confirmation key is derived, as in the answer of Bitcoin. */
      keyParameters?: object;
    }
);

export type EvmSubmitRequest = {
  prepareId: string;
  /** The signed transaction; without it the answer is the outcome of an earlier submit. */
  transaction?: Hex;
  /** As in the submit of Bitcoin. */
  confirmation?: unknown;
};
