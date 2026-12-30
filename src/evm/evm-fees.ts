import type { EvmFeeChoice, EvmFees, EvmGasPrice } from './evm-api.types';
import type { EvmNetwork } from './evm-networks';

/** The stored fees of a network (`evm_fee`), in wei; the rates of a legacy network are its gas prices. */
export type EvmStoredFees = Record<EvmFeeChoice, bigint> & {
  baseFee: bigint;
  /** The L1 data fee of a native transfer; 0n where the network charges none. */
  transferL1Fee: bigint;
  syncedAt: Date;
};

/** The gas of a native transfer to an address without code. */
export const TRANSFER_GAS = 21_000n;

/** The L1 data fee with 25 % on top, rounded up: it is an estimate, and it moves until the payment is mined. */
export function l1FeeCeiling(l1DataFee: bigint): bigint {
  return (l1DataFee * 125n + 99n) / 100n;
}

/** The most a transaction can cost: the gas at its highest price and the L1 data fee. */
export function feeCeiling(gasLimit: bigint, highestGasPrice: bigint, l1DataFee: bigint): bigint {
  return gasLimit * highestGasPrice + l1FeeCeiling(l1DataFee);
}

/** The gas price of a choice, as docs/evm-foundation.md, section 9, "Fees", says. */
function gasPrice(
  network: EvmNetwork,
  fees: EvmStoredFees,
  choice: EvmFeeChoice,
): { price: EvmGasPrice; highest: bigint } {
  if (network.transactionType === 'legacy') {
    return { price: { type: 'legacy', gasPrice: fees[choice].toString() }, highest: fees[choice] };
  }
  const priority = fees[choice] > network.minPriorityFee ? fees[choice] : network.minPriorityFee;
  const highest = 2n * fees.baseFee + priority;
  return {
    price: { type: 'eip1559', maxFeePerGas: highest.toString(), maxPriorityFeePerGas: priority.toString() },
    highest,
  };
}

/** The answer of `GET fees`. */
export function evmFees(network: EvmNetwork, fees: EvmStoredFees): EvmFees {
  const of = (choice: EvmFeeChoice) => {
    const { price, highest } = gasPrice(network, fees, choice);
    return { ...price, transferCost: feeCeiling(TRANSFER_GAS, highest, fees.transferL1Fee).toString() };
  };
  return { slow: of('slow'), normal: of('normal'), fast: of('fast'), syncedAt: fees.syncedAt.toISOString() };
}
