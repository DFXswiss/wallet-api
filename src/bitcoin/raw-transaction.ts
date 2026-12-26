import * as btc from '@scure/btc-signer';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { walletError } from '../common/wallet-error';
import { encodeVarInt, txidFromSerialization } from './psbt-builder';

/** Upper bound for a submitted transaction: standard transactions are at most 400,000 weight units. */
export const MAX_RAW_TRANSACTION_BYTES = 400_000;

/**
 * Upper bound for a submitted PSBT in base64 characters (750,000 decoded bytes). It stays below the 1 MB JSON body
 * limit of `src/main.ts`, so an oversized PSBT reaches this check and answers 400 `TransactionInvalid` over HTTP; only
 * bodies over 1 MB are stopped earlier with 413 `PayloadTooLarge`.
 */
export const MAX_PSBT_BASE64_LENGTH = 1_000_000;

export type ParsedInput = {
  txid: string;
  vout: number;
  sequence: number;
  scriptSigLength: number;
  witness: Buffer[];
};

export type ParsedOutput = {
  value: bigint;
  script: Buffer;
};

export type ParsedTransaction = {
  version: number;
  locktime: number;
  segwit: boolean;
  inputs: ParsedInput[];
  outputs: ParsedOutput[];
  /** Double SHA-256 of the serialization without witness data, in display order. */
  txid: string;
  /** The serialization without the segwit marker, flag, and witnesses; the preimage of `txid`. */
  withoutWitness: Buffer;
};

class Reader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.buffer.length - this.offset;
  }

  peek(index: number): number | undefined {
    return this.buffer[this.offset + index];
  }

  skip(length: number): void {
    this.take(length);
  }

  take(length: number): Buffer {
    if (length < 0 || length > this.remaining) {
      throw new Error('truncated');
    }
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  u32(): number {
    return this.take(4).readUInt32LE(0);
  }

  u64(): bigint {
    return this.take(8).readBigUInt64LE(0);
  }

  varInt(): number {
    const first = this.take(1)[0];
    if (first < 0xfd) {
      return first;
    }
    if (first === 0xfd) {
      return this.take(2).readUInt16LE(0);
    }
    if (first === 0xfe) {
      return this.take(4).readUInt32LE(0);
    }
    const value = this.u64();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('varint too large');
    }
    return Number(value);
  }

  /** A count of items each at least `minimumItemSize` bytes long, bounded by what is left. */
  count(minimumItemSize: number): number {
    const value = this.varInt();
    if (value * minimumItemSize > this.remaining) {
      throw new Error('count exceeds data');
    }
    return value;
  }
}

/**
 * Upper bound for a previous transaction read from Esplora: a block holds at most 4,000,000 weight units, so no
 * confirmed or relayed transaction is larger, standard or not.
 */
export const MAX_PREVIOUS_TRANSACTION_BYTES = 4_000_000;

/**
 * Parses a serialized Bitcoin transaction (legacy or BIP-144 segwit). Throws 400 `TransactionInvalid` when the bytes
 * are not exactly one transaction or are longer than `maxBytes`.
 */
export function parseRawTransaction(raw: Buffer, maxBytes = MAX_RAW_TRANSACTION_BYTES): ParsedTransaction {
  if (raw.length === 0 || raw.length > maxBytes) {
    throw walletError(400, 'TransactionInvalid');
  }
  try {
    const reader = new Reader(raw);
    const version = reader.u32();
    let segwit = false;
    if (reader.peek(0) === 0x00) {
      if (reader.peek(1) !== 0x01) {
        throw new Error('no inputs');
      }
      segwit = true;
      reader.skip(2);
    }
    const bodyStart = reader.position;
    const inputCount = reader.count(41);
    if (inputCount === 0) {
      throw new Error('no inputs');
    }
    const inputs: ParsedInput[] = [];
    for (let index = 0; index < inputCount; index++) {
      const txid = Buffer.from(reader.take(32)).reverse().toString('hex');
      const vout = reader.u32();
      const scriptSigLength = reader.count(1);
      reader.skip(scriptSigLength);
      const sequence = reader.u32();
      inputs.push({ txid, vout, sequence, scriptSigLength, witness: [] });
    }
    const outputCount = reader.count(9);
    if (outputCount === 0) {
      throw new Error('no outputs');
    }
    const outputs: ParsedOutput[] = [];
    for (let index = 0; index < outputCount; index++) {
      const value = reader.u64();
      const script = Buffer.from(reader.take(reader.count(1)));
      outputs.push({ value, script });
    }
    const bodyEnd = reader.position;
    if (segwit) {
      for (const input of inputs) {
        const items = reader.count(1);
        for (let item = 0; item < items; item++) {
          input.witness.push(Buffer.from(reader.take(reader.count(1))));
        }
      }
      if (inputs.every((input) => input.witness.length === 0)) {
        throw new Error('segwit marker without witness');
      }
    }
    const locktime = reader.u32();
    if (reader.remaining !== 0) {
      throw new Error('trailing bytes');
    }
    // version | inputs and outputs | locktime, without the segwit marker, flag, and witnesses.
    const withoutWitness = Buffer.concat([
      raw.subarray(0, 4),
      raw.subarray(bodyStart, bodyEnd),
      raw.subarray(raw.length - 4),
    ]);
    return {
      version,
      locktime,
      segwit,
      inputs,
      outputs,
      txid: txidFromSerialization(withoutWitness),
      withoutWitness,
    };
  } catch (error) {
    if (error && typeof error === 'object' && 'getStatus' in error) {
      throw error;
    }
    throw walletError(400, 'TransactionInvalid');
  }
}

/**
 * The txids of the inputs of a serialized transaction, in input order: exactly `inputs[].txid` of
 * {@link parseRawTransaction} for the same bytes, and it throws 400 `TransactionInvalid` in exactly the cases that one
 * throws. It reads the bytes in place and builds nothing else (no outputs, witnesses, serialization without witness
 * data or txid, no object per field read), for reads that need only the inputs of many stored transactions.
 */
export function inputTxidsOf(raw: Buffer, maxBytes = MAX_RAW_TRANSACTION_BYTES): string[] {
  if (raw.length === 0 || raw.length > maxBytes) {
    throw walletError(400, 'TransactionInvalid');
  }
  const length = raw.length;
  let offset = 0;
  // The checks of `Reader`, on offsets: `take`, `varInt` and `count`.
  const skip = (bytes: number) => {
    if (bytes < 0 || bytes > length - offset) {
      throw walletError(400, 'TransactionInvalid');
    }
    offset += bytes;
  };
  const varInt = (): number => {
    skip(1);
    const first = raw[offset - 1];
    if (first < 0xfd) {
      return first;
    }
    if (first === 0xfd) {
      skip(2);
      return raw.readUInt16LE(offset - 2);
    }
    if (first === 0xfe) {
      skip(4);
      return raw.readUInt32LE(offset - 4);
    }
    skip(8);
    const value = raw.readBigUInt64LE(offset - 8);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw walletError(400, 'TransactionInvalid');
    }
    return Number(value);
  };
  const count = (minimumItemSize: number): number => {
    const value = varInt();
    if (value * minimumItemSize > length - offset) {
      throw walletError(400, 'TransactionInvalid');
    }
    return value;
  };
  skip(4);
  let segwit = false;
  if (raw[offset] === 0x00) {
    if (raw[offset + 1] !== 0x01) {
      throw walletError(400, 'TransactionInvalid');
    }
    segwit = true;
    skip(2);
  }
  const inputCount = count(41);
  if (inputCount === 0) {
    throw walletError(400, 'TransactionInvalid');
  }
  const txids: string[] = [];
  // Each txid's bytes in display order, then one hex string of them: one string per txid and nothing else.
  const reversed = Buffer.allocUnsafe(32);
  for (let index = 0; index < inputCount; index++) {
    skip(32);
    for (let byte = 0; byte < 32; byte++) {
      reversed[byte] = raw[offset - 1 - byte];
    }
    txids.push(reversed.toString('hex'));
    skip(4);
    skip(count(1));
    skip(4);
  }
  const outputCount = count(9);
  if (outputCount === 0) {
    throw walletError(400, 'TransactionInvalid');
  }
  for (let index = 0; index < outputCount; index++) {
    skip(8);
    skip(count(1));
  }
  if (segwit) {
    let witnessed = false;
    for (let input = 0; input < inputCount; input++) {
      const items = count(1);
      witnessed ||= items > 0;
      for (let item = 0; item < items; item++) {
        skip(count(1));
      }
    }
    if (!witnessed) {
      throw walletError(400, 'TransactionInvalid');
    }
  }
  skip(4);
  if (offset !== length) {
    throw walletError(400, 'TransactionInvalid');
  }
  return txids;
}

export function parseTransactionHex(hex: string): Buffer {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw walletError(400, 'TransactionInvalid');
  }
  if (hex.length > MAX_RAW_TRANSACTION_BYTES * 2) {
    throw walletError(400, 'TransactionInvalid');
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Extracts the network transaction from a signed PSBT (base64). A PSBT whose inputs are signed but not yet finalized
 * is finalized here; finalizing needs no key. Throws 400 `TransactionNotSigned` when an input has no signature and
 * 400 `TransactionInvalid` when the PSBT cannot be decoded.
 */
export function extractFromPsbt(psbtBase64: string): Buffer {
  if (
    typeof psbtBase64 !== 'string' ||
    psbtBase64.length > MAX_PSBT_BASE64_LENGTH ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(psbtBase64)
  ) {
    throw walletError(400, 'TransactionInvalid');
  }
  let tx: btc.Transaction;
  try {
    tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbtBase64, 'base64')));
  } catch {
    throw walletError(400, 'TransactionInvalid');
  }
  try {
    if (!tx.isFinal) {
      tx.finalize();
    }
    return Buffer.from(tx.extract());
  } catch {
    throw walletError(400, 'TransactionNotSigned');
  }
}

/** Largest DER-encoded ECDSA signature (72 bytes) plus the sighash type byte. */
export const MAX_SIGNATURE_LENGTH = 73;

/** Key of a previous output, `<txid>:<vout>`, as used by {@link isSignedP2wpkh}. */
export function outpointKey(txid: string, vout: number): string {
  return `${txid}:${vout}`;
}

function p2wpkhScript(publicKey: Buffer): Buffer | undefined {
  if (publicKey.length !== 33 || (publicKey[0] !== 0x02 && publicKey[0] !== 0x03)) {
    return undefined;
  }
  try {
    return Buffer.from(btc.p2wpkh(new Uint8Array(publicKey)).script);
  } catch {
    return undefined;
  }
}

/**
 * True when every input is a complete P2WPKH spend of the prepared previous output: an empty script signature and a
 * two-item witness of a non-empty signature of at most {@link MAX_SIGNATURE_LENGTH} bytes and a compressed public
 * key whose P2WPKH script is the script of the spent output in `prevoutScripts` (keyed by {@link outpointKey}). An
 * input whose outpoint is not in `prevoutScripts` fails. Whether the signature is valid is checked by
 * {@link hasValidP2wpkhSignatures}.
 */
export function isSignedP2wpkh(tx: ParsedTransaction, prevoutScripts: ReadonlyMap<string, Uint8Array>): boolean {
  if (!tx.segwit || tx.inputs.length === 0 || tx.inputs.length !== prevoutScripts.size) {
    return false;
  }
  return tx.inputs.every((input) => {
    const expected = prevoutScripts.get(outpointKey(input.txid, input.vout));
    if (!expected || input.scriptSigLength !== 0 || input.witness.length !== 2) {
      return false;
    }
    const [signature, publicKey] = input.witness;
    if (signature.length < 1 || signature.length > MAX_SIGNATURE_LENGTH) {
      return false;
    }
    const script = p2wpkhScript(publicKey);
    return script !== undefined && script.equals(Buffer.from(expected));
  });
}

/** The only sighash type of the prepared payments: the device signs every input and every output. */
export const SIGHASH_ALL = 0x01;

/** The previous output an input spends, as stored with the prepared payment. */
export type PreparedPrevout = {
  /** The P2WPKH output script (`0014<20-byte key hash>`). */
  script: Uint8Array;
  /** Integer sats. */
  value: number;
};

const SECP256K1_ORDER = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
const SECP256K1_HALF_ORDER = SECP256K1_ORDER >> BigInt(1);

/** DER prefix of a SubjectPublicKeyInfo of a compressed secp256k1 key (id-ecPublicKey, secp256k1, 33-byte point). */
const SECP256K1_COMPRESSED_SPKI_PREFIX = Buffer.from('3036301006072a8648ce3d020106052b8104000a032200', 'hex');

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

function u32le(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

function u64le(value: bigint): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value);
  return buffer;
}

function outpoint(input: ParsedInput): Buffer {
  return Buffer.concat([Buffer.from(input.txid, 'hex').reverse(), u32le(input.vout)]);
}

/**
 * The BIP-143 signature preimage of input `index` spending a P2WPKH output of `value` sats to `script`, with
 * SIGHASH_ALL. Bitcoin signs the double SHA-256 of it.
 */
export function p2wpkhSighashPreimage(tx: ParsedTransaction, index: number, script: Uint8Array, value: bigint): Buffer {
  const input = tx.inputs[index];
  const hashPrevouts = sha256(sha256(Buffer.concat(tx.inputs.map(outpoint))));
  const hashSequence = sha256(sha256(Buffer.concat(tx.inputs.map((each) => u32le(each.sequence)))));
  const hashOutputs = sha256(
    sha256(
      Buffer.concat(
        tx.outputs.map((output) =>
          Buffer.concat([u64le(output.value), encodeVarInt(output.script.length), output.script]),
        ),
      ),
    ),
  );
  // The script code of P2WPKH is the P2PKH script of the key hash: OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG.
  const scriptCode = Buffer.concat([
    Buffer.from('1976a914', 'hex'),
    Buffer.from(script).subarray(2),
    Buffer.from('88ac', 'hex'),
  ]);
  return Buffer.concat([
    u32le(tx.version),
    hashPrevouts,
    hashSequence,
    outpoint(input),
    scriptCode,
    u64le(value),
    u32le(input.sequence),
    hashOutputs,
    u32le(tx.locktime),
    u32le(SIGHASH_ALL),
  ]);
}

/**
 * r and s of a DER signature in the strict encoding of BIP-66 (`IsValidSignatureEncoding` of Bitcoin Core, here
 * without the sighash byte), as 64 bytes r | s; undefined for any other encoding, for r or s outside 1..n-1, and for a
 * high s (Bitcoin Core relays only low-s signatures).
 */
export function strictLowSSignature(der: Buffer): Buffer | undefined {
  const length = der.length;
  if (length < 8 || length > 72 || der[0] !== 0x30 || der[1] !== length - 2 || der[2] !== 0x02) {
    return undefined;
  }
  const lengthR = der[3];
  if (lengthR === 0 || 5 + lengthR >= length || der[4 + lengthR] !== 0x02) {
    return undefined;
  }
  const lengthS = der[5 + lengthR];
  if (lengthS === 0 || lengthR + lengthS + 6 !== length) {
    return undefined;
  }
  const r = der.subarray(4, 4 + lengthR);
  const s = der.subarray(6 + lengthR);
  const minimalPositive = (integer: Buffer) =>
    (integer[0] & 0x80) === 0 && !(integer.length > 1 && integer[0] === 0 && (integer[1] & 0x80) === 0);
  if (!minimalPositive(r) || !minimalPositive(s)) {
    return undefined;
  }
  const rValue = BigInt(`0x${r.toString('hex')}`);
  const sValue = BigInt(`0x${s.toString('hex')}`);
  if (rValue === BigInt(0) || rValue >= SECP256K1_ORDER || sValue === BigInt(0) || sValue > SECP256K1_HALF_ORDER) {
    return undefined;
  }
  const fixed = (value: bigint) => Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
  return Buffer.concat([fixed(rValue), fixed(sValue)]);
}

function verifiesP2wpkhInput(tx: ParsedTransaction, index: number, prevout: PreparedPrevout): boolean {
  const [signature, publicKey] = tx.inputs[index].witness;
  if (signature[signature.length - 1] !== SIGHASH_ALL) {
    return false;
  }
  const compact = strictLowSSignature(signature.subarray(0, signature.length - 1));
  if (!compact) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([SECP256K1_COMPRESSED_SPKI_PREFIX, publicKey]),
      format: 'der',
      type: 'spki',
    });
    // `verify` hashes once more with SHA-256, so it checks the signature over the double SHA-256 of the preimage.
    const digest = sha256(p2wpkhSighashPreimage(tx, index, prevout.script, BigInt(prevout.value)));
    return verify('sha256', digest, { key, dsaEncoding: 'ieee-p1363' }, compact);
  } catch {
    // A public key that is no point of the curve.
    return false;
  }
}

/**
 * True when every input of a transaction that passed {@link isSignedP2wpkh} carries a valid BIP-143 ECDSA signature
 * of its public key over the transaction, with SIGHASH_ALL (the only sighash type of the prepared payments), in strict
 * DER with a low s, for the prepared previous output in `prevouts` (keyed by {@link outpointKey}). An input whose
 * outpoint is not in `prevouts`, or whose witness is not a signature and a key, fails.
 */
export function hasValidP2wpkhSignatures(
  tx: ParsedTransaction,
  prevouts: ReadonlyMap<string, PreparedPrevout>,
): boolean {
  return tx.inputs.every((input, index) => {
    const prevout = prevouts.get(outpointKey(input.txid, input.vout));
    return prevout !== undefined && input.witness.length === 2 && verifiesP2wpkhInput(tx, index, prevout);
  });
}
