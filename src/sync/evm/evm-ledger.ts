import type { TransferEvent } from '../../evm/evm-abi';
import type { Hex } from '../../evm/evm-hex';
import type { EvmBlock, EvmIndexedTransfer } from './evm-provider';

// The ledger of an address (docs/evm-foundation.md, section 8), as pure functions: what a transfer of the chain is for
// the address, and what the ledger does not explain.

/** The assets of one network, from the registry alone. */
export type EvmRegistry = {
  /** The registry id of the native coin. */
  native: string;
  /** The registry id of a token by its contract, in lower case. */
  tokens: ReadonlyMap<Hex, string>;
  /** Moves forward with every change of the registry; text, so no digit of the time is lost. */
  version: string;
};

export type EvmMovement = {
  /** The same from every source, so a transfer is stored once. */
  id: string;
  /** Null only for an adjustment. */
  hash: Hex | null;
  assetId: string;
  kind: 'native' | 'internal' | 'token' | 'fee' | 'adjustment';
  /** Negative for what left the address. */
  amount: bigint;
  counterparty: Hex | null;
  height: number;
  time: Date;
};

export type EvmStoredTransaction = {
  hash: Hex;
  height: number;
  time: Date;
  from: Hex;
  to: Hex | null;
  success: boolean;
  fee: bigint;
  l1Fee: bigint;
  /** False when `fee` lacks a part nobody can name anymore; the balance then shows it as a difference. */
  feeKnown: boolean;
};

/** Part of a balance the ledger does not account for, and the block it was first seen at. */
export type EvmDifference = { amount: bigint; height: number; since: Date };

export type EvmAdjustment = { id: string; assetId: string; amount: bigint; height: number };

/** A difference becomes an adjustment when it is the same after this time: the index can lag behind the head. */
export const ADJUST_AFTER_MS = 10 * 60_000;

function sides(address: Hex, from: Hex, to: Hex | null, value: bigint): Pick<EvmMovement, 'amount' | 'counterparty'> {
  return {
    amount: (to === address ? value : 0n) - (from === address ? value : 0n),
    counterparty: from === address ? to : from,
  };
}

/**
 * A `Transfer` event as a movement of the address; null for a contract that is not in the registry, and for a transfer
 * of nothing, which anybody can send in the name of anybody.
 */
export function tokenMovement(
  address: Hex,
  event: TransferEvent & { hash: Hex; logIndex: number; height: number },
  time: Date,
  registry: EvmRegistry,
): EvmMovement | null {
  const assetId = registry.tokens.get(event.contract);
  if (assetId === undefined || event.value === 0n) {
    return null;
  }
  const { hash, logIndex, height } = event;
  const id = `${hash}:log:${logIndex}`;
  return { id, hash, assetId, kind: 'token', ...sides(address, event.from, event.to, event.value), height, time };
}

/**
 * What a transaction itself sends of the native coin, as a movement of the address; null for one that sends nothing. A
 * transaction has one such transfer at most, so its hash names it, also where the provider's index gives it another id.
 */
export function nativeMovement(
  address: Hex,
  {
    hash,
    from,
    to,
    value,
    height,
    time,
  }: Pick<EvmIndexedTransfer, 'hash' | 'from' | 'to' | 'value' | 'height' | 'time'>,
  registry: EvmRegistry,
): EvmMovement | null {
  const id = `${hash}:external`;
  return value === 0n
    ? null
    : { id, hash, assetId: registry.native, kind: 'native', ...sides(address, from, to, value), height, time };
}

/** An entry of the index as a movement of the address; null for what the ledger does not hold. */
export function indexedMovement(address: Hex, transfer: EvmIndexedTransfer, registry: EvmRegistry): EvmMovement | null {
  const { id, hash, kind, contract, from, to, value, logIndex, height, time } = transfer;
  if (kind === 'token') {
    return tokenMovement(address, { contract, from, to, value, hash, logIndex, height }, time, registry);
  }
  const movement = nativeMovement(address, transfer, registry);
  // One transaction can hold many internal transfers; only the index tells them apart.
  return kind === 'internal' && movement !== null ? { ...movement, id, kind } : movement;
}

/** The fee of a transaction as a movement of the address; null when another address paid it. */
export function feeMovement(
  address: Hex,
  { hash, from, fee, height, time }: EvmStoredTransaction,
  registry: EvmRegistry,
): EvmMovement | null {
  return from === address
    ? { id: `${hash}:fee`, hash, assetId: registry.native, kind: 'fee', amount: -fee, counterparty: null, height, time }
    : null;
}

/**
 * The movements of transactions with their receipts: without what a reverted one only announced, and with the fees the
 * address paid.
 */
export function withReceipts(
  address: Hex,
  movements: readonly EvmMovement[],
  transactions: readonly EvmStoredTransaction[],
  registry: EvmRegistry,
): EvmMovement[] {
  const reverted = new Set(transactions.filter(({ success }) => !success).map(({ hash }) => hash));
  return [
    ...movements.filter(({ hash }) => !reverted.has(hash)),
    ...transactions.map((transaction) => feeMovement(address, transaction, registry)).filter((fee) => fee !== null),
  ];
}

/**
 * What becomes of the difference between a balance and its ledger at one block: nothing without one; a new one is
 * remembered; the same one after `ADJUST_AFTER_MS` becomes an adjustment, at the block it was first seen. Only when the
 * index was just asked and does not explain it: until then it stays open, because the index may name the transfer.
 */
export function settle(
  assetId: string,
  difference: bigint,
  known: EvmDifference | null,
  head: EvmBlock,
  isIndexAsked: boolean,
): { open: EvmDifference | null; adjustment: EvmMovement | null } {
  if (difference === 0n) {
    return { open: null, adjustment: null };
  }
  if (known?.amount !== difference || known.height > head.height) {
    return { open: { amount: difference, height: head.height, since: head.time }, adjustment: null };
  }
  if (!isIndexAsked || head.time.getTime() - known.since.getTime() < ADJUST_AFTER_MS) {
    return { open: known, adjustment: null };
  }
  const { amount, height, since } = known;
  const id = `adjustment:${assetId}:${height}`;
  const adjustment = { id, hash: null, assetId, kind: 'adjustment' as const, amount, counterparty: null };
  return { open: null, adjustment: { ...adjustment, height, time: since } };
}

/**
 * Transfers found later than the adjustment that stood for them take their place: each one is taken out of the first
 * adjustment of its asset at or above its block. Returns the adjustments that changed; with 0 one is not needed anymore.
 */
export function replaceAdjustments(
  adjustments: readonly EvmAdjustment[],
  found: readonly EvmMovement[],
): EvmAdjustment[] {
  const left = [...adjustments].sort((a, b) => a.height - b.height).map((adjustment) => ({ ...adjustment }));
  const changed = new Set<EvmAdjustment>();
  for (const { assetId, amount, height } of found) {
    const adjustment = left.find((entry) => entry.assetId === assetId && entry.height >= height);
    if (adjustment) {
      adjustment.amount -= amount;
      changed.add(adjustment);
    }
  }
  return [...changed];
}
