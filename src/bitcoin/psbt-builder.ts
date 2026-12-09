import * as btc from '@scure/btc-signer';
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
  /** The P2WPKH output script being spent. */
  script: Uint8Array;
  /**
   * The full serialized previous transaction (Esplora `tx/:txid/hex`), whose output `vout` is `value` to `script`. It
   * becomes the input's `nonWitnessUtxo`, so the signer can check the amount against the txid it commits to.
   */
  previousTransaction: Uint8Array;
  /** The key of `script` for a hardware wallet; absent: no derivation (the passkey wallet). */
  derivation?: Bip32Derivation;
};

export type PsbtOutput = {
  /** Integer sats. */
  value: number;
  script: Uint8Array;
  /** The key of a change output for a hardware wallet, so the device recognises it as its own; absent: none. */
  derivation?: Bip32Derivation;
};

/** The PSBT field of one derivation, as btc-signer takes it. */
function bip32DerivationField(derivation: Bip32Derivation | undefined) {
  return derivation
    ? {
        bip32Derivation: [
          [derivation.publicKey, { fingerprint: derivation.fingerprint, path: derivation.path }] as [
            Uint8Array,
            { fingerprint: number; path: number[] },
          ],
        ],
      }
    : {};
}

export type UnsignedPayment = {
  /** BIP-174 PSBT (version 0), base64, for the device: every input with `witnessUtxo` and `nonWitnessUtxo`. */
  psbt: string;
  /** The same PSBT without `nonWitnessUtxo`, to store: the previous transactions are only needed for signing. */
  storedPsbt: string;
  /** The txid of the transaction; for P2WPKH inputs it does not change when the device signs. */
  txid: string;
};

function psbtOf(inputs: PsbtInput[], outputs: PsbtOutput[], sequence: number, withPrevious: boolean): string {
  const tx = new btc.Transaction({ version: TX_VERSION, lockTime: TX_LOCKTIME });
  for (const input of inputs) {
    tx.addInput({
      // Display order, as btc-signer expects; it reverses the bytes when it serializes the outpoint.
      txid: new Uint8Array(Buffer.from(input.txid, 'hex')),
      index: input.vout,
      sequence,
      witnessUtxo: { script: input.script, amount: BigInt(input.value) },
      ...(withPrevious ? { nonWitnessUtxo: input.previousTransaction } : {}),
      ...bip32DerivationField(input.derivation),
    });
  }
  for (const output of outputs) {
    tx.addOutput({ script: output.script, amount: BigInt(output.value), ...bip32DerivationField(output.derivation) });
  }
  return Buffer.from(tx.toPSBT()).toString('base64');
}

/**
 * Builds the unsigned PSBT. Every input carries its `witnessUtxo` (script and amount), which is what a BIP-143 signer
 * needs, and its `nonWitnessUtxo` (the previous transaction), so the signer can verify that amount against the txid
 * instead of trusting it. BIP-32 derivation is included only where the caller gives one (a hardware wallet, README
 * "Hardware wallets"): the passkey wallet knows its paths and finds the key by the input's address. The caller checks that each previous transaction matches its input (txid, output value, script):
 * btc-signer compares them only when it signs.
 */
export function buildUnsignedPayment(inputs: PsbtInput[], outputs: PsbtOutput[], sequence: number): UnsignedPayment {
  return {
    psbt: psbtOf(inputs, outputs, sequence, true),
    storedPsbt: psbtOf(inputs, outputs, sequence, false),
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
    parts.push(u64(output.value), encodeVarInt(output.script.length), Buffer.from(output.script));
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
