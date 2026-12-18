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

/** The key types of the demo leaf with their flag byte and key length. */
export const LIVE_KEY_TYPES = {
  secp521r1: { flag: 0xa1, length: 66 },
  'secp256k1+secp521r1': { flag: 0xa3, length: 98 },
} as const;

export type LiveKeyType = keyof typeof LIVE_KEY_TYPES;

export function isLiveKeyType(value: unknown): value is LiveKeyType {
  return typeof value === 'string' && Object.hasOwn(LIVE_KEY_TYPES, value);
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
  return keyType === 'secp521r1'
    ? isP521Coordinate(key)
    : isXOnlyKey(key.subarray(0, 32)) && isP521Coordinate(key.subarray(32));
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

/** The txid of a transaction: the double SHA-256 of its serialization without witness data, byte-reversed, hex. */
export function txidOf(tx: Transaction): string {
  return toHex(sha256(sha256(serializeTransaction(tx))).reverse());
}
