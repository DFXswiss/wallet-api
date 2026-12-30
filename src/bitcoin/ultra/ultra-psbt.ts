import { createHash, createPublicKey, verify } from 'node:crypto';
import { walletError } from '../../common/wallet-error';
import { DUST_THRESHOLD } from '../bitcoin-network';
import type { SpendProfile } from '../coin-selection';
import { PsbtInput, PsbtOutput, UnsignedPayment, buildUnsignedPayment, encodeVarInt } from '../psbt-builder';
import { MAX_PSBT_BASE64_LENGTH, ParsedTransaction, SIGHASH_ALL, strictLowSSignature } from '../raw-transaction';
import { PsbtField, PsbtMaps, readPsbt, readWitness, writePsbt, writeWitness } from './psbt-maps';

/** P2WSH output script: OP_0 <32-byte script hash>. */
export const P2WSH_SCRIPT_LENGTH = 34;

/** Signatures a DFX Ultra input needs (2-of-3). */
export const REQUIRED_SIGNATURES = 2;

/**
 * A signed 2-of-3 P2WSH input in vbytes: 41 bytes outside the witness (164 weight units) and a witness of at most 254
 * weight units: the item count 1, the empty item of the `CHECKMULTISIG` bug 1, two 72-byte signatures with their
 * length bytes 146, and the 105-byte witness script with its length byte 106. 418 / 4 = 104.5, rounded up.
 */
export const P2WSH_MULTISIG_SPEND: SpendProfile = Object.freeze({
  inputBaseBytes: 41,
  inputWitnessWeight: 254,
  inputVbytes: 105,
  changeScriptLength: P2WSH_SCRIPT_LENGTH,
  changeDust: DUST_THRESHOLD.wsh,
});

/** One input of a payment of a key set: the spent output, its previous transaction, and the keys that may sign it. */
export type MultisigPsbtInput = PsbtInput & Required<Pick<PsbtInput, 'witnessScript' | 'derivations'>>;

/**
 * The unsigned PSBT of a payment of a key set. Every input carries `witnessUtxo`, `nonWitnessUtxo` (so a device can
 * check the amount against the txid), `witnessScript` and the BIP-32 derivations of all three keys (fingerprint and full
 * path, so each device finds its own key); the change output carries its witness script and the three derivations of the
 * change address, so the devices recognise it as the wallet's own. The caller checks each previous transaction against
 * its input. The PSBT for the devices is written when it is read ({@link UnsignedPayment}).
 */
export function buildUnsignedMultisigPayment(
  inputs: MultisigPsbtInput[],
  outputs: PsbtOutput[],
  sequence: number,
): UnsignedPayment {
  return buildUnsignedPayment(inputs, outputs, sequence);
}

/** The BIP-174 input fields `combine` and `submit` read and write. */
const PSBT_IN_WITNESS_UTXO = 0x01;
const PSBT_IN_PARTIAL_SIG = 0x02;
const PSBT_IN_WITNESS_SCRIPT = 0x05;
const PSBT_IN_FINAL_SCRIPT_WITNESS = 0x08;

/** Decodes a PSBT given to combine or submit; 400 `TransactionInvalid` when it is no PSBT. */
export function decodePsbt(psbtBase64: unknown): PsbtMaps {
  if (
    typeof psbtBase64 !== 'string' ||
    psbtBase64.length > MAX_PSBT_BASE64_LENGTH ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(psbtBase64)
  ) {
    throw walletError(400, 'TransactionInvalid');
  }
  try {
    return readPsbt(Buffer.from(psbtBase64, 'base64'));
  } catch {
    throw walletError(400, 'TransactionInvalid');
  }
}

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

const outpoint = (input: ParsedTransaction['inputs'][number]) =>
  Buffer.concat([Buffer.from(input.txid, 'hex').reverse(), u32le(input.vout)]);

/** The parts of the BIP-143 preimage that are the same for every input of a transaction. */
export type SighashParts = { hashPrevouts: Buffer; hashSequence: Buffer; hashOutputs: Buffer };

/** Computes the shared BIP-143 hashes of a transaction once, so a check of many inputs stays linear in its size. */
export function sighashParts(tx: ParsedTransaction): SighashParts {
  return {
    hashPrevouts: sha256(sha256(Buffer.concat(tx.inputs.map(outpoint)))),
    hashSequence: sha256(sha256(Buffer.concat(tx.inputs.map((each) => u32le(each.sequence))))),
    hashOutputs: sha256(
      sha256(
        Buffer.concat(
          tx.outputs.map((output) =>
            Buffer.concat([u64le(output.value), encodeVarInt(output.script.length), output.script]),
          ),
        ),
      ),
    ),
  };
}

/**
 * The BIP-143 signature preimage of input `index` spending a P2WSH output of `value` sats whose witness script is
 * `witnessScript`, with SIGHASH_ALL. Bitcoin signs the double SHA-256 of it. `parts` are the shared hashes of `tx`
 * ({@link sighashParts}).
 */
export function p2wshSighashPreimage(
  tx: ParsedTransaction,
  index: number,
  witnessScript: Uint8Array,
  value: bigint,
  parts: SighashParts = sighashParts(tx),
): Buffer {
  const input = tx.inputs[index];
  return Buffer.concat([
    u32le(tx.version),
    parts.hashPrevouts,
    parts.hashSequence,
    outpoint(input),
    encodeVarInt(witnessScript.length),
    Buffer.from(witnessScript),
    u64le(value),
    u32le(input.sequence),
    parts.hashOutputs,
    u32le(tx.locktime),
    u32le(SIGHASH_ALL),
  ]);
}

/**
 * True when `signature` (DER plus the sighash byte) is a valid ECDSA signature of `publicKey` over input `index`, with
 * SIGHASH_ALL (the only sighash type of the prepared payments), in strict DER with a low s.
 */
export function verifiesMultisigSignature(
  tx: ParsedTransaction,
  index: number,
  witnessScript: Uint8Array,
  value: bigint,
  publicKey: Uint8Array,
  signature: Uint8Array,
  parts: SighashParts = sighashParts(tx),
): boolean {
  if (signature.length < 2 || signature[signature.length - 1] !== SIGHASH_ALL) {
    return false;
  }
  const compact = strictLowSSignature(Buffer.from(signature.subarray(0, signature.length - 1)));
  if (!compact) {
    return false;
  }
  // A key of a stored witness script, which this service derived: a point of the curve.
  const key = createPublicKey({
    key: Buffer.concat([SECP256K1_COMPRESSED_SPKI_PREFIX, Buffer.from(publicKey)]),
    format: 'der',
    type: 'spki',
  });
  // `verify` hashes once more with SHA-256, so it checks the signature over the double SHA-256 of the preimage.
  const digest = sha256(p2wshSighashPreimage(tx, index, witnessScript, value, parts));
  return verify('sha256', digest, { key, dsaEncoding: 'ieee-p1363' }, compact);
}

/** `OP_2`, three pushes of 33 bytes, `OP_3 OP_CHECKMULTISIG`. */
const WITNESS_SCRIPT_LENGTH = 105;
const PUBLIC_KEY_LENGTH = 33;

/** The keys of a 2-of-3 witness script `OP_2 <33> <33> <33> OP_3 OP_CHECKMULTISIG`, in script order; none of another. */
export function witnessScriptKeys(witnessScript: Uint8Array): Uint8Array[] {
  const bytes = Buffer.from(witnessScript);
  const keys = [2, 36, 70].map((start) => bytes.subarray(start, start + PUBLIC_KEY_LENGTH));
  const expected = Buffer.concat([
    Buffer.from([0x52]),
    ...keys.flatMap((key) => [Buffer.from([PUBLIC_KEY_LENGTH]), key]),
    Buffer.from([0x53, 0xae]),
  ]);
  return bytes.length === WITNESS_SCRIPT_LENGTH && bytes.equals(expected) ? keys : [];
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** The signatures of one input, by public key (hex), in the order of the witness script. */
export type InputSignatures = Map<string, Uint8Array>;

export type CombinedPsbt = {
  /** The stored PSBT with the verified signatures as `partialSig`, base64. */
  psbt: string;
  /** Verified signatures per input, in input order: at most {@link REQUIRED_SIGNATURES}. */
  signatures: number[];
  /** Every input has {@link REQUIRED_SIGNATURES} verified signatures. */
  complete: boolean;
  /** The signatures of each input. */
  inputs: InputSignatures[];
};

/** Signatures one input of one PSBT may offer: one per key of the 2-of-3 script. */
export const MAX_SIGNATURES_PER_INPUT = 3;

type Offer = { key?: string; signature: Buffer };

/**
 * The signatures a PSBT input carries, each once: its `partialSig` entries, and the signatures of a final witness. A
 * final witness is taken only in the exact shape a device writes for this input, `[empty, 1 or 2 signatures, witness
 * script]` with the stored witness script byte for byte; any other final witness, and more than
 * {@link MAX_SIGNATURES_PER_INPUT} distinct signatures, answer 400 `TransactionInvalid`.
 */
function offeredSignatures(fields: readonly PsbtField[], witnessScript: Buffer): Offer[] {
  const offers = new Map<string, Offer>();
  for (const { type, keyData, value } of fields) {
    if (type === PSBT_IN_PARTIAL_SIG) {
      const key = hex(keyData);
      offers.set(`${key}:${hex(value)}`, { key, signature: value });
    } else if (type === PSBT_IN_FINAL_SCRIPT_WITNESS) {
      // The keys of these are found by verifying.
      for (const signature of finalSignatures(value, witnessScript)) {
        offers.set(`:${hex(signature)}`, { signature });
      }
    }
  }
  if (offers.size > MAX_SIGNATURES_PER_INPUT) {
    throw walletError(400, 'TransactionInvalid');
  }
  return [...offers.values()];
}

function finalSignatures(value: Buffer, witnessScript: Buffer): Buffer[] {
  let witness: Buffer[];
  try {
    witness = readWitness(value);
  } catch {
    throw walletError(400, 'TransactionInvalid');
  }
  const shaped =
    witness.length >= 3 &&
    witness.length <= 2 + REQUIRED_SIGNATURES &&
    witness[0].length === 0 &&
    witness[witness.length - 1].equals(witnessScript);
  if (!shaped) {
    throw walletError(400, 'TransactionInvalid');
  }
  return witness.slice(1, -1);
}

/** What the stored PSBT says of one input: the script the signatures are for, its keys in order, and its amount. */
type StoredInput = { witnessScript: Buffer; keys: string[]; value: bigint };

function storedInput(fields: readonly PsbtField[]): StoredInput {
  const field = (type: number) => (fields.find((entry) => entry.type === type) as PsbtField).value;
  const witnessScript = field(PSBT_IN_WITNESS_SCRIPT);
  return {
    witnessScript,
    keys: witnessScriptKeys(witnessScript).map(hex),
    value: field(PSBT_IN_WITNESS_UTXO).readBigUInt64LE(0),
  };
}

/**
 * Combines the signatures of partially signed PSBTs into the stored unsigned PSBT of a prepared payment of a key set.
 * Each PSBT must be of exactly that unsigned transaction (422 `TransactionMismatch` otherwise). Every signature is
 * verified against the stored spent output and witness script: a signature of a key that is not in the witness script,
 * or one that does not verify, answers 422 `SignatureInvalid`. A key counts once, and what is offered for an input that
 * has its {@link REQUIRED_SIGNATURES} verified signatures is not looked at: they spend it, so a request verifies two
 * signatures per input, however many PSBTs it brings.
 */
export function combineMultisigPsbts(storedPsbt: string, txid: string, psbts: readonly unknown[]): CombinedPsbt {
  const base = readPsbt(Buffer.from(storedPsbt, 'base64'));
  const unsigned = base.transaction;
  const parts = sighashParts(unsigned);
  const stored = base.inputs.map(storedInput);
  const inputs: InputSignatures[] = stored.map(() => new Map());
  for (const raw of psbts) {
    const given = decodePsbt(raw);
    if (given.transaction.txid !== txid) {
      throw walletError(422, 'TransactionMismatch');
    }
    stored.forEach(({ witnessScript, keys, value }, index) => {
      const found = inputs[index];
      for (const { key, signature } of offeredSignatures(given.inputs[index], witnessScript)) {
        if (found.size === REQUIRED_SIGNATURES || (key !== undefined && found.has(key))) {
          continue;
        }
        const signer = keys
          .filter((candidate) => key === undefined || candidate === key)
          .find((candidate) =>
            verifiesMultisigSignature(
              unsigned,
              index,
              witnessScript,
              value,
              Buffer.from(candidate, 'hex'),
              signature,
              parts,
            ),
          );
        if (signer === undefined) {
          throw walletError(422, 'SignatureInvalid');
        }
        found.set(signer, signature);
      }
    });
  }
  const ordered = inputs.map(
    (found, index): InputSignatures =>
      new Map([...found].sort(([a], [b]) => stored[index].keys.indexOf(a) - stored[index].keys.indexOf(b))),
  );
  const signatures = ordered.map((input) => input.size);
  const signed = base.inputs.map((fields, index) => [
    ...fields,
    ...[...ordered[index]].map(([key, signature]): PsbtField => ({
      type: PSBT_IN_PARTIAL_SIG,
      keyData: Buffer.from(key, 'hex'),
      value: Buffer.from(signature),
    })),
  ]);
  return {
    psbt: writePsbt({ ...base, inputs: signed }).toString('base64'),
    signatures,
    complete: signatures.every((count) => count >= REQUIRED_SIGNATURES),
    inputs: ordered,
  };
}

/** The bytes of the version in front of the inputs and of the lock time after the outputs. */
const U32_LENGTH = 4;
const SEGWIT_MARKER_AND_FLAG = Buffer.from([0x00, 0x01]);

/**
 * The network transaction of a complete combination: every input's witness is the empty item, its two signatures in the
 * order of the keys in the witness script (as `CHECKMULTISIG` needs them), and the witness script.
 */
export function finalizeMultisigPayment(storedPsbt: string, combined: CombinedPsbt): Buffer {
  const { transaction, inputs } = readPsbt(Buffer.from(storedPsbt, 'base64'));
  const unsigned = transaction.withoutWitness;
  return Buffer.concat([
    unsigned.subarray(0, U32_LENGTH),
    SEGWIT_MARKER_AND_FLAG,
    unsigned.subarray(U32_LENGTH, unsigned.length - U32_LENGTH),
    ...inputs.map((fields, index) =>
      writeWitness([Buffer.alloc(0), ...combined.inputs[index].values(), storedInput(fields).witnessScript]),
    ),
    unsigned.subarray(unsigned.length - U32_LENGTH),
  ]);
}
