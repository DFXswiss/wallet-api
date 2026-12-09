import * as btc from '@scure/btc-signer';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { walletError } from '../../common/wallet-error';
import { DUST_THRESHOLD } from '../bitcoin-network';
import type { SpendProfile } from '../coin-selection';
import type { MultisigDerivation } from '../chain/multisig-descriptor';
import { TX_LOCKTIME, TX_VERSION, encodeVarInt, txidFromSerialization } from '../psbt-builder';
import {
  MAX_PSBT_BASE64_LENGTH,
  ParsedTransaction,
  SIGHASH_ALL,
  parseRawTransaction,
  strictLowSSignature,
} from '../raw-transaction';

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

/** One input of a DFX Ultra payment: the spent output, its previous transaction, and the keys that may sign it. */
export type MultisigPsbtInput = {
  txid: string;
  vout: number;
  /** Integer sats. */
  value: number;
  /** The P2WSH output script being spent. */
  script: Uint8Array;
  /** The full previous transaction (without witness), the input's `nonWitnessUtxo`. */
  previousTransaction: Uint8Array;
  witnessScript: Uint8Array;
  derivations: MultisigDerivation[];
};

/** One output; a change output carries its witness script and the three derivations (chain 1). */
export type MultisigPsbtOutput = {
  value: number;
  script: Uint8Array;
  witnessScript?: Uint8Array;
  derivations?: MultisigDerivation[];
};

export type UnsignedMultisigPayment = {
  /** BIP-174 PSBT, base64, for the devices: with `nonWitnessUtxo` on every input. */
  psbt: string;
  /** The same PSBT without `nonWitnessUtxo`, to store; combine and submit build on it. */
  storedPsbt: string;
  txid: string;
};

/** The PSBT field of the derivations, as btc-signer takes it. */
function bip32Derivation(derivations: readonly MultisigDerivation[]) {
  return derivations.map(
    (derivation) =>
      [derivation.publicKey, { fingerprint: derivation.fingerprint, path: derivation.path }] as [
        Uint8Array,
        { fingerprint: number; path: number[] },
      ],
  );
}

function multisigPsbt(
  inputs: readonly MultisigPsbtInput[],
  outputs: readonly MultisigPsbtOutput[],
  sequence: number,
  withPrevious: boolean,
): btc.Transaction {
  const tx = new btc.Transaction({ version: TX_VERSION, lockTime: TX_LOCKTIME });
  for (const input of inputs) {
    tx.addInput({
      txid: new Uint8Array(Buffer.from(input.txid, 'hex')),
      index: input.vout,
      sequence,
      witnessUtxo: { script: input.script, amount: BigInt(input.value) },
      witnessScript: input.witnessScript,
      bip32Derivation: bip32Derivation(input.derivations),
      ...(withPrevious ? { nonWitnessUtxo: input.previousTransaction } : {}),
    });
  }
  for (const output of outputs) {
    tx.addOutput({
      script: output.script,
      amount: BigInt(output.value),
      ...(output.witnessScript && output.derivations
        ? { witnessScript: output.witnessScript, bip32Derivation: bip32Derivation(output.derivations) }
        : {}),
    });
  }
  return tx;
}

/**
 * The unsigned PSBT of a DFX Ultra payment. Every input carries `witnessUtxo`, `nonWitnessUtxo` (so a device can check
 * the amount against the txid), `witnessScript` and the BIP-32 derivations of all three keys (fingerprint and full
 * path, so each device finds its own key); the change output carries its witness script and the three derivations of
 * the change address, so the devices recognise it as the account's own. The caller checks each previous transaction
 * against its input.
 */
export function buildUnsignedMultisigPayment(
  inputs: readonly MultisigPsbtInput[],
  outputs: readonly MultisigPsbtOutput[],
  sequence: number,
): UnsignedMultisigPayment {
  const full = multisigPsbt(inputs, outputs, sequence, true);
  return {
    psbt: Buffer.from(full.toPSBT()).toString('base64'),
    storedPsbt: Buffer.from(multisigPsbt(inputs, outputs, sequence, false).toPSBT()).toString('base64'),
    txid: psbtTxid(full),
  };
}

/** The txid of a PSBT's unsigned transaction, signed or not (it commits to no witness). */
export function psbtTxid(tx: btc.Transaction): string {
  return txidFromSerialization(Buffer.from(tx.unsignedTx));
}

/** Decodes a PSBT given to combine or submit; 400 `TransactionInvalid` when it is no PSBT. */
export function decodePsbt(psbtBase64: unknown): btc.Transaction {
  if (
    typeof psbtBase64 !== 'string' ||
    psbtBase64.length > MAX_PSBT_BASE64_LENGTH ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(psbtBase64)
  ) {
    throw walletError(400, 'TransactionInvalid');
  }
  try {
    return btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbtBase64, 'base64')), {
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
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
  const key = createPublicKey({
    key: Buffer.concat([SECP256K1_COMPRESSED_SPKI_PREFIX, Buffer.from(publicKey)]),
    format: 'der',
    type: 'spki',
  });
  // `verify` hashes once more with SHA-256, so it checks the signature over the double SHA-256 of the preimage.
  const digest = sha256(p2wshSighashPreimage(tx, index, witnessScript, value, parts));
  return verify('sha256', digest, { key, dsaEncoding: 'ieee-p1363' }, compact);
}

/** The keys of a 2-of-3 witness script `OP_2 <33> <33> <33> OP_3 OP_CHECKMULTISIG`, in script order. */
export function witnessScriptKeys(witnessScript: Uint8Array): Uint8Array[] {
  const decoded = btc.OutScript.decode(witnessScript);
  return decoded.type === 'ms' ? decoded.pubkeys : [];
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** The signatures of one input, by public key (hex), in the order of the witness script. */
export type InputSignatures = Map<string, Uint8Array>;

export type CombinedPsbt = {
  /** The stored PSBT with every valid signature as `partialSig`, base64. */
  psbt: string;
  /** Valid signatures per input, in input order. */
  signatures: number[];
  /** Every input has {@link REQUIRED_SIGNATURES} valid signatures. */
  complete: boolean;
  /** The signatures of each input. */
  inputs: InputSignatures[];
};

/** Signatures one input of one PSBT may offer: one per key of the 2-of-3 script. */
export const MAX_SIGNATURES_PER_INPUT = 3;

type Offer = { key?: Uint8Array; signature: Uint8Array };

/**
 * The signatures a PSBT input carries, each once: its `partialSig` entries, and the signatures of a final witness. A
 * final witness is taken only in the exact shape a device writes for this input, `[empty, 1 or 2 signatures, witness
 * script]` with the stored witness script byte for byte; any other final witness, and more than
 * {@link MAX_SIGNATURES_PER_INPUT} distinct signatures, answer 400 `TransactionInvalid`. This bounds the signature
 * checks of one input of one PSBT to 3 signatures times 3 keys.
 */
function offeredSignatures(input: ReturnType<btc.Transaction['getInput']>, witnessScript: Uint8Array): Offer[] {
  const offers = new Map<string, Offer>();
  for (const [key, signature] of input.partialSig ?? []) {
    offers.set(`${hex(key)}:${hex(signature)}`, { key, signature });
  }
  const witness = input.finalScriptWitness;
  if (witness) {
    const shaped =
      witness.length >= 3 &&
      witness.length <= 2 + REQUIRED_SIGNATURES &&
      witness[0].length === 0 &&
      Buffer.from(witness[witness.length - 1]).equals(Buffer.from(witnessScript));
    if (!shaped) {
      throw walletError(400, 'TransactionInvalid');
    }
    // The keys of these are found by verifying.
    for (const signature of witness.slice(1, -1)) {
      offers.set(`:${hex(signature)}`, { signature });
    }
  }
  if (offers.size > MAX_SIGNATURES_PER_INPUT) {
    throw walletError(400, 'TransactionInvalid');
  }
  return [...offers.values()];
}

/**
 * Combines the signatures of partially signed PSBTs into the stored unsigned PSBT of a prepared DFX Ultra payment.
 * Each PSBT must be of exactly that unsigned transaction (422 `TransactionMismatch` otherwise). Every signature is
 * verified against the stored spent output and witness script: a signature of a key that is not in the witness script,
 * or one that does not verify, answers 422 `SignatureInvalid`. A key's signature given twice counts once.
 */
export function combineMultisigPsbts(storedPsbt: string, txid: string, psbts: readonly unknown[]): CombinedPsbt {
  const base = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(storedPsbt, 'base64')));
  const unsigned = parseRawTransaction(Buffer.from(base.unsignedTx));
  const parts = sighashParts(unsigned);
  const inputs: InputSignatures[] = Array.from({ length: base.inputsLength }, () => new Map());
  for (const raw of psbts) {
    const tx = decodePsbt(raw);
    if (psbtTxid(tx) !== txid || tx.inputsLength !== base.inputsLength) {
      throw walletError(422, 'TransactionMismatch');
    }
    for (let index = 0; index < base.inputsLength; index++) {
      const stored = base.getInput(index);
      const witnessScript = stored.witnessScript as Uint8Array;
      const value = (stored.witnessUtxo as { amount: bigint }).amount;
      const keys = witnessScriptKeys(witnessScript);
      for (const offer of offeredSignatures(tx.getInput(index), witnessScript)) {
        const candidates = offer.key ? keys.filter((key) => hex(key) === hex(offer.key as Uint8Array)) : keys;
        const signer = candidates.find((key) =>
          verifiesMultisigSignature(unsigned, index, witnessScript, value, key, offer.signature, parts),
        );
        if (!signer) {
          throw walletError(422, 'SignatureInvalid');
        }
        inputs[index].set(hex(signer), offer.signature);
      }
    }
  }
  for (let index = 0; index < base.inputsLength; index++) {
    const order = witnessScriptKeys(base.getInput(index).witnessScript as Uint8Array).map(hex);
    const sorted = [...inputs[index]].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
    inputs[index] = new Map(sorted);
    if (sorted.length > 0) {
      base.updateInput(
        index,
        { partialSig: sorted.map(([key, signature]) => [new Uint8Array(Buffer.from(key, 'hex')), signature]) },
        true,
      );
    }
  }
  const signatures = inputs.map((input) => input.size);
  return {
    psbt: Buffer.from(base.toPSBT()).toString('base64'),
    signatures,
    complete: signatures.every((count) => count >= REQUIRED_SIGNATURES),
    inputs,
  };
}

/**
 * The network transaction of a complete combination: every input's witness is the empty item, the first two
 * signatures in the order of the keys in the witness script (as `CHECKMULTISIG` needs them), and the witness script.
 */
export function finalizeMultisigPayment(storedPsbt: string, combined: CombinedPsbt): Buffer {
  const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(storedPsbt, 'base64')));
  for (let index = 0; index < tx.inputsLength; index++) {
    const witnessScript = tx.getInput(index).witnessScript as Uint8Array;
    const signatures = [...combined.inputs[index].values()].slice(0, REQUIRED_SIGNATURES);
    tx.updateInput(index, { finalScriptWitness: [new Uint8Array(0), ...signatures, witnessScript] }, true);
  }
  return Buffer.from(tx.extract());
}
