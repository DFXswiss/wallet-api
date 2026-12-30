import {
  AbiType,
  AbiValue,
  ContractCall,
  ContractFunction,
  UNLIMITED_FROM,
  decodeCall,
  encodeCall,
  maxOf,
  normalizeAddress,
  selectorOf,
  signatureOf,
} from './calldata';
import { CALLS, CONTRACTS, ETHEREUM_CHAIN_ID } from './contracts';

/**
 * What an argument must be: `self` the signing address, `amount` and `minimum` the confirmed ones and above zero,
 * `approvalFor` the confirmed amount of the call the approval is for, within the type that call takes it in and below the
 * amounts tokens treat as unlimited, `spender` this one contract.
 */
export type ArgumentRule = 'self' | 'amount' | 'minimum' | { approvalFor: `uint${number}` } | { spender: string };

/** A call the wallet makes. It moves no native coins, and its calldata has exactly the length of its arguments. */
export interface AllowedCall {
  chainId: number;
  /** The contract, in EIP-55 spelling. */
  address: string;
  name: string;
  inputs: readonly AbiType[];
  signature: string;
  /** The first four bytes of the calldata, with the prefix `0x`. */
  selector: string;
  arguments: readonly ArgumentRule[];
}

const allowed = (
  { address }: { address: string },
  fn: ContractFunction,
  ...rules: readonly ArgumentRule[]
): AllowedCall => ({
  chainId: ETHEREUM_CHAIN_ID,
  address,
  name: fn.name,
  inputs: fn.inputs,
  signature: signatureOf(fn),
  selector: selectorOf(fn),
  arguments: rules,
});

const { zchf, fps, wfps, deuro, savingsV2, savingsV3 } = CONTRACTS;

/**
 * Every contract call of the feature, by the name of what it does: plain data, the same list the device checks a call
 * against before it signs. The former savings contract has one entry, so nothing can be paid in, approved or reinvested
 * there. `redeem` and `unwrapAndSell` are missing because they enforce no minimum result.
 */
export const ALLOWED_CALLS = {
  approveInvest: allowed(zchf, CALLS.approve, { spender: fps.address }, { approvalFor: 'uint256' }),
  invest: allowed(fps, CALLS.invest, 'amount', 'minimum'),
  redeem: allowed(fps, CALLS.redeemExpected, 'self', 'amount', 'minimum'),
  approveWrap: allowed(fps, CALLS.approve, { spender: wfps.address }, { approvalFor: 'uint256' }),
  wrap: allowed(wfps, CALLS.wrap, 'amount'),
  unwrap: allowed(wfps, CALLS.unwrap, 'amount'),
  approveSave: allowed(deuro, CALLS.approve, { spender: savingsV3.address }, { approvalFor: 'uint192' }),
  save: allowed(savingsV3, CALLS.save, 'amount'),
  withdrawV3: allowed(savingsV3, CALLS.withdraw, 'self', 'amount'),
  refresh: allowed(savingsV3, CALLS.refreshMyBalance),
  claim: allowed(savingsV3, CALLS.claimInterest, 'self'),
  withdrawV2: allowed(savingsV2, CALLS.withdraw, 'self', 'amount'),
} as const satisfies Record<string, AllowedCall>;

export type AllowedCallName = keyof typeof ALLOWED_CALLS;

/** What the user confirmed of one call. */
export interface ConfirmedCall {
  /** The signing address. */
  self: string;
  /** The amount of the call, for an approval that of the call it is for; not used by `refresh` and `claim`. */
  amount?: bigint;
  /** The least result the contract accepts; for `invest` and `redeem`. */
  minimum?: bigint;
}

function confirmedValue(rule: ArgumentRule, { self, amount, minimum }: ConfirmedCall): AbiValue {
  if (typeof rule === 'object' && 'spender' in rule) {
    return normalizeAddress(rule.spender);
  }
  if (rule === 'self') {
    return normalizeAddress(self);
  }
  const value = rule === 'minimum' ? minimum : amount;
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new Error(`The confirmed ${rule === 'minimum' ? 'minimum' : 'amount'} must be above zero`);
  }
  if (typeof rule === 'object') {
    if (value >= UNLIMITED_FROM) {
      throw new Error('An approval must not be unlimited');
    }
    if (value > maxOf(rule.approvalFor)) {
      throw new Error('The approval is above the largest amount of its call');
    }
  }
  return value;
}

/** The call with exactly the confirmed values. */
export function prepareCall(name: AllowedCallName, confirmed: ConfirmedCall): ContractCall {
  const entry: AllowedCall = ALLOWED_CALLS[name];
  const values = entry.arguments.map((rule) => confirmedValue(rule, confirmed));
  return { chainId: entry.chainId, to: normalizeAddress(entry.address), value: 0n, data: encodeCall(entry, values) };
}

/**
 * Refuses a call that is not exactly the named one with the confirmed values: another chain, contract, function or
 * argument, native coins sent along, or bytes after the arguments.
 */
export function checkCall(call: ContractCall, name: AllowedCallName, confirmed: ConfirmedCall): void {
  const entry: AllowedCall = ALLOWED_CALLS[name];
  if (call.chainId !== entry.chainId) {
    throw new Error('The call is for another chain');
  }
  if (normalizeAddress(call.to) !== normalizeAddress(entry.address)) {
    throw new Error('The call is for another contract');
  }
  if (call.value !== 0n) {
    throw new Error('The call must not send native coins');
  }
  const values = decodeCall(entry, call.data);
  entry.arguments.forEach((rule, index) => {
    if (values[index] !== confirmedValue(rule, confirmed)) {
      throw new Error(`Argument ${index} of ${entry.name} is not the confirmed one`);
    }
  });
}
