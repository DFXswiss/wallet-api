// The answers of the EVM routes (docs/evm-foundation.md, section 10, "Types"); the client library has the same types.

/** A whole number in the smallest unit of the asset, decimal. */
export type Amount = string;

export const EVM_FEE_CHOICES = ['slow', 'normal', 'fast'] as const;
export type EvmFeeChoice = (typeof EVM_FEE_CHOICES)[number];

export type EvmGasPrice =
  { type: 'eip1559'; maxFeePerGas: Amount; maxPriorityFeePerGas: Amount } | { type: 'legacy'; gasPrice: Amount };

/** `transferCost`: the fee ceiling of a native transfer at this price, in the native coin. */
export type EvmFees = Record<EvmFeeChoice, EvmGasPrice & { transferCost: Amount }> & { syncedAt: string };
