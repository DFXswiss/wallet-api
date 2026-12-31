import { Bytes, concatBytes, equalBytes, sha256 } from './p2mr';

/**
 * Verification of SHRINCS signatures, BIP 363 at the commit of the standard (drafts.ts): the stateless component (SLH-DSA with
 * SHA-256, 5 layers of height 9, 10 FORS trees of height 13) and the stateful one (WOTS+C leaves of an FXMSS tree). The
 * first byte of a signature, the indicator, says which: 0xff is stateless, any other value the height of the leaf.
 * Public data only; the names are those of the draft.
 */
export const SHRINCS_PUBLIC_KEY_BYTES = 48;
export const SHRINCS_STATELESS_INDICATOR = 0xff;
export const SHRINCS_STATELESS_SIGNATURE_BYTES = 5777;
export const SHRINCS_STATEFUL_SIGNATURE_BYTES = { min: 548, max: 4615 } as const;

const N = 16;
const CHAIN_BITS = 4;
const CHAIN_END = 2 ** CHAIN_BITS - 1;
/** Stateless component. */
const LAYERS = 5;
const XMSS_HEIGHT = 9;
const XMSS_LEAVES = 2 ** XMSS_HEIGHT;
const FORS_TREES = 10;
const FORS_HEIGHT = 13;
const FORS_DIGEST_BYTES = 17;
const TREE_INDEX_BYTES = 5;
const TREE_INDEX_BITS = 36n;
const FORS_SIGNATURE_BYTES = FORS_TREES * (FORS_HEIGHT + 1) * N;
const MESSAGE_CHAINS = 32;
const CHECKSUM_CHAINS = 3;
const TW_CHAINS = MESSAGE_CHAINS + CHECKSUM_CHAINS;
const XMSS_SIGNATURE_BYTES = (TW_CHAINS + XMSS_HEIGHT) * N;
/** Stateful component. */
const FXMSS_HEIGHT = 255;
const FXMSS_INDEX_BITS = 32;
const C_CHAINS = 32;
const C_CONSTANT_SUM = 240;

/** The address types of the tweaked hashes. */
const TYPE = {
  wotsTwHash: 0,
  wotsTwPk: 1,
  xmssTree: 2,
  forsTree: 3,
  forsRoots: 4,
  wotsCHash: 16,
  wotsCPk: 17,
  fxmssTree: 18,
  wotsCGrind: 22,
} as const;

/** The block that starts every tweaked hash, `pk_seed || zeros(48)`, and the 22 bytes of the address after it. */
const ADRS_AT = 64;
const ADRS_BYTES = 22;
/** The bytes of the address before its three words: height or layer (1), index (8), type (1). */
const ADRS_PREFIX_BYTES = 10;

/** The tweaked hashes of one public seed: `SHA256(pk_seed || zeros(48) || ADRS || M)`, its first 16 bytes. */
class TweakedHash {
  private readonly head = new Uint8Array(ADRS_AT + ADRS_BYTES);
  private readonly view = new DataView(this.head.buffer);

  constructor(pkSeed: Bytes) {
    this.head.set(pkSeed);
  }

  private address(height: number, index: bigint, type: number): void {
    this.view.setUint8(ADRS_AT, height);
    this.view.setBigUint64(ADRS_AT + 1, index);
    this.view.setUint8(ADRS_AT + 9, type);
  }

  hash(height: number, index: bigint, type: number, words: [number, number, number], ...message: Bytes[]): Bytes {
    this.address(height, index, type);
    words.forEach((word, at) => this.view.setUint32(ADRS_AT + ADRS_PREFIX_BYTES + 4 * at, word));
    return sha256(this.head, ...message).slice(0, N);
  }

  /** `H_grind`, which takes only the first 10 bytes of the address. */
  grind(height: number, index: bigint, digest: Bytes, counter: Bytes): Bytes {
    this.address(height, index, TYPE.wotsCGrind);
    return sha256(this.head.subarray(0, ADRS_AT + ADRS_PREFIX_BYTES), digest, new Uint8Array(8), counter).slice(0, N);
  }
}

/** The 4-bit digits of bytes, most significant first. */
function nibbles(bytes: Bytes): number[] {
  return [...bytes].flatMap((byte) => [byte >> 4, byte & 0x0f]);
}

/** The first `count` groups of `bits` bits of bytes, most significant first (`base_2b`). */
function bitGroups(bytes: Bytes, bits: number, count: number): number[] {
  const value = bigEndian(bytes);
  const total = BigInt(bytes.length * 8);
  const mask = (1n << BigInt(bits)) - 1n;
  return Array.from({ length: count }, (_, index) => Number((value >> (total - BigInt(bits * (index + 1)))) & mask));
}

function bigEndian(bytes: Bytes): bigint {
  return bytes.reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);
}

/** The 16-byte node at `index`. */
function node(bytes: Bytes, index: number): Bytes {
  return bytes.subarray(index * N, (index + 1) * N);
}

/** `0x00 || len(ctx) || ctx`, the domain separation both components put before the message. */
function context(ctx: Bytes): Bytes {
  return concatBytes(new Uint8Array([0, ctx.length]), ctx);
}

/** The FORS public key a signature leads to. */
function forsPublicKey(hash: TweakedHash, signature: Bytes, digest: Bytes, tree: bigint, keypair: number): Bytes {
  const roots = bitGroups(digest, FORS_HEIGHT, FORS_TREES).map((group, fors) => {
    const part = signature.subarray(fors * (FORS_HEIGHT + 1) * N);
    const index = fors * 2 ** FORS_HEIGHT + group;
    let value = hash.hash(0, tree, TYPE.forsTree, [keypair, 0, index], node(part, 0));
    for (let level = 0; level < FORS_HEIGHT; level++) {
      const sibling = node(part, level + 1);
      const pair = (index >> level) & 1 ? [sibling, value] : [value, sibling];
      value = hash.hash(0, tree, TYPE.forsTree, [keypair, level + 1, index >> (level + 1)], ...pair);
    }
    return value;
  });
  return hash.hash(0, tree, TYPE.forsRoots, [keypair, 0, 0], ...roots);
}

/** The root of the XMSS tree a WOTS-TW signature of a 16-byte message and its authentication path lead to. */
function xmssRoot(
  hash: TweakedHash,
  signature: Bytes,
  message: Bytes,
  layer: number,
  tree: bigint,
  leaf: number,
): Bytes {
  const digits = nibbles(message);
  const checksum = MESSAGE_CHAINS * CHAIN_END - digits.reduce((sum, digit) => sum + digit, 0);
  digits.push(checksum >> 8, (checksum >> 4) & 0x0f, checksum & 0x0f);
  const tips = digits.map((start, chain) => {
    let value = node(signature, chain);
    for (let step = start; step < CHAIN_END; step++) {
      value = hash.hash(layer, tree, TYPE.wotsTwHash, [leaf, chain, step], value);
    }
    return value;
  });
  let value = hash.hash(layer, tree, TYPE.wotsTwPk, [leaf, 0, 0], ...tips);
  for (let level = 0; level < XMSS_HEIGHT; level++) {
    const sibling = node(signature, TW_CHAINS + level);
    const pair = (leaf >> level) & 1 ? [sibling, value] : [value, sibling];
    value = hash.hash(layer, tree, TYPE.xmssTree, [0, level + 1, leaf >> (level + 1)], ...pair);
  }
  return value;
}

/** `slh_dsa_verify`: the signature without its indicator byte. */
function verifyStateless(signature: Bytes, message: Bytes, ctx: Bytes, pkSeed: Bytes, slRoot: Bytes): boolean {
  const randomizer = signature.subarray(0, N);
  const inner = sha256(randomizer, pkSeed, slRoot, context(ctx), message);
  const digest = sha256(randomizer, pkSeed, inner, new Uint8Array(4));
  const leafAt = FORS_DIGEST_BYTES + TREE_INDEX_BYTES;
  let tree = bigEndian(digest.subarray(FORS_DIGEST_BYTES, leafAt)) & ((1n << TREE_INDEX_BITS) - 1n);
  let leaf = Number(bigEndian(digest.subarray(leafAt, leafAt + 2))) % XMSS_LEAVES;
  const hash = new TweakedHash(pkSeed);
  let value = forsPublicKey(hash, signature.subarray(N), digest.subarray(0, FORS_DIGEST_BYTES), tree, leaf);
  for (let layer = 0; layer < LAYERS; layer++) {
    const part = signature.subarray(N + FORS_SIGNATURE_BYTES + layer * XMSS_SIGNATURE_BYTES);
    value = xmssRoot(hash, part, value, layer, tree, leaf);
    leaf = Number(tree % BigInt(XMSS_LEAVES));
    tree >>= BigInt(XMSS_HEIGHT);
  }
  return equalBytes(value, slRoot);
}

/** The stateful component: the indicator byte is the height of the leaf, so its depth is 255 minus that. */
function verifyStateful(
  signature: Bytes,
  message: Bytes,
  ctx: Bytes,
  pkSeed: Bytes,
  slRoot: Bytes,
  sfRoot: Bytes,
): boolean {
  if (
    signature.length < SHRINCS_STATEFUL_SIGNATURE_BYTES.min ||
    signature.length > SHRINCS_STATEFUL_SIGNATURE_BYTES.max
  ) {
    return false;
  }
  const height = signature[0];
  const depth = FXMSS_HEIGHT - height;
  const randomizer = signature.subarray(1, 1 + N);
  const indexEnd = 1 + N + Math.ceil(Math.min(depth, FXMSS_INDEX_BITS) / 8);
  const index = bigEndian(signature.subarray(1 + N, indexEnd));
  const rest = signature.subarray(indexEnd);
  if (index >> BigInt(depth) !== 0n || rest.length !== 2 + (C_CHAINS + depth) * N) {
    return false;
  }
  const leaf = new Uint8Array(9);
  leaf[0] = height;
  new DataView(leaf.buffer).setBigUint64(1, index);
  const inner = sha256(randomizer, pkSeed, sfRoot, leaf, context(ctx), slRoot, message);
  const digest = sha256(randomizer, pkSeed, inner, leaf);
  const hash = new TweakedHash(pkSeed);
  const digits = nibbles(hash.grind(height, index, digest, rest.subarray(0, 2)));
  if (digits.reduce((sum, digit) => sum + digit, 0) !== C_CONSTANT_SUM) {
    return false;
  }
  const nodes = rest.subarray(2);
  const tips = digits.map((start, chain) => {
    let value = node(nodes, chain);
    for (let step = start; step < CHAIN_END; step++) {
      value = hash.hash(height, index, TYPE.wotsCHash, [0, chain, step], value);
    }
    return value;
  });
  let value = hash.hash(height, index, TYPE.wotsCPk, [0, 0, 0], ...tips);
  let ancestor = index;
  for (let level = 0; level < depth; level++) {
    const sibling = node(nodes, C_CHAINS + level);
    const pair = ancestor & 1n ? [sibling, value] : [value, sibling];
    ancestor >>= 1n;
    value = hash.hash(height + level + 1, ancestor, TYPE.fxmssTree, [0, 0, 0], ...pair);
  }
  return equalBytes(value, sfRoot);
}

/**
 * Whether a signature of any length is valid for a message, a context of at most 255 bytes and a 48-byte public key
 * `pk_seed || sl_root || sf_root` (`shrincs_verify`). Each component binds the root of the other.
 */
export function verifyShrincs(signature: Bytes, message: Bytes, ctx: Bytes, publicKey: Bytes): boolean {
  if (publicKey.length !== SHRINCS_PUBLIC_KEY_BYTES || ctx.length > 255 || signature.length === 0) {
    return false;
  }
  const pkSeed = node(publicKey, 0);
  const slRoot = node(publicKey, 1);
  const sfRoot = node(publicKey, 2);
  if (signature[0] !== SHRINCS_STATELESS_INDICATOR) {
    return verifyStateful(signature, message, ctx, pkSeed, slRoot, sfRoot);
  }
  return (
    signature.length === SHRINCS_STATELESS_SIGNATURE_BYTES &&
    verifyStateless(signature.subarray(1), concatBytes(sfRoot, message), ctx, pkSeed, slRoot)
  );
}
