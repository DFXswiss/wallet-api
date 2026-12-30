import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1';
import { bech32m } from '@scure/base';

/**
 * P2MR (Pay to Merkle Root, BIP-360) output construction, as BIP-360 0.13.0 (bitcoin/bips@01b72c1d) defines it: a
 * witness version 2 output whose 32-byte program is the Merkle root of a BIP-341 script tree, with no internal key and
 * no tweak. Pure computation in the process (README.md, "Waystone regtest experiment").
 */

/** The tapscript leaf version (BIP-342), the only one the experiment judges. */
export const TAPSCRIPT_LEAF_VERSION = 0xc0;
/** The witness version of a P2MR output. */
export const P2MR_WITNESS_VERSION = 2;
/** The longest Merkle path a control block may carry (BIP-341, BIP-360). */
export const MAX_TREE_DEPTH = 128;

export type Bytes = Uint8Array;

export function sha256(...parts: Bytes[]): Bytes {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part);
  }
  return new Uint8Array(hash.digest());
}

/** BIP-340 tagged hash: SHA256(SHA256(tag) || SHA256(tag) || data). */
export function taggedHash(tag: string, ...parts: Bytes[]): Bytes {
  const tagHash = sha256(new TextEncoder().encode(tag));
  return sha256(tagHash, tagHash, ...parts);
}

export function concatBytes(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function toHex(bytes: Bytes): string {
  return Buffer.from(bytes).toString('hex');
}

/** Bytes of a hex string the caller has checked (even length, hex digits only). */
export function fromHex(hex: string): Bytes {
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

export function equalBytes(a: Bytes, b: Bytes): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Bitcoin's CompactSize encoding of a length. */
export function compactSize(value: number): Bytes {
  if (value < 0xfd) {
    return new Uint8Array([value]);
  }
  if (value <= 0xffff) {
    return new Uint8Array([0xfd, value & 0xff, value >>> 8]);
  }
  const out = new Uint8Array(5);
  out[0] = 0xfe;
  new DataView(out.buffer).setUint32(1, value, true);
  return out;
}

/** tagged_hash('TapLeaf', leafVersion || compact_size(len(script)) || script). */
export function leafHash(script: Bytes, leafVersion: number): Bytes {
  return taggedHash('TapLeaf', new Uint8Array([leafVersion]), compactSize(script.length), script);
}

/** tagged_hash('TapBranch', a || b) over the lexicographically sorted pair (BIP-341). */
export function branchHash(a: Bytes, b: Bytes): Bytes {
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) <= 0
    ? taggedHash('TapBranch', a, b)
    : taggedHash('TapBranch', b, a);
}

/** A leaf of a script tree, and a tree as BIP-341 writes it: a leaf or a pair of trees. */
export type ScriptLeaf = { script: Bytes; leafVersion: number };
export type ScriptTree = ScriptLeaf | [ScriptTree, ScriptTree];

export type BuiltLeaf = ScriptLeaf & { leafHash: Bytes; controlBlock: Bytes };

/** The Merkle root of a tree and its leaves in depth-first order, each with its control block. */
export function buildTree(tree: ScriptTree): { merkleRoot: Bytes; leaves: BuiltLeaf[] } {
  const walk = (node: ScriptTree): { hash: Bytes; leaves: { leaf: ScriptLeaf; hash: Bytes; path: Bytes[] }[] } => {
    if (!Array.isArray(node)) {
      const hash = leafHash(node.script, node.leafVersion);
      return { hash, leaves: [{ leaf: node, hash, path: [] }] };
    }
    const left = walk(node[0]);
    const right = walk(node[1]);
    return {
      hash: branchHash(left.hash, right.hash),
      leaves: [
        ...left.leaves.map((entry) => ({ ...entry, path: [...entry.path, right.hash] })),
        ...right.leaves.map((entry) => ({ ...entry, path: [...entry.path, left.hash] })),
      ],
    };
  };
  const { hash, leaves } = walk(tree);
  return {
    merkleRoot: hash,
    leaves: leaves.map(({ leaf, hash: leafHashValue, path }) => ({
      script: leaf.script,
      leafVersion: leaf.leafVersion,
      leafHash: leafHashValue,
      // P2MR has no internal key, so the parity bit of P2TR is unused and always 1 (BIP-360, "Script Validation").
      controlBlock: concatBytes(new Uint8Array([leaf.leafVersion | 1]), ...path),
    })),
  };
}

/**
 * A P2MR output from what a construction names: a script tree and nothing else. BIP-360 has no internal key, so a
 * construction that names one is refused, and so is one without a tree.
 */
export function p2mrOutput(given: { internalPubkey?: unknown; scriptTree?: ScriptTree | null }): {
  merkleRoot: Bytes;
  leaves: BuiltLeaf[];
  scriptPubKey: Bytes;
} {
  if (given.internalPubkey !== undefined && given.internalPubkey !== null) {
    throw new Error('P2MR does not support internal pubkeys');
  }
  if (!given.scriptTree) {
    throw new Error('P2MR requires a script tree with at least one leaf');
  }
  const tree = buildTree(given.scriptTree);
  return { ...tree, scriptPubKey: p2mrScriptPubKey(tree.merkleRoot) };
}

/** OP_2 OP_PUSHBYTES_32 <merkle root>. */
export function p2mrScriptPubKey(merkleRoot: Bytes): Bytes {
  return concatBytes(new Uint8Array([0x52, 0x20]), merkleRoot);
}

/** The program of a witness version 2, 32-byte output script, or undefined for any other script. */
export function p2mrProgram(scriptPubKey: Bytes): Bytes | undefined {
  return scriptPubKey.length === 34 && scriptPubKey[0] === 0x52 && scriptPubKey[1] === 0x20
    ? scriptPubKey.slice(2)
    : undefined;
}

/** The bech32m address (BIP-350) of a P2MR output, `bc1z...` with HRP `bc`, `bcrt1z...` with `bcrt`. */
export function p2mrAddress(merkleRoot: Bytes, hrp: 'bc' | 'bcrt'): string {
  return bech32m.encode(hrp, [P2MR_WITNESS_VERSION, ...bech32m.toWords(merkleRoot)]);
}

/** Whether 32 bytes are the x coordinate of a point of secp256k1 (BIP-340 lift_x). */
export function isXOnlyKey(key: Bytes): boolean {
  if (key.length !== 32) {
    return false;
  }
  try {
    schnorr.utils.lift_x(BigInt(`0x${toHex(key)}`));
    return true;
  } catch {
    return false;
  }
}

/** BIP-340 verification of a 64-byte signature; false for a key that does not lift, as for a wrong signature. */
export function verifySchnorr(signature: Bytes, message: Bytes, key: Bytes): boolean {
  return schnorr.verify(signature, message, key);
}
