import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256 } from '../ens/keccak';
import { Hex, bytesOf, hexOf } from './evm-hex';

// The transactions the wallet signs (docs/evm-foundation.md, section 10, "What the device signs"): type 2 with an empty
// access list, and type 0 with the chain id of EIP-155. Pure functions.

/** `maxFee` is the gas price of a legacy transaction, which has no `priorityFee`. */
export type EvmTransactionFields = {
  type: 'eip1559' | 'legacy';
  chainId: bigint;
  nonce: bigint;
  maxFee: bigint;
  priorityFee: bigint | null;
  gasLimit: bigint;
  to: Hex;
  value: bigint;
  data: Hex;
};

export type EvmSignedTransaction = {
  fields: EvmTransactionFields;
  /** Keccak-256 of the signed bytes, the hash the chain knows it by. */
  hash: Hex;
  /** Who signed it; null for a signature that is none, or one with a high `s`. */
  from: Hex | null;
};

type RlpItem = Buffer | RlpItem[];

const number = (value: bigint): Buffer => {
  const hex = value === 0n ? '' : value.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
};

function prefixed(offset: number, content: Buffer): Buffer {
  if (content.length < 56) {
    return Buffer.concat([Buffer.from([offset + content.length]), content]);
  }
  const length = number(BigInt(content.length));
  return Buffer.concat([Buffer.from([offset + 55 + length.length]), length, content]);
}

function encodeRlp(item: RlpItem): Buffer {
  if (Array.isArray(item)) {
    return prefixed(0xc0, Buffer.concat(item.map(encodeRlp)));
  }
  return item.length === 1 && item[0] < 0x80 ? item : prefixed(0x80, item);
}

const INVALID = 'not a signed transaction';

/** The flat list of byte strings of a signed transaction; a list inside it must be empty and is read as null. */
function decodeList(bytes: Buffer): (Buffer | null)[] {
  let at = 0;
  const take = (length: number): Buffer => {
    if (at + length > bytes.length) {
      throw new Error(INVALID);
    }
    at += length;
    return bytes.subarray(at - length, at);
  };
  const lengthOf = (short: number): number =>
    short < 56 ? short : Number(BigInt(hexOf(take(Math.min(short - 55, 4)))));
  const [first] = take(1);
  if (first < 0xc0 || lengthOf(first - 0xc0) !== bytes.length - at) {
    throw new Error(INVALID);
  }
  const items: (Buffer | null)[] = [];
  while (at < bytes.length) {
    const [head] = take(1);
    if (head < 0x80) {
      items.push(Buffer.from([head]));
    } else if (head === 0xc0) {
      items.push(null);
    } else if (head < 0xc0) {
      items.push(take(lengthOf(head - 0x80)));
    } else {
      throw new Error(INVALID);
    }
  }
  return items;
}

const fee = ({ type, maxFee, priorityFee }: EvmTransactionFields): Buffer[] =>
  type === 'legacy' ? [number(maxFee)] : [number(priorityFee ?? 0n), number(maxFee)];

function encode(fields: EvmTransactionFields, tail: readonly bigint[]): Buffer {
  const { type, chainId, nonce, gasLimit, to, value, data } = fields;
  const call = [number(gasLimit), bytesOf(to), number(value), bytesOf(data)];
  const signature = tail.map(number);
  return type === 'legacy'
    ? encodeRlp([number(nonce), ...fee(fields), ...call, ...signature])
    : Buffer.concat([
        Buffer.from([2]),
        encodeRlp([number(chainId), number(nonce), ...fee(fields), ...call, [], ...signature]),
      ]);
}

/** The bytes whose hash is signed. */
export const unsignedBytes = (fields: EvmTransactionFields): Buffer =>
  encode(fields, fields.type === 'legacy' ? [fields.chainId, 0n, 0n] : []);

export const signingHash = (fields: EvmTransactionFields): Hex => hexOf(keccak256(unsignedBytes(fields)));

function signerOf(digest: Hex, yParity: bigint, r: bigint, s: bigint): Hex | null {
  try {
    const signature = new secp256k1.Signature(r, s).addRecoveryBit(Number(yParity));
    if (signature.hasHighS()) {
      return null;
    }
    const publicKey = signature.recoverPublicKey(bytesOf(digest)).toRawBytes(false);
    return hexOf(keccak256(publicKey.subarray(1)).subarray(12));
  } catch {
    return null;
  }
}

/**
 * Reads a signed transaction. Throws for anything that is not exactly one of the two forms: the bytes have to be those
 * this file would write for what it read, so no second encoding of a payment exists.
 */
export function decodeSigned(raw: Hex): EvmSignedTransaction {
  const bytes = bytesOf(raw);
  const isLegacy = bytes[0] !== 2;
  const items = decodeList(isLegacy ? bytes : bytes.subarray(1));
  if (items.length !== (isLegacy ? 9 : 12) || items.some((item, at) => (item === null) !== (!isLegacy && at === 8))) {
    throw new Error(INVALID);
  }
  const numberAt = (at: number): bigint => BigInt(`0x0${(items[at] as Buffer).toString('hex')}`);
  const call = (at: number) => ({
    gasLimit: numberAt(at),
    to: hexOf(items[at + 1] as Buffer),
    value: numberAt(at + 2),
    data: hexOf(items[at + 3] as Buffer),
  });
  let fields: EvmTransactionFields;
  let signature: [bigint, bigint, bigint];
  if (isLegacy) {
    const v = numberAt(6);
    const chainId = (v - 35n) / 2n;
    fields = { type: 'legacy', chainId, nonce: numberAt(0), maxFee: numberAt(1), priorityFee: null, ...call(2) };
    signature = [v - 35n - chainId * 2n, numberAt(7), numberAt(8)];
  } else {
    const price = { priorityFee: numberAt(2), maxFee: numberAt(3) };
    fields = { type: 'eip1559', chainId: numberAt(0), nonce: numberAt(1), ...price, ...call(4) };
    signature = [numberAt(9), numberAt(10), numberAt(11)];
  }
  const [yParity, r, s] = signature;
  const tail = isLegacy ? [fields.chainId * 2n + 35n + yParity, r, s] : [yParity, r, s];
  if (fields.to.length !== 42 || !encode(fields, tail).equals(bytes)) {
    throw new Error(INVALID);
  }
  return { fields, hash: hexOf(keccak256(bytes)), from: signerOf(signingHash(fields), yParity, r, s) };
}

/** Whether both are the same transaction, field by field. */
export const isSameTransaction = (one: EvmTransactionFields, other: EvmTransactionFields): boolean =>
  unsignedBytes(one).equals(unsignedBytes(other));
