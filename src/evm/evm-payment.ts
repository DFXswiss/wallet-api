import type { EvmActionContext, EvmActionCall, EvmSpend } from './actions/evm-action';
import { evmAction } from './actions';
import type { EvmPaymentRefusal, EvmPossible } from './evm-api.types';
import { EvmPrice, feeCeiling, gasLimitOf } from './evm-fees';
import type { Hex } from './evm-hex';
import type { EvmNetwork } from './evm-networks';
import { EvmTransactionFields, signingHash, unsignedBytes } from './evm-transaction';

// The rules of a payment of an EVM network (docs/evm-foundation.md, section 9) that wallet-api and the sync service
// share. Pure functions.

export const EVM_PAYMENT_KINDS = ['payment', 'speedUp', 'cancel'] as const;
export type EvmPaymentKind = (typeof EVM_PAYMENT_KINDS)[number];

/** The states of a signed payment (`evm_outgoing_transaction.status`). */
export const EVM_OUTGOING_STATES = ['queued', 'broadcast', 'confirmed', 'rejected', 'reverted', 'replaced'] as const;
export type EvmOutgoingState = (typeof EVM_OUTGOING_STATES)[number];

/** A payment and everything that replaces it. */
export const MAX_EVM_VERSIONS = 25;
/** An estimate that did not come within this time is not waited for anymore. */
export const ESTIMATE_SECONDS = 30;
/** `NOTIFY` of wallet-api to the sync service with the network: a payment waits for its estimate. */
export const EVM_PREPARE_CHANNEL = 'evm_prepare';
/** `NOTIFY` of wallet-api to the sync service with the network: a signed payment is queued. */
export const EVM_OUTGOING_CHANNEL = 'evm_outgoing';

/** The open versions of one nonce of an address: one of them is mined, nobody knows which. */
export type EvmOpenVersion = {
  nonce: bigint;
  action: string;
  result: unknown;
  value: bigint;
  feeCeiling: bigint;
};

/** What the open payments of an address take of each asset, at most one version of each nonce. */
export function reservedBy(versions: readonly EvmOpenVersion[], nativeAssetId: string): Map<string, bigint> {
  const byNonce = new Map<string, bigint>();
  for (const { nonce, action, result, value, feeCeiling: fee } of versions) {
    const tokens = evmAction(action)
      .spends(result)
      .filter(({ assetId }) => assetId !== nativeAssetId);
    for (const { assetId, amount } of [...tokens, { assetId: nativeAssetId, amount: value + fee }]) {
      const key = `${nonce}/${assetId}`;
      byNonce.set(key, amount > (byNonce.get(key) ?? 0n) ? amount : byNonce.get(key));
    }
  }
  const reserved = new Map<string, bigint>();
  for (const [key, amount] of byNonce) {
    const assetId = key.slice(key.indexOf('/') + 1);
    reserved.set(assetId, (reserved.get(assetId) ?? 0n) + amount);
  }
  return reserved;
}

/** What an address can still spend: its balances without what its open payments take, never below 0. */
export function availableOf(
  balances: ReadonlyMap<string, bigint>,
  open: readonly EvmOpenVersion[],
  nativeAssetId: string,
): (assetId: string) => bigint {
  const reserved = reservedBy(open, nativeAssetId);
  return (assetId) => {
    const left = (balances.get(assetId) ?? 0n) - (reserved.get(assetId) ?? 0n);
    return left > 0n ? left : 0n;
  };
}

/** Why the address cannot pay this; null when it can. `fee` is the fee ceiling, in the native coin. */
export function missingFunds(
  spends: readonly EvmSpend[],
  fee: bigint,
  { nativeAssetId, available }: Pick<EvmActionContext, 'nativeAssetId' | 'available'>,
): Exclude<EvmPaymentRefusal, { code: 'WouldRevert' }> | null {
  const lack = (code: 'InsufficientFunds' | 'InsufficientFundsForFee', assetId: string, required: bigint) => {
    const has = available(assetId);
    return has >= required
      ? null
      : {
          code,
          assetId,
          required: required.toString(),
          available: has.toString(),
          missing: (required - has).toString(),
        };
  };
  for (const { assetId, amount } of spends) {
    const missing = lack('InsufficientFunds', assetId, amount);
    if (missing !== null) {
      return missing;
    }
  }
  const native = spends.reduce((sum, { assetId, amount }) => (assetId === nativeAssetId ? sum + amount : sum), 0n);
  return lack('InsufficientFundsForFee', nativeAssetId, native + fee);
}

/** A payment that waits for its estimate, as the database has it. */
export type EvmEstimateInput = {
  network: EvmNetwork;
  chainId: bigint;
  from: Hex;
  nonce: bigint;
  price: EvmPrice;
  kind: EvmPaymentKind;
  action: string;
  params: unknown;
  /** The payment a `speedUp` or a `cancel` replaces: its call and its completed action stay as they were. */
  replaced: { call: EvmActionCall; result: unknown } | null;
};

/** Asks the chain: the gas of a call, or a refusal; and the L1 data fee of a transaction of this size. */
export type EvmEstimator = {
  gas(call: EvmActionCall & { from: Hex }): Promise<{ gas: bigint } | { refused: string }>;
  l1DataFee(bytes: number, gas: bigint): Promise<bigint>;
};

/** `call`, `result` and `signingHash` are there exactly when nothing refuses the payment. */
export type EvmEstimate = {
  refusal: EvmPaymentRefusal | null;
  gasLimit: bigint | null;
  l1Fee: bigint | null;
  call?: EvmActionCall;
  result?: unknown;
  signingHash?: Hex;
};

/**
 * Completes a prepared payment: the call, what it needs, and the hash the device signs; or why it cannot be paid. The
 * balances are checked before the chain is asked, and with the fee after it.
 */
export async function estimatePayment(
  input: EvmEstimateInput,
  context: Omit<EvmActionContext, 'fee'>,
  ask: EvmEstimator,
): Promise<EvmEstimate> {
  const { network, chainId, from, nonce, price, kind, replaced } = input;
  const handler = evmAction(input.action);
  const build = (fee: bigint): { call: EvmActionCall; result: unknown; spends: EvmSpend[] } => {
    if (replaced === null) {
      const built = handler.build(handler.parse(input.params), { ...context, fee });
      return { ...built, spends: handler.spends(built.result) };
    }
    return kind === 'cancel'
      ? { call: { to: from, value: 0n, data: '0x' }, result: replaced.result, spends: [] }
      : { ...replaced, spends: handler.spends(replaced.result) };
  };
  const draft = build(0n);
  const missing = missingFunds(draft.spends, 0n, context);
  if (missing !== null) {
    return { refusal: missing, gasLimit: null, l1Fee: null };
  }
  const estimated = await ask.gas({ ...draft.call, from });
  if ('refused' in estimated) {
    return { refusal: { code: 'WouldRevert' }, gasLimit: null, l1Fee: null };
  }
  const gasLimit = gasLimitOf(estimated.gas);
  const fieldsOf = (call: EvmActionCall): EvmTransactionFields => ({
    type: network.transactionType,
    chainId,
    nonce,
    ...price,
    gasLimit,
    ...call,
  });
  const l1Fee = await ask.l1DataFee(unsignedBytes(fieldsOf(draft.call)).length, gasLimit);
  const ceiling = feeCeiling(gasLimit, price.maxFee, l1Fee);
  const { call, result, spends } = build(ceiling);
  const refusal = missingFunds(spends, ceiling, context);
  return refusal !== null
    ? { refusal, gasLimit, l1Fee }
    : { refusal, gasLimit, l1Fee, call, result, signingHash: signingHash(fieldsOf(call)) };
}

/** A version of a payment that was signed and not rejected, oldest first. */
export type EvmVersion = {
  version: number;
  kind: EvmPaymentKind;
  status: EvmOutgoingState;
  height: number | null;
};

const refused = (reason: string): EvmPossible => ({ possible: false, reason });

/**
 * Whether the payment of these versions can be sped up and cancelled (docs/evm-foundation.md, section 10). `isRejected`:
 * the one version it had was refused by the network.
 */
export function possibleOf(
  versions: readonly EvmVersion[],
  isRejected: boolean,
): { speedUp: EvmPossible; cancel: EvmPossible } {
  if (versions.some(({ height, status }) => height !== null || status === 'confirmed' || status === 'reverted')) {
    return { speedUp: refused('PaymentAlreadyConfirmed'), cancel: refused('PaymentConfirmed') };
  }
  if (versions.length === 0 && !isRejected) {
    return { speedUp: refused('PaymentNotBroadcast'), cancel: refused('PaymentNotBroadcast') };
  }
  // A gap between the versions: the device could not check what a replacement replaces.
  const isBroken = versions.some(({ version }, at) => version !== at);
  const isLive = versions.some(({ status }) => status === 'queued' || status === 'broadcast');
  if (!isLive || isBroken || versions.length >= MAX_EVM_VERSIONS) {
    return { speedUp: refused('SpeedUpNotPossible'), cancel: refused('PaymentNotCancellable') };
  }
  const newest = versions[versions.length - 1];
  if (newest.status === 'queued') {
    return { speedUp: refused('PaymentNotBroadcast'), cancel: refused('PaymentNotBroadcast') };
  }
  return {
    speedUp: newest.kind === 'cancel' ? refused('CancelPending') : { possible: true },
    cancel: { possible: true },
  };
}
