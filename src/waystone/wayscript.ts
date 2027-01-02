import { Bytes, concatBytes, isXOnlyKey, sha256, taggedHash, verifySchnorr } from './p2mr';
import { Prevout, Transaction, u32, u64, varBytes } from './p2mr-transaction';
import { P521_PUBLIC_KEY_BYTES, P521_SIGNATURE_BYTES, p521Point, verifyP521Schnorr } from './secp521r1-schnorr';
import { SHRINCS_PUBLIC_KEY_BYTES, verifyShrincs } from './shrincs';

/**
 * Public keys, signatures and the signature message of the Wayscript draft (drafts.ts), as far as one OP_CHECKSIG needs
 * them. Pure computation in the process.
 */

/** The context every SHRINCS signature of Wayscript is made under. */
export const SHRINCS_CONTEXT: Bytes = new TextEncoder().encode('bitcoin0');

/** The hash types a signature may name in its last byte; there is no default without one. */
export const SIGHASH_ALL = 0x01;
export const SIGHASH_NONE = 0x02;
export const SIGHASH_SINGLE = 0x03;
export const SIGHASH_ANYONECANPAY = 0x80;
export const HASH_TYPES: readonly number[] = [0x01, 0x02, 0x03, 0x81, 0x82, 0x83];

/** The code separator position of a script without an executed OP_CODESEPARATOR. */
export const NO_CODE_SEPARATOR = 0xffffffff;

type Component = {
  /** The bit of the key type byte that names the component. */
  bit: number;
  keyBytes: number;
  /** The size of its signature; undefined for SHRINCS, which takes what the others leave. */
  signatureBytes?: number;
  validKey: (key: Bytes) => boolean;
  verify: (signature: Bytes, message: Bytes, key: Bytes) => boolean;
};

/** The components in the order of their keys and signatures. */
const COMPONENTS: readonly Component[] = [
  { bit: 0x01, keyBytes: 32, signatureBytes: 64, validKey: isXOnlyKey, verify: verifySchnorr },
  {
    bit: 0x02,
    keyBytes: P521_PUBLIC_KEY_BYTES,
    signatureBytes: P521_SIGNATURE_BYTES,
    validKey: (key) => p521Point(key) !== undefined,
    verify: verifyP521Schnorr,
  },
  {
    bit: 0x40,
    keyBytes: SHRINCS_PUBLIC_KEY_BYTES,
    // Any 48 bytes are hashes of some key, but a stateless root of zero bytes is how an owner disables that component,
    // the only one the wallet signs with, so nothing here pays to it.
    validKey: (key) => key.subarray(16, 32).some((byte) => byte !== 0),
    verify: (signature, message, key) => verifyShrincs(signature, message, SHRINCS_CONTEXT, key),
  },
];

const DEFINED_BITS = COMPONENTS.reduce((bits, component) => bits | component.bit, 0);

/** Whether a key type byte is one the draft defines: at least one known component and no other bit. */
export function isDefinedKeyType(keyType: number): boolean {
  return keyType !== 0 && (keyType & ~DEFINED_BITS) === 0;
}

function componentsOf(keyType: number): Component[] {
  return COMPONENTS.filter((component) => (keyType & component.bit) !== 0);
}

/** The size of a public key of a defined key type, its key type byte included. */
export function publicKeyBytes(keyType: number): number {
  return 1 + componentsOf(keyType).reduce((sum, component) => sum + component.keyBytes, 0);
}

/**
 * Whether bytes are a whole public key this service pays to: a defined key type, its size, and a usable key for every
 * component. A stricter rule than the draft's, which finds a key that is no point only when a signature is checked.
 */
export function isUsablePublicKey(publicKey: Bytes): boolean {
  if (publicKey.length === 0 || !isDefinedKeyType(publicKey[0]) || publicKey.length !== publicKeyBytes(publicKey[0])) {
    return false;
  }
  let offset = 1;
  return componentsOf(publicKey[0]).every((component) => {
    const key = publicKey.subarray(offset, offset + component.keyBytes);
    offset += component.keyBytes;
    return component.validKey(key);
  });
}

/**
 * Whether the signature (without its hash type byte) of a public key of a defined type and its size is valid for the
 * first message: every component must verify, and each after the first signs `hash_TapCombine(message || signature)` of
 * the one before it, so no component can be taken out of the signature.
 */
export function verifySignatureBody(body: Bytes, message: Bytes, publicKey: Bytes): boolean {
  const components = componentsOf(publicKey[0]);
  let keyAt = 1;
  let signatureAt = 0;
  let current = message;
  for (const component of components) {
    const end = component.signatureBytes === undefined ? body.length : signatureAt + component.signatureBytes;
    const signature = body.subarray(signatureAt, end);
    if (
      (component.signatureBytes !== undefined && signature.length !== component.signatureBytes) ||
      !component.verify(signature, current, publicKey.subarray(keyAt, keyAt + component.keyBytes))
    ) {
      return false;
    }
    current = taggedHash('TapCombine', current, signature);
    keyAt += component.keyBytes;
    signatureAt = end;
  }
  // Bytes after the last component are no part of any signature.
  return signatureAt === body.length;
}

export type SignatureContext = {
  tx: Transaction;
  inputIndex: number;
  /** One previous output per input. */
  prevouts: readonly Prevout[];
  /** One entry per input: the annex of an input that spends a P2MR output, else undefined. */
  annexes: readonly (Bytes | undefined)[];
  tapleafHash: Bytes;
  /** The Merkle path of the leaf: the control block after its first byte. */
  merklePath: Bytes;
  /** The whole public key, key type byte included. */
  publicKey: Bytes;
  codeSeparatorPosition?: number;
};

export type SignatureMessage = { message: Bytes; hash: Bytes };

/**
 * The signature message of Wayscript (without its epoch byte) and what the first component signs,
 * `hash_TapSighash(0x01 || message)`. Undefined for SIGHASH_SINGLE without an output at the input's index. The caller has
 * checked the hash type and the input index.
 */
export function signatureMessage(context: SignatureContext, hashType: number): SignatureMessage | undefined {
  const { tx, inputIndex, prevouts, annexes } = context;
  const outputType = hashType & 0x03;
  const anyoneCanPay = (hashType & SIGHASH_ANYONECANPAY) !== 0;
  if (outputType === SIGHASH_SINGLE && inputIndex >= tx.outputs.length) {
    return undefined;
  }
  const annex = annexes[inputIndex];
  const parts: Bytes[] = [new Uint8Array([hashType]), u32(tx.version), u32(tx.lockTime)];
  if (!anyoneCanPay) {
    parts.push(
      sha256(...tx.inputs.flatMap((input) => [input.txid, u32(input.vout)])),
      sha256(...prevouts.map((prevout) => u64(prevout.amountSats))),
      sha256(...prevouts.map((prevout) => varBytes(prevout.scriptPubKey))),
      sha256(...tx.inputs.map((input) => u32(input.sequence))),
      sha256(...annexes.map((entry) => varBytes(entry ?? new Uint8Array(0)))),
    );
  }
  if (outputType === SIGHASH_ALL) {
    parts.push(sha256(...tx.outputs.flatMap((output) => [u64(output.amount), varBytes(output.script)])));
  }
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
    if (annex) {
      parts.push(sha256(varBytes(annex)));
    }
  } else {
    parts.push(u32(inputIndex));
  }
  if (outputType === SIGHASH_SINGLE) {
    const output = tx.outputs[inputIndex];
    parts.push(sha256(u64(output.amount), varBytes(output.script)));
  }
  parts.push(
    taggedHash('TapLeafPath', context.tapleafHash, context.merklePath),
    context.publicKey,
    u32(context.codeSeparatorPosition ?? NO_CODE_SEPARATOR),
  );
  const message = concatBytes(...parts);
  return { message, hash: taggedHash('TapSighash', new Uint8Array([0x01]), message) };
}

/** One push of 1 to 255 bytes, the shortest way: the length itself up to 75, else OP_PUSHDATA1 and the length. */
export function pushData(data: Bytes): Bytes {
  return concatBytes(new Uint8Array(data.length <= 75 ? [data.length] : [0x4c, data.length]), data);
}

/** `<public key> OP_CHECKSIG`. */
export function checksigScript(publicKey: Bytes): Bytes {
  return concatBytes(pushData(publicKey), new Uint8Array([0xac]));
}

/** The data of a script that is exactly one shortest push and OP_CHECKSIG, or undefined for any other script. */
export function checksigPublicKey(script: Bytes): Bytes | undefined {
  const at = script[0] === 0x4c ? 2 : 1;
  const data = script.subarray(at, script.length - 1);
  const expected = data.length >= 1 && data.length <= 255 ? checksigScript(data) : undefined;
  return expected && Buffer.compare(expected, script) === 0 ? data : undefined;
}
