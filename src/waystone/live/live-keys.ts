import { bech32m } from '@scure/base';
import {
  Bytes,
  WAYSCRIPT_LEAF_VERSION,
  leafHash,
  p2mrAddress,
  p2mrOutput,
  p2mrScriptPubKey,
  sha256,
  toHex,
} from '../p2mr';
import { Transaction, serializeTransaction } from '../p2mr-transaction';
import { P521_PUBLIC_KEY_BYTES, P521_SIGNATURE_BYTES } from '../secp521r1-schnorr';
import { SHRINCS_PUBLIC_KEY_BYTES, SHRINCS_STATELESS_INDICATOR, SHRINCS_STATELESS_SIGNATURE_BYTES } from '../shrincs';
import { SIGHASH_ALL, checksigScript, isUsablePublicKey } from '../wayscript';

/**
 * The key and the script of the live Waystone regtest path , the wallet profile of the standard (drafts.ts), judged by
 * the patched regtest node of the experiment, never by any network. Pure computation.
 */

/** The key type of the live path: the hybrid of the three schemes of Wayscript. The only one a registration takes. */
export const TRIPLE_KEY_TYPE = 'secp256k1+secp521r1+shrincs';
/** The key types of earlier generations; the names stay for the rows of their addresses. */
export const RETIRED_KEY_TYPES = ['secp521r1', 'secp256k1+secp521r1'] as const;

export type LiveKeyType = typeof TRIPLE_KEY_TYPE | (typeof RETIRED_KEY_TYPES)[number];

/** The key type byte of the triple key: secp256k1 (0x01), secp521r1 (0x02) and SHRINCS (0x40). */
export const TRIPLE_KEY_VERSION = 0x43;
export const TRIPLE_K1_SIGNATURE_BYTES = 64;
/** The whole public key: key type byte, x-only secp256k1 key, secp521r1 key, SHRINCS key: 147 bytes. */
export const TRIPLE_PUBLIC_KEY_BYTES = 1 + 32 + P521_PUBLIC_KEY_BYTES + SHRINCS_PUBLIC_KEY_BYTES;
/**
 * The signature of one input: BIP-340 (64) || secp521r1 Schnorr (131) || stateless SHRINCS (5777) || SIGHASH_ALL (0x01),
 * exactly 5973 bytes. All three are required; the wallet signs no other form.
 */
export const TRIPLE_SIGNATURE_BYTES =
  TRIPLE_K1_SIGNATURE_BYTES + P521_SIGNATURE_BYTES + SHRINCS_STATELESS_SIGNATURE_BYTES + 1;
/** The leaf script: OP_PUSHDATA1 0x93, the public key, OP_CHECKSIG: 150 bytes. */
export const TRIPLE_LEAF_SCRIPT_BYTES = 2 + TRIPLE_PUBLIC_KEY_BYTES + 1;

export function isRetiredKeyType(value: string): boolean {
  return (RETIRED_KEY_TYPES as readonly string[]).includes(value);
}

/** Whether bytes are a public key the live path registers: a usable key of the triple type. */
export function isTriplePublicKey(publicKey: Bytes): boolean {
  return publicKey[0] === TRIPLE_KEY_VERSION && isUsablePublicKey(publicKey);
}

export type LiveOutput = {
  /** `<public key> OP_CHECKSIG`. */
  leafScript: Bytes;
  /** The leaf version alone: the tree has one leaf. */
  controlBlock: Bytes;
  merkleRoot: Bytes;
  scriptPubKey: Bytes;
  address: string;
};

/** The output of a public key: one Wayscript leaf and no other path, so the root is its leaf hash. */
export function liveOutput(publicKey: Bytes): LiveOutput {
  const leafScript = checksigScript(publicKey);
  const { merkleRoot, scriptPubKey, leaves } = p2mrOutput({
    scriptTree: { script: leafScript, leafVersion: WAYSCRIPT_LEAF_VERSION },
  });
  return {
    leafScript,
    controlBlock: leaves[0].controlBlock,
    merkleRoot,
    scriptPubKey,
    address: p2mrAddress(merkleRoot, 'bcrt'),
  };
}

/**
 * The address the isolated mode mines to on its own node: one Wayscript leaf OP_TRUE that anyone may spend. It is not the
 * burn address of the public network, which only the block producer of waystone.info uses.
 */
export const BURN_ADDRESS = p2mrAddress(leafHash(new Uint8Array([0x51]), WAYSCRIPT_LEAF_VERSION), 'bcrt');

/** The scriptPubKey of a `bcrt1z` P2MR address with a 32-byte program, or undefined for anything else. */
export function p2mrScriptOfAddress(address: string): Bytes | undefined {
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32m.decode(address as `${string}1${string}`);
  } catch {
    return undefined;
  }
  if (decoded.prefix !== 'bcrt' || decoded.words[0] !== 2) {
    return undefined;
  }
  // Undefined for words that are no whole bytes (padding of more than 4 bits or not zero).
  const program = bech32m.fromWordsUnsafe(decoded.words.slice(1)) as Bytes | undefined;
  return program?.length === 32 ? p2mrScriptPubKey(program) : undefined;
}

/** The length of Bitcoin's compact size of a number below 65536 (every count and length of `tripleVsize`). */
function compactSizeLength(value: number): number {
  return value < 0xfd ? 1 : 3;
}

/** The fee rate of a payment, sats per virtual byte. */
export const TRIPLE_FEE_RATE_SAT_PER_VB = 1;

/**
 * The virtual size of a signed payment with `inputs` inputs and `outputs` P2MR outputs: every witness is exactly
 * [signature (5973), leaf script (150), control block (1)], so the size is known before it is signed.
 */
export function tripleVsize(inputs: number, outputs: number): number {
  const p2mrOutputBytes = 8 + 1 + 34;
  const base = 4 + compactSizeLength(inputs) + inputs * 41 + compactSizeLength(outputs) + outputs * p2mrOutputBytes + 4;
  const witnessPerInput =
    compactSizeLength(3) +
    compactSizeLength(TRIPLE_SIGNATURE_BYTES) +
    TRIPLE_SIGNATURE_BYTES +
    compactSizeLength(TRIPLE_LEAF_SCRIPT_BYTES) +
    TRIPLE_LEAF_SCRIPT_BYTES +
    compactSizeLength(1) +
    1;
  // Marker and flag count as witness data.
  const weight = base * 4 + 2 + inputs * witnessPerInput;
  return Math.ceil(weight / 4);
}

/** The fee of a payment: its exact virtual size at `TRIPLE_FEE_RATE_SAT_PER_VB`, at least `floor`. */
export function tripleFeeSats(inputs: number, outputs: number, floor: number): number {
  return Math.max(floor, tripleVsize(inputs, outputs) * TRIPLE_FEE_RATE_SAT_PER_VB);
}

/**
 * Whether a witness has the one form the wallet signs: [signature, leaf script, control block] of the prepared leaf, the
 * signature of exactly `TRIPLE_SIGNATURE_BYTES` with a stateless SHRINCS part and SIGHASH_ALL. Whether the signatures are
 * valid is the check of `verifyP2mrInput`.
 */
export function isTripleWitness(witness: readonly Bytes[], leafScriptHex: string, controlBlockHex: string): boolean {
  return (
    witness.length === 3 &&
    witness[0].length === TRIPLE_SIGNATURE_BYTES &&
    witness[0][TRIPLE_K1_SIGNATURE_BYTES + P521_SIGNATURE_BYTES] === SHRINCS_STATELESS_INDICATOR &&
    witness[0][TRIPLE_SIGNATURE_BYTES - 1] === SIGHASH_ALL &&
    toHex(witness[1]) === leafScriptHex &&
    toHex(witness[2]) === controlBlockHex
  );
}

/** The txid of a transaction: the double SHA-256 of its serialization without witness data, byte-reversed, hex. */
export function txidOf(tx: Transaction): string {
  return toHex(sha256(sha256(serializeTransaction(tx))).reverse());
}
