import {
  AbiType,
  AbiValue,
  ContractCall,
  ContractFunction,
  UNLIMITED_AMOUNT,
  decodeCall,
  normalizeAddress,
  selectorOf,
  signatureOf,
} from './calldata';
import { CALLS, CONTRACTS, ETHEREUM_CHAIN_ID } from './contracts';

/**
 * What an argument must be: `self` the signing address, `positive` an amount above zero, `exactApproval` such an amount
 * that is not the unlimited one, `spender` this one contract.
 */
export type ArgumentRule = 'self' | 'positive' | 'exactApproval' | { spender: string };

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
 * Every contract call of the feature: plain data, the same list the device checks a call against before it signs. The
 * former savings contract has one entry, so nothing can be paid in, approved or reinvested there. `redeem` and
 * `unwrapAndSell` are missing because they enforce no minimum result.
 */
export const ALLOWED_CALLS: readonly AllowedCall[] = [
  allowed(zchf, CALLS.approve, { spender: fps.address }, 'exactApproval'),
  allowed(fps, CALLS.invest, 'positive', 'positive'),
  allowed(fps, CALLS.redeemExpected, 'self', 'positive', 'positive'),
  allowed(fps, CALLS.approve, { spender: wfps.address }, 'exactApproval'),
  allowed(wfps, CALLS.wrap, 'positive'),
  allowed(wfps, CALLS.unwrap, 'positive'),
  allowed(deuro, CALLS.approve, { spender: savingsV3.address }, 'exactApproval'),
  allowed(savingsV3, CALLS.save, 'positive'),
  allowed(savingsV3, CALLS.withdraw, 'self', 'positive'),
  allowed(savingsV3, CALLS.refreshMyBalance),
  allowed(savingsV3, CALLS.claimInterest, 'self'),
  allowed(savingsV2, CALLS.withdraw, 'self', 'positive'),
];

function follows(rule: ArgumentRule, value: AbiValue, self: string): boolean {
  if (rule === 'self') {
    return value === normalizeAddress(self);
  }
  if (rule === 'positive') {
    return typeof value === 'bigint' && value > 0n;
  }
  if (rule === 'exactApproval') {
    return typeof value === 'bigint' && value > 0n && value !== UNLIMITED_AMOUNT;
  }
  return value === normalizeAddress(rule.spender);
}

/** The call itself when it is on the list for this signing address; throws otherwise. */
export function allowedCall(call: ContractCall, self: string): ContractCall {
  const entry = ALLOWED_CALLS.find(
    ({ address, selector }) =>
      normalizeAddress(address) === normalizeAddress(call.to) && selector === call.data.slice(0, 10).toLowerCase(),
  );
  if (!entry) {
    throw new Error('This contract call is not on the allow list');
  }
  const values = decodeCall(entry, call.data);
  if (!entry.arguments.every((rule, index) => follows(rule, values[index], self))) {
    throw new Error(`An argument of ${entry.name} is not allowed`);
  }
  return call;
}
