import { Bytes, compactSize, concatBytes, sha256, taggedHash } from './p2mr';

/**
 * A Bitcoin transaction as the experiment reads and writes it, and the signature message of a P2MR script-path spend:
 * BIP-341 "Common signature message" with ext_flag 1 and the BIP-342 extension, as BIP-360 0.13.0 section "Common
 * Signature Message Construction" takes it over unchanged. Pure computation in the process.
 */

export type TxInput = { txid: Bytes; vout: number; scriptSig: Bytes; sequence: number };
export type TxOutput = { amount: bigint; script: Bytes };
export type Transaction = {
  version: number;
  inputs: TxInput[];
  outputs: TxOutput[];
  lockTime: number;
  /** The witness stack of each input, only when the serialization carried the segwit marker. */
  witnesses?: Bytes[][];
};

/** The previous output of an input: its amount and its output script. */
export type Prevout = { amountSats: bigint; scriptPubKey: Bytes };

export const SIGHASH_DEFAULT = 0x00;
export const SIGHASH_ALL = 0x01;
export const SIGHASH_NONE = 0x02;
export const SIGHASH_SINGLE = 0x03;
export const SIGHASH_ANYONECANPAY = 0x80;
/** The hash types a 65-byte signature may name (BIP-341); 0x00 only by a 64-byte signature. */
export const EXPLICIT_HASH_TYPES: readonly number[] = [0x01, 0x02, 0x03, 0x81, 0x82, 0x83];

function u32(value: number): Bytes {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function u64(value: bigint): Bytes {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

function varBytes(bytes: Bytes): Bytes {
  return concatBytes(compactSize(bytes.length), bytes);
}

/** The serialization without witness data (the form a txid is taken of). */
export function serializeTransaction(tx: Transaction): Bytes {
  return concatBytes(
    u32(tx.version),
    compactSize(tx.inputs.length),
    ...tx.inputs.flatMap((input) => [input.txid, u32(input.vout), varBytes(input.scriptSig), u32(input.sequence)]),
    compactSize(tx.outputs.length),
    ...tx.outputs.flatMap((output) => [u64(output.amount), varBytes(output.script)]),
    u32(tx.lockTime),
  );
}

/** Reads a transaction, with or without witness data; throws on anything malformed or on trailing bytes. */
export function parseTransaction(raw: Bytes): Transaction {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let offset = 0;
  const need = (length: number) => {
    if (offset + length > raw.length) {
      throw new Error('transaction ends early');
    }
  };
  const readU8 = () => {
    need(1);
    return raw[offset++];
  };
  const readU32 = () => {
    need(4);
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  };
  const readU64 = () => {
    need(8);
    const value = view.getBigUint64(offset, true);
    offset += 8;
    return value;
  };
  const readBytes = (length: number) => {
    need(length);
    const bytes = raw.slice(offset, offset + length);
    offset += length;
    return bytes;
  };
  const readCompactSize = () => {
    const first = readU8();
    if (first < 0xfd) {
      return first;
    }
    const length = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
    let value = 0;
    for (let index = 0; index < length; index++) {
      value += readU8() * 2 ** (8 * index);
    }
    // Canonical encoding only, and no count larger than the bytes that are left.
    if (value < (length === 2 ? 0xfd : length === 4 ? 0x10000 : 0x100000000) || value > raw.length) {
      throw new Error('non-canonical or oversized compact size');
    }
    return value;
  };

  const version = readU32();
  let segwit = false;
  if (raw[offset] === 0x00 && raw[offset + 1] === 0x01) {
    segwit = true;
    offset += 2;
  }
  const inputs: TxInput[] = [];
  const inputCount = readCompactSize();
  for (let index = 0; index < inputCount; index++) {
    inputs.push({ txid: readBytes(32), vout: readU32(), scriptSig: readBytes(readCompactSize()), sequence: readU32() });
  }
  const outputs: TxOutput[] = [];
  const outputCount = readCompactSize();
  for (let index = 0; index < outputCount; index++) {
    outputs.push({ amount: readU64(), script: readBytes(readCompactSize()) });
  }
  let witnesses: Bytes[][] | undefined;
  if (segwit) {
    witnesses = inputs.map(() => {
      const items: Bytes[] = [];
      const count = readCompactSize();
      for (let index = 0; index < count; index++) {
        items.push(readBytes(readCompactSize()));
      }
      return items;
    });
  }
  const lockTime = readU32();
  if (offset !== raw.length) {
    throw new Error('trailing bytes after the transaction');
  }
  return { version, inputs, outputs, lockTime, ...(witnesses ? { witnesses } : {}) };
}

export type SignatureMessage = { sigMsg: Bytes; sigHash: Bytes };

/**
 * SigMsg of BIP-341 (epoch byte 0x00 first) with ext_flag 1 and the BIP-342 extension (tapleaf_hash, key_version 0,
 * codesep_pos 0xffffffff), and its hash tagged_hash('TapSighash', ...). Undefined where BIP-341 fails the signature:
 * SIGHASH_SINGLE without an output at the input's index. The caller has checked the hash type, the input index, and
 * one previous output per input.
 */
export function signatureMessage(
  tx: Transaction,
  inputIndex: number,
  prevouts: Prevout[],
  hashType: number,
  tapleafHash: Bytes,
  annex?: Bytes,
): SignatureMessage | undefined {
  const outputType = hashType === SIGHASH_DEFAULT ? SIGHASH_ALL : hashType & 0x03;
  const anyoneCanPay = (hashType & SIGHASH_ANYONECANPAY) !== 0;
  if (outputType === SIGHASH_SINGLE && inputIndex >= tx.outputs.length) {
    return undefined;
  }
  const parts: Bytes[] = [new Uint8Array([0x00, hashType]), u32(tx.version), u32(tx.lockTime)];
  if (!anyoneCanPay) {
    parts.push(
      sha256(...tx.inputs.flatMap((input) => [input.txid, u32(input.vout)])),
      sha256(...prevouts.map((prevout) => u64(prevout.amountSats))),
      sha256(...prevouts.map((prevout) => varBytes(prevout.scriptPubKey))),
      sha256(...tx.inputs.map((input) => u32(input.sequence))),
    );
  }
  if (outputType === SIGHASH_ALL) {
    parts.push(sha256(...tx.outputs.flatMap((output) => [u64(output.amount), varBytes(output.script)])));
  }
  // spend_type = ext_flag * 2 + annex_present, ext_flag 1 for a script-path spend (BIP-342).
  parts.push(new Uint8Array([2 + (annex ? 1 : 0)]));
  if (anyoneCanPay) {
    const input = tx.inputs[inputIndex];
    const prevout = prevouts[inputIndex];
    parts.push(
      input.txid,
      u32(input.vout),
      u64(prevout.amountSats),
      varBytes(prevout.scriptPubKey),
      u32(input.sequence),
    );
  } else {
    parts.push(u32(inputIndex));
  }
  if (annex) {
    parts.push(sha256(varBytes(annex)));
  }
  if (outputType === SIGHASH_SINGLE) {
    const output = tx.outputs[inputIndex];
    parts.push(sha256(u64(output.amount), varBytes(output.script)));
  }
  parts.push(tapleafHash, new Uint8Array([0x00]), u32(0xffffffff));
  const sigMsg = concatBytes(...parts);
  return { sigMsg, sigHash: taggedHash('TapSighash', sigMsg) };
}
