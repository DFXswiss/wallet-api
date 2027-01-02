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

/**
 * An estimate of what a transaction costs: this gas at its highest price, and the L1 data fee with 25 % on top. No
 * upper bound: the L1 data fee moves until the payment is mined, and on Arbitrum the L1 part is gas of the transaction
 * itself, so a limit of 21,000 does not hold it.
 */
export function feeCeiling(gasLimit: bigint, highestGasPrice: bigint, l1DataFee: bigint): bigint {
  return gasLimit * highestGasPrice + l1FeeCeiling(l1DataFee);
}

/** The gas limit of a payment: the estimate, with 20 % on top unless it is that of a plain transfer. */
export function gasLimitOf(estimate: bigint): bigint {
  return estimate === TRANSFER_GAS ? estimate : (estimate * 120n + 99n) / 100n;
}

/** The price per gas of a payment: the highest one (the gas price of a legacy network), and the priority fee. */
export type EvmPrice = { maxFee: bigint; priorityFee: bigint | null };

export function paymentPrice(network: EvmNetwork, fees: EvmStoredFees, choice: EvmFeeChoice): EvmPrice {
  const { price, highest } = gasPrice(network, fees, choice);
  return { maxFee: highest, priorityFee: price.type === 'legacy' ? null : BigInt(price.maxPriorityFeePerGas) };
}

/**
 * The price of the next version of a payment: both fees at least 12.5 % above those of the version before, because a
 * node takes no replacement below 10 %, and not below the current price of `fast` and of the choice. Each rises by at
 * least one wei: a percentage of a tip of zero is zero, and a node refuses a replacement whose tip stays the same.
 */
export function replacementPrice(
  network: EvmNetwork,
  fees: EvmStoredFees,
  choice: EvmFeeChoice,
  before: EvmPrice,
): EvmPrice {
  const raised = (fee: bigint) => (fee === 0n ? 1n : (fee * 1_125n + 999n) / 1_000n);
  const highest = (...values: bigint[]) => values.reduce((one, other) => (one > other ? one : other));
  const now = (['fast', choice] as const).map((at) => paymentPrice(network, fees, at));
  return {
    maxFee: highest(raised(before.maxFee), ...now.map(({ maxFee }) => maxFee)),
    priorityFee:
      before.priorityFee === null
        ? null
        : highest(raised(before.priorityFee), ...now.map(({ priorityFee }) => priorityFee as bigint)),
  };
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
