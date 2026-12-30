import { createHash } from 'node:crypto';

export const TX_VERSION = 2;
export const TX_LOCKTIME = 0;
/** BIP-125 opt-in replace-by-fee. */
export const RBF_SEQUENCE = 0xfffffffd;
/** No replace-by-fee signal, no relative lock time. */
export const FINAL_SEQUENCE = 0xffffffff;

/**
 * BIP-174 `PSBT_IN_BIP32_DERIVATION` / `PSBT_OUT_BIP32_DERIVATION` of one key: the compressed public key and where the
 * device finds it, its master key fingerprint and the full path from the master key (hardened steps with
 * `0x80000000` added).
 */
export type Bip32Derivation = { publicKey: Uint8Array; fingerprint: number; path: number[] };

export type PsbtInput = {
  txid: string;
  vout: number;
  /** Integer sats. */
  value: number;
  /** The output script being spent: P2WPKH, or P2WSH with its `witnessScript`. */
  script: Uint8Array;
  /**
   * The previous transaction serialized without witness data (what its txid commits to), whose output `vout` is `value` to `script`. It
   * becomes the input's `nonWitnessUtxo`, so the signer can check the amount against the txid it commits to.
   */
  previousTransaction: Uint8Array;
  /** The key of `script` for a hardware wallet; absent: no derivation (the passkey wallet). */
  derivation?: Bip32Derivation;
  /** The witness script a P2WSH `script` commits to; absent for P2WPKH. */
  witnessScript?: Uint8Array;
  /** The keys of `witnessScript`, in its order. */
  derivations?: readonly Bip32Derivation[];
};

export type PsbtOutput = {
  /** Integer sats. */
  value: number;
  script: Uint8Array;
  /** The key of a change output for a hardware wallet, so the device recognises it as its own; absent: none. */
  derivation?: Bip32Derivation;
  /** The witness script of a P2WSH change output with its keys in its order; absent: none. */
  witnessScript?: Uint8Array;
  derivations?: readonly Bip32Derivation[];
};

/** BIP-174 `psbt` and the separator 0xff. */
const PSBT_MAGIC = Buffer.from('70736274ff', 'hex');
/** The BIP-174 key types of the fields this service writes. */
const PSBT_GLOBAL_UNSIGNED_TX = 0x00;
const PSBT_IN_NON_WITNESS_UTXO = 0x00;
const PSBT_IN_WITNESS_UTXO = 0x01;
const PSBT_IN_WITNESS_SCRIPT = 0x05;
const PSBT_IN_BIP32_DERIVATION = 0x06;
const PSBT_OUT_WITNESS_SCRIPT = 0x01;
const PSBT_OUT_BIP32_DERIVATION = 0x02;
/** Ends the global map and the map of each input and output. */
const PSBT_MAP_END = Buffer.from([0]);

export type UnsignedPayment = {
  /**
   * BIP-174 PSBT (version 0), base64, for the device: every input with `witnessUtxo` and `nonWitnessUtxo`. Written when
   * it is read, as it holds every previous transaction: the caller reads it once, after it released the spend lock.
   */
  readonly psbt: string;
  /** The same PSBT without `nonWitnessUtxo`, to store: the previous transactions are only needed for signing. */
  storedPsbt: string;
  /** The txid of the transaction; for P2WPKH inputs it does not change when the device signs. */
  txid: string;
};

/** One entry of a PSBT map: the key (its type and `keyData`) and the value, each with its length. */
function psbtField(type: number, value: Uint8Array, keyData: Uint8Array = Buffer.alloc(0)): Buffer {
  return Buffer.concat([
    encodeVarInt(1 + keyData.length),
    Buffer.from([type]),
    keyData,
    encodeVarInt(value.length),
    value,
  ]);
}

/** The entry of one derivation: the public key as key data, the fingerprint and the path as value. */
function derivationField(type: number, derivation: Bip32Derivation): Buffer {
  const { publicKey, fingerprint, path } = derivation;
  const master = Buffer.alloc(4);
  master.writeUInt32BE(fingerprint);
  return psbtField(type, Buffer.concat([master, ...path.map(u32)]), publicKey);
}

/** An output as a transaction carries it: the value and the script with its length. */
function serializeOutput(value: number, script: Uint8Array): Buffer {
  return Buffer.concat([u64(value), encodeVarInt(script.length), script]);
}

/**
 * The PSBT (version 0) in base64, written field by field in the order of BIP-174: every value is one this service has
 * checked or derived. A library that parses the previous transactions and validates the public keys once more takes
 * about 0.5 ms per input for it, too much for a payment of 200 inputs (docs/response-time-rule.md).
 */
function psbtOf(unsigned: Buffer, inputs: PsbtInput[], outputs: PsbtOutput[], withPrevious: boolean): string {
  const parts: Uint8Array[] = [PSBT_MAGIC, psbtField(PSBT_GLOBAL_UNSIGNED_TX, unsigned), PSBT_MAP_END];
  for (const { value, script, previousTransaction, derivation, witnessScript, derivations } of inputs) {
    if (withPrevious) {
      parts.push(psbtField(PSBT_IN_NON_WITNESS_UTXO, previousTransaction));
    }
    parts.push(psbtField(PSBT_IN_WITNESS_UTXO, serializeOutput(value, script)));
    if (witnessScript) {
      parts.push(psbtField(PSBT_IN_WITNESS_SCRIPT, witnessScript));
    }
    for (const key of derivations ?? (derivation ? [derivation] : [])) {
      parts.push(derivationField(PSBT_IN_BIP32_DERIVATION, key));
    }
    parts.push(PSBT_MAP_END);
  }
  for (const { derivation, witnessScript, derivations } of outputs) {
    if (witnessScript) {
      parts.push(psbtField(PSBT_OUT_WITNESS_SCRIPT, witnessScript));
    }
    for (const key of derivations ?? (derivation ? [derivation] : [])) {
      parts.push(derivationField(PSBT_OUT_BIP32_DERIVATION, key));
    }
    parts.push(PSBT_MAP_END);
  }
  return Buffer.concat(parts).toString('base64');
}

/**
 * Builds the unsigned PSBT. Every input carries its `witnessUtxo` (script and amount), which is what a BIP-143 signer
 * needs, and its `nonWitnessUtxo` (the previous transaction), so the signer can verify that amount against the txid
 * instead of trusting it. BIP-32 derivation is included only where the caller gives one (a hardware wallet, README
 * "Hardware wallets"): the passkey wallet knows its paths and finds the key by the input's address. The caller checks
 * that each previous transaction, serialized without witness data, matches its input (txid, output value, script).
 */
export function buildUnsignedPayment(inputs: PsbtInput[], outputs: PsbtOutput[], sequence: number): UnsignedPayment {
  const unsigned = serializeWithoutWitness(inputs, outputs, sequence);
  return {
    get psbt() {
      return psbtOf(unsigned, inputs, outputs, true);
    },
    storedPsbt: psbtOf(unsigned, inputs, outputs, false),
    txid: unsignedTxid(inputs, outputs, sequence),
  };
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

function u64(value: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
}

export function encodeVarInt(value: number): Buffer {
  if (value < 0xfd) {
    return Buffer.from([value]);
  }
  if (value <= 0xffff) {
    const buffer = Buffer.alloc(3);
    buffer[0] = 0xfd;
    buffer.writeUInt16LE(value, 1);
    return buffer;
  }
  const buffer = Buffer.alloc(5);
  buffer[0] = 0xfe;
  buffer.writeUInt32LE(value, 1);
  return buffer;
}

/** What the txid commits to of an input: the outpoint (value and script are not serialized). */
export type UnsignedInput = Pick<PsbtInput, 'txid' | 'vout'>;

/** Serialization without witness data, the preimage of the txid. */
export function serializeWithoutWitness(inputs: UnsignedInput[], outputs: PsbtOutput[], sequence: number): Buffer {
  const parts: Buffer[] = [u32(TX_VERSION), encodeVarInt(inputs.length)];
  for (const input of inputs) {
    parts.push(Buffer.from(input.txid, 'hex').reverse(), u32(input.vout), Buffer.from([0]), u32(sequence));
  }
  parts.push(encodeVarInt(outputs.length));
  for (const output of outputs) {
    parts.push(serializeOutput(output.value, output.script));
  }
  parts.push(u32(TX_LOCKTIME));
  return Buffer.concat(parts);
}

export function txidFromSerialization(serialized: Buffer): string {
  const once = createHash('sha256').update(serialized).digest();
  return Buffer.from(createHash('sha256').update(once).digest()).reverse().toString('hex');
}

export function unsignedTxid(inputs: UnsignedInput[], outputs: PsbtOutput[], sequence: number): string {
  return txidFromSerialization(serializeWithoutWitness(inputs, outputs, sequence));
}
