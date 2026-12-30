import { functionSelector } from '../ens/ens-codec';

/**
 * The calldata of the contract functions of the feature `dEUROFrankencoin` (README.md, "Features"): encoding and strict
 * decoding of calls whose arguments are all of a fixed size: an address, an unsigned integer or a boolean. Every such
 * argument is one 32-byte word, so a call has exactly one encoding and decoding refuses every other text.
 */
export type AbiType = 'address' | 'bool' | `uint${number}`;

export type AbiValue = string | bigint | boolean;

export interface ContractFunction {
  name: string;
  inputs: readonly AbiType[];
}

export interface ContractCall {
  /** The contract, in lower case. */
  to: string;
  data: string;
}

const WORD_HEX = 64;

function bitsOf(type: AbiType): number {
  const bits = /^uint([1-9][0-9]{0,2})$/.exec(type)?.[1];
  if (bits === undefined || Number(bits) % 8 !== 0 || Number(bits) > 256) {
    throw new Error(`Unsupported ABI type ${type}`);
  }
  return Number(bits);
}

/** The address in lower case; refuses anything that is not 20 bytes of hex with the prefix `0x`. */
export function normalizeAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error('Not an EVM address');
  }
  return address.toLowerCase();
}

function encodeWord(type: AbiType, value: AbiValue): string {
  if (type === 'address') {
    if (typeof value !== 'string') {
      throw new Error('An address must be a string');
    }
    return normalizeAddress(value).slice(2).padStart(WORD_HEX, '0');
  }
  if (type === 'bool') {
    if (typeof value !== 'boolean') {
      throw new Error('A bool must be true or false');
    }
    return (value ? '1' : '0').padStart(WORD_HEX, '0');
  }
  const bits = bitsOf(type);
  if (typeof value !== 'bigint' || value < 0n || value >= 1n << BigInt(bits)) {
    throw new Error(`Out of range for ${type}`);
  }
  return value.toString(16).padStart(WORD_HEX, '0');
}

function decodeWord(type: AbiType, word: string): AbiValue {
  const value = BigInt(`0x${word}`);
  const bits = type === 'address' ? 160 : type === 'bool' ? 1 : bitsOf(type);
  if (value >= 1n << BigInt(bits)) {
    throw new Error(`Out of range for ${type}`);
  }
  if (type === 'address') {
    return `0x${word.slice(WORD_HEX - 40)}`;
  }
  return type === 'bool' ? value === 1n : value;
}

/** Decodes the words of a call's arguments or of a function's result; refuses a text of any other length. */
export function decodeValues(types: readonly AbiType[], data: string): AbiValue[] {
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.length !== 2 + types.length * WORD_HEX) {
    throw new Error('Unexpected length or character of ABI data');
  }
  const words = data.slice(2).toLowerCase();
  return types.map((type, index) => decodeWord(type, words.slice(index * WORD_HEX, (index + 1) * WORD_HEX)));
}

/** The Solidity signature of a function, for example `approve(address,uint256)`. */
export function signatureOf(fn: ContractFunction): string {
  return `${fn.name}(${fn.inputs.join(',')})`;
}

/** The first four bytes of the calldata of a function, with the prefix `0x`. */
export function selectorOf(fn: ContractFunction): string {
  return `0x${functionSelector(signatureOf(fn))}`;
}

export function encodeCall(fn: ContractFunction, values: readonly AbiValue[]): string {
  if (values.length !== fn.inputs.length) {
    throw new Error(`${fn.name} takes ${fn.inputs.length} arguments`);
  }
  return selectorOf(fn) + fn.inputs.map((type, index) => encodeWord(type, values[index])).join('');
}

/** The arguments of a call of exactly this function; anything else is refused, also trailing bytes. */
export function decodeCall(fn: ContractFunction, data: string): AbiValue[] {
  if (data.slice(0, 10).toLowerCase() !== selectorOf(fn)) {
    throw new Error(`Not a call of ${fn.name}`);
  }
  return decodeValues(fn.inputs, `0x${data.slice(10)}`);
}

/** `approve` of ERC-20: allows the spender to take up to the amount of the caller's tokens. */
export const ERC20_APPROVE: ContractFunction = { name: 'approve', inputs: ['address', 'uint256'] };

/** `2^256 - 1`, which tokens treat as an approval without a limit. */
export const UNLIMITED_AMOUNT = (1n << 256n) - 1n;

/** The approval of exactly the amount a call needs; an empty or an unlimited one is refused. */
export function exactApproval(token: string, spender: string, amount: bigint): ContractCall {
  if (amount <= 0n || amount === UNLIMITED_AMOUNT) {
    throw new Error('An approval must be of the exact amount needed');
  }
  return { to: normalizeAddress(token), data: encodeCall(ERC20_APPROVE, [spender, amount]) };
}
