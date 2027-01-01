import { bech32m } from '@scure/base';
import {
  Bytes,
  TAPSCRIPT_LEAF_VERSION,
  concatBytes,
  fromHex,
  isXOnlyKey,
  leafHash,
  p2mrAddress,
  p2mrOutput,
  p2mrScriptPubKey,
  sha256,
  toHex,
} from '../p2mr';
import { Transaction, serializeTransaction } from '../p2mr-transaction';

/**
 * The keys and scripts of the live Waystone regtest path (README.md, "Waystone regtest experiment", "Live regtest
 * path"): a demo leaf that the patched regtest node of the experiment judges, never any network. Pure computation.
 */

/** The leaf version of the demo leaves the patched node runs; not a version of any BIP. */
export const DEMO_LEAF_VERSION = 0xc2;

/**
 * The source of every value of the triple key below (type, flag, lengths, signature, leaf script, control block) is the
 * Waystone standard, https://waystone.info/standard/, which alone defines them. They are a copy for the version of its
 * test network this code runs on, DFX test network v2; another version of the standard has other values.
 *
 * The key types of the demo leaf with their flag byte and key length. `secp256k1+secp521r1+shrincs` is the triple key
 * of the DFX test network v2 (README.md, "Triple key"): an x-only secp256k1 key (32), an x-only secp521r1 coordinate
 * (66) and a SHRINCS public key (48), flag and key version 0xa7. The two older types stay readable for the records and
 * the isolated mode; the shared mode registers only the triple key.
 */
export const LIVE_KEY_TYPES = {
  secp521r1: { flag: 0xa1, length: 66 },
  'secp256k1+secp521r1': { flag: 0xa3, length: 98 },
  'secp256k1+secp521r1+shrincs': { flag: 0xa7, length: 146 },
} as const;

export type LiveKeyType = keyof typeof LIVE_KEY_TYPES;

/** The only key type of the shared mode (DFX test network v2). */
export const TRIPLE_KEY_TYPE = 'secp256k1+secp521r1+shrincs' satisfies LiveKeyType;
export const TRIPLE_KEY_VERSION = 0xa7;
/** The length of each part of a triple key, in the order of the key. */
export const TRIPLE_K1_KEY_BYTES = 32;
export const TRIPLE_P521_KEY_BYTES = 66;
export const TRIPLE_SHRINCS_KEY_BYTES = 48;
/**
 * The signature of one input of a triple key: BIP-340 (64) || secp521r1 Schnorr (131) || SHRINCS stateless, BIP-363
 * (5777) || SIGHASH_ALL (0x01), exactly 5973 bytes. All three are required; there is no other form.
 */
export const TRIPLE_K1_SIGNATURE_BYTES = 64;
export const TRIPLE_P521_SIGNATURE_BYTES = 131;
export const TRIPLE_SHRINCS_SIGNATURE_BYTES = 5777;
export const TRIPLE_SIGHASH_ALL = 0x01;
export const TRIPLE_SIGNATURE_BYTES =
  TRIPLE_K1_SIGNATURE_BYTES + TRIPLE_P521_SIGNATURE_BYTES + TRIPLE_SHRINCS_SIGNATURE_BYTES + 1;
/** The leaf script of a triple key: OP_PUSHDATA1 0x93, then 0xa7 || key (146), then OP_CHECKSIG: 150 bytes. */
export const TRIPLE_LEAF_PREFIX = '4c93a7';
export const TRIPLE_LEAF_SCRIPT_BYTES = 3 + 146 + 1;
/** The control block of the single leaf of a triple key: leaf version 0xc2 with the parity bit, no path. */
export const TRIPLE_CONTROL_BLOCK = 'c3';

export function isLiveKeyType(value: unknown): value is LiveKeyType {
  return typeof value === 'string' && Object.hasOwn(LIVE_KEY_TYPES, value);
}

/** Whether a stored leaf script is the leaf of a triple key (its prefix and length). */
export function isTripleLeaf(leafScriptHex: string): boolean {
  return (
    leafScriptHex.length === TRIPLE_LEAF_SCRIPT_BYTES * 2 &&
    leafScriptHex.startsWith(TRIPLE_LEAF_PREFIX) &&
    leafScriptHex.endsWith('ac')
  );
}

/** The bytes of a secp521r1 coordinate as 66 bytes: below p = 2^521 - 1, so the top 7 bits are 0 and it is not p. */
function isP521Coordinate(bytes: Bytes): boolean {
  if (bytes.length !== 66 || bytes[0] > 0x01) {
    return false;
  }
  return !(bytes[0] === 0x01 && bytes.subarray(1).every((byte) => byte === 0xff));
}

/**
 * Whether a key fits its type: a secp521r1 key is a 66-byte coordinate below p; a hybrid key is a BIP-340 x-only
 * secp256k1 key that lifts, followed by such a coordinate. Whether a signature of it is valid is judged by the node.
 */
export function isLiveKey(keyType: LiveKeyType, key: Bytes): boolean {
  if (key.length !== LIVE_KEY_TYPES[keyType].length) {
    return false;
  }
  if (keyType === 'secp521r1') {
    return isP521Coordinate(key);
  }
  if (!isXOnlyKey(key.subarray(0, 32)) || !isP521Coordinate(key.subarray(32, 98))) {
    return false;
  }
  // The SHRINCS public key of the triple key: 48 bytes whose structure the node judges; never all zero.
  return keyType === 'secp256k1+secp521r1' || key.subarray(98).some((byte) => byte !== 0);
}

/** A script push of data of at most 255 bytes: the length itself up to 75, else OP_PUSHDATA1 and the length. */
export function pushData(data: Bytes): Bytes {
  return concatBytes(new Uint8Array(data.length <= 75 ? [data.length] : [0x4c, data.length]), data);
}

export type LiveLeaves = {
  flag: number;
  /** Leaf 0: <flag || key> OP_CHECKSIG. */
  leafScript: Bytes;
  /** Its control block in the two-leaf tree: 0xc3 and the hash of leaf 1. */
  controlBlock: Bytes;
  merkleRoot: Bytes;
  scriptPubKey: Bytes;
  address: string;
};

/**
 * The output of a live key: leaf 0 = one push of flag || key, then OP_CHECKSIG; leaf 1 = 144 OP_CHECKSEQUENCEVERIFY
 * OP_DROP and leaf 0; both of leaf version 0xc2; the P2MR root of the two and its `bcrt1z` address.
 */
export function liveOutput(keyType: LiveKeyType, key: Bytes): LiveLeaves {
  const flag = LIVE_KEY_TYPES[keyType].flag;
  const leafScript = concatBytes(pushData(concatBytes(new Uint8Array([flag]), key)), new Uint8Array([0xac]));
  if (keyType === TRIPLE_KEY_TYPE) {
    // The triple key has one leaf and no other path (no timelock leaf): the root is its leaf hash, the control block
    // the single byte 0xc3.
    const single = p2mrOutput({ scriptTree: { script: leafScript, leafVersion: DEMO_LEAF_VERSION } });
    return {
      flag,
      leafScript,
      controlBlock: single.leaves[0].controlBlock,
      merkleRoot: single.merkleRoot,
      scriptPubKey: single.scriptPubKey,
      address: p2mrAddress(single.merkleRoot, 'bcrt'),
    };
  }
  const output = p2mrOutput({
    scriptTree: [
      { script: leafScript, leafVersion: DEMO_LEAF_VERSION },
      { script: concatBytes(fromHex('029000b275'), leafScript), leafVersion: DEMO_LEAF_VERSION },
    ],
  });
  return {
    flag,
    leafScript,
    controlBlock: output.leaves[0].controlBlock,
    merkleRoot: output.merkleRoot,
    scriptPubKey: output.scriptPubKey,
    address: p2mrAddress(output.merkleRoot, 'bcrt'),
  };
}

/** The P2MR address of a burn output: one OP_TRUE leaf of version 0xc0 that anyone may spend; the sync mines to it. */
export const BURN_ADDRESS = p2mrAddress(leafHash(new Uint8Array([0x51]), TAPSCRIPT_LEAF_VERSION), 'bcrt');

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

/** The fee rate of a payment of a triple key, sats per virtual byte. */
export const TRIPLE_FEE_RATE_SAT_PER_VB = 1;

/**
 * The virtual size of a signed payment of a triple key with `inputs` inputs and `outputs` P2MR outputs: every witness
 * is exactly [signature (5973), leaf script (150), control block (1)], so the size is known before it is signed.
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

/**
 * The fee of a payment of a triple key: its exact virtual size at `TRIPLE_FEE_RATE_SAT_PER_VB`, at least the fee of the
 * older key types (`floor`). A flat 1000 sats would be below 0.1 sat/vB for eight inputs of about 1.6 kvB each.
 */
export function tripleFeeSats(inputs: number, outputs: number, floor: number): number {
  return Math.max(floor, tripleVsize(inputs, outputs) * TRIPLE_FEE_RATE_SAT_PER_VB);
}

/**
 * Whether a witness is exactly [signature, leaf script, control block] of the triple key's prepared leaf: a signature
 * of exactly `TRIPLE_SIGNATURE_BYTES` ending in SIGHASH_ALL, the stored leaf and the control block 0xc3. Whether the
 * three signatures are valid is judged by the node.
 */
export function isTripleWitness(witness: readonly Bytes[], leafScriptHex: string, controlBlockHex: string): boolean {
  return (
    isTripleLeaf(leafScriptHex) &&
    controlBlockHex === TRIPLE_CONTROL_BLOCK &&
    witness.length === 3 &&
    witness[0].length === TRIPLE_SIGNATURE_BYTES &&
    witness[0][TRIPLE_SIGNATURE_BYTES - 1] === TRIPLE_SIGHASH_ALL &&
    toHex(witness[1]) === leafScriptHex &&
    toHex(witness[2]) === controlBlockHex
  );
}

/** The txid of a transaction: the double SHA-256 of its serialization without witness data, byte-reversed, hex. */
export function txidOf(tx: Transaction): string {
  return toHex(sha256(sha256(serializeTransaction(tx))).reverse());
}
