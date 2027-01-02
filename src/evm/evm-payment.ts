import type { EvmActionContext, EvmActionCall, EvmSpend } from './actions/evm-action';
import { evmAction } from './actions';
import type { EvmPaymentRefusal } from './evm-api.types';
import { EvmPrice, TRANSFER_GAS, feeCeiling, gasLimitOf } from './evm-fees';
import type { Hex } from './evm-hex';
import type { EvmNetwork } from './evm-networks';
import type { EvmPaymentKind } from './evm-payment-states';
import { EvmTransactionFields, signingHash, unsignedBytes } from './evm-transaction';

// The rules of a payment of an EVM network (docs/evm-foundation.md, section 9) that wallet-api and the sync service
// share. Pure functions.

/** An estimate that did not come within this time is not waited for anymore. */
export const ESTIMATE_SECONDS = 30;
/** `NOTIFY` of wallet-api to the sync service with the network: a payment waits for its estimate. */
export const EVM_PREPARE_CHANNEL = 'evm_prepare';
/** `NOTIFY` of wallet-api to the sync service with the network: a signed payment is queued. */
export const EVM_OUTGOING_CHANNEL = 'evm_outgoing';

/**
 * The advisory lock of the payments of one address of one network; its second key is the hash of {@link paymentLockKey}.
 * wallet-api holds it for every prepare, submit and release, and the sync service while it decides by what these wrote.
 */
export const EVM_PAYMENT_LOCK_SQL = `SELECT pg_advisory_xact_lock(481201013, hashtext($1))`;
export const paymentLockKey = (network: string, address: Hex): string => `${network}:${address}`;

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

/** What is stored of the funds of an address, all of one moment. */
export type EvmFunds = {
  nativeAssetId: string;
  balances: ReadonlyMap<string, bigint>;
  /** Assets whose stored balance is no evidence: it was not read with the others, or a reorg took its block back. */
  unread: ReadonlySet<string>;
  open: readonly EvmOpenVersion[];
};

/** What the address holds of an asset is not known now; the next read of it tells. */
export class EvmBalanceUnread extends Error {
  constructor(assetId: string) {
    super(`the balance of ${assetId} is not read`);
  }
}

/**
 * What an address can still spend: its balances without what its open payments take, never below 0. Throws
 * {@link EvmBalanceUnread} for an asset without evidence, and for every one while the native coin has none: it stands
 * for the whole read.
 */
export function availableOf({ nativeAssetId, balances, unread, open }: EvmFunds): (assetId: string) => bigint {
  const reserved = reservedBy(open, nativeAssetId);
  return (assetId) => {
    if (unread.has(assetId) || unread.has(nativeAssetId)) {
      throw new EvmBalanceUnread(assetId);
    }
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
  return lack('InsufficientFundsForFee', nativeAssetId, nativeOf(spends, nativeAssetId) + fee);
}

/** What these take of the native coin. */
const nativeOf = (spends: readonly EvmSpend[], nativeAssetId: string): bigint =>
  spends.reduce((sum, { assetId, amount }) => (assetId === nativeAssetId ? sum + amount : sum), 0n);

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
  /**
   * The payment a `speedUp` or a `cancel` replaces. Its call and its completed action stay as they were, but for a
   * `speedUp` of everything there is of the native coin: its `params` are those of the payment, and its amount is less.
   */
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

/** What a version of a payment spends beside its fee: a cancellation nothing. */
export const spendsOf = (kind: EvmPaymentKind, action: string, result: unknown): EvmSpend[] =>
  kind === 'cancel' ? [] : evmAction(action).spends(result);

/**
 * How often the chain is asked about a call in one estimate. `max` of the native coin is the balance without its own
 * fee, so where it needs more gas than a plain transfer its amount is known only after a question, and has to be asked
 * about as well.
 */
export const MAX_ESTIMATE_ROUNDS = 4;

const isSameCall = (one: EvmActionCall, other: EvmActionCall): boolean =>
  one.to === other.to && one.value === other.value && one.data === other.data;
const larger = (one: bigint, other: bigint): bigint => (one > other ? one : other);

/**
 * Completes a prepared payment: the call, what it needs, and the hash the device signs; or why it cannot be paid. The
 * balances are checked before the chain is asked, and with the fee after it. Only a call the chain was asked about is
 * signed, with a gas limit and a fee that cover what it said of exactly this call: when amount and fee do not settle
 * within {@link MAX_ESTIMATE_ROUNDS}, or the chain refuses the final call, the payment is refused.
 *
 * An amount the fee decides begins with what the fee of a plain transfer leaves: no transaction costs less, so the whole
 * balance can never be sent, and what a receiver says of it means nothing. In a speed-up it is never more than the
 * amount the customer confirmed for the payment.
 */
export async function estimatePayment(
  input: EvmEstimateInput,
  context: Omit<EvmActionContext, 'fee'>,
  ask: EvmEstimator,
): Promise<EvmEstimate> {
  const { network, chainId, from, nonce, price, kind, replaced } = input;
  const { nativeAssetId } = context;
  const handler = evmAction(input.action);
  const params = handler.parse(input.params);
  const isLeftByFee = kind !== 'cancel' && handler.leavesFee(params, nativeAssetId);
  const confirmed =
    replaced === null ? null : nativeOf(spendsOf('payment', input.action, replaced.result), nativeAssetId);
  const build = (fee: bigint): { call: EvmActionCall; result: unknown; spends: EvmSpend[] } => {
    if (replaced === null || isLeftByFee) {
      const available = (assetId: string) => {
        const has = context.available(assetId);
        const isCapped = confirmed !== null && assetId === nativeAssetId && has > confirmed + fee;
        return isCapped ? confirmed + fee : has;
      };
      const built = handler.build(params, { ...context, available, fee });
      return { ...built, spends: spendsOf(kind, input.action, built.result) };
    }
    const call: EvmActionCall = kind === 'cancel' ? { to: from, value: 0n, data: '0x' } : replaced.call;
    return { call, result: replaced.result, spends: spendsOf(kind, input.action, replaced.result) };
  };
  const fieldsOf = (call: EvmActionCall, gasLimit: bigint): EvmTransactionFields => ({
    type: network.transactionType,
    chainId,
    nonce,
    ...price,
    gasLimit,
    ...call,
  });
  const wouldRevert: EvmEstimate = { refusal: { code: 'WouldRevert' }, gasLimit: null, l1Fee: null };
  let built = build(0n);
  const missing = missingFunds(built.spends, 0n, context);
  if (missing !== null) {
    return { refusal: missing, gasLimit: null, l1Fee: null };
  }
  let gasLimit = 0n;
  let l1Fee = 0n;
  // Why not even the fee of a plain transfer is there: then a refusal of the chain says nothing of the payment.
  let unpayable: EvmPaymentRefusal | null = null;
  if (isLeftByFee) {
    l1Fee = await ask.l1DataFee(unsignedBytes(fieldsOf(built.call, TRANSFER_GAS)).length, TRANSFER_GAS);
    const least = feeCeiling(TRANSFER_GAS, price.maxFee, l1Fee);
    built = build(least);
    unpayable = missingFunds(built.spends, least, context);
  }
  for (let round = 0; round < MAX_ESTIMATE_ROUNDS; round += 1) {
    const asked = built.call;
    const estimated = await ask.gas({ ...asked, from });
    if ('refused' in estimated) {
      return unpayable === null ? wouldRevert : { refusal: unpayable, gasLimit: null, l1Fee: null };
    }
    const before = { gasLimit, l1Fee };
    // Never less than for an amount before, or the two could go back and forth for ever.
    gasLimit = larger(gasLimit, gasLimitOf(estimated.gas));
    l1Fee = larger(l1Fee, await ask.l1DataFee(unsignedBytes(fieldsOf(asked, gasLimit)).length, gasLimit));
    const isCovered = gasLimit === before.gasLimit && l1Fee === before.l1Fee;
    const ceiling = feeCeiling(gasLimit, price.maxFee, l1Fee);
    built = build(ceiling);
    const refusal = missingFunds(built.spends, ceiling, context);
    if (refusal !== null) {
      return { refusal, gasLimit, l1Fee };
    }
    if (isCovered || isSameCall(built.call, asked)) {
      const { call, result } = built;
      return { refusal, gasLimit, l1Fee, call, result, signingHash: signingHash(fieldsOf(call, gasLimit)) };
    }
  }
  return wouldRevert;
}
