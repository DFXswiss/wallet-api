import { p521 } from '@noble/curves/nist';
import { Bytes, concatBytes, taggedHash, toHex } from './p2mr';

/**
 * Verification of Schnorr signatures for secp521r1, by its draft in the standard (drafts.ts). Points and signatures start with
 * a header byte: bit 0 is bit 520 of X, bit 1 the parity of Y, bit 2 bit 520 of the scalar, bit 3 marks a point, bit 4 a
 * scalar. The challenge is 256 bits of SHA256, tagged. Curve arithmetic is `@noble/curves`; public data only.
 */
export const P521_PUBLIC_KEY_BYTES = 66;
export const P521_SIGNATURE_BYTES = 131;

const POINT_HEADER = 0x08;
const SCALAR_HEADER = 0x10;

const { Point } = p521;
const { Fp, Fn } = Point;
type P521Point = InstanceType<typeof Point>;

/** 2^520 when `bit` is set, plus the 65 bytes. */
function integer(bit: number, low: Bytes): bigint {
  return (BigInt(bit) << 520n) + BigInt(`0x${toHex(low)}`);
}

/** The point of a 66-byte encoding, or undefined: a wrong header byte, X not below p, or X of no point. */
export function p521Point(encoded: Bytes): P521Point | undefined {
  const header = encoded[0];
  if (encoded.length !== P521_PUBLIC_KEY_BYTES || header < POINT_HEADER || header > (POINT_HEADER | 3)) {
    return undefined;
  }
  const x = integer(header & 1, encoded.subarray(1));
  if (x >= Fp.ORDER) {
    return undefined;
  }
  const { a, b } = Point.CURVE();
  let y: bigint;
  try {
    y = Fp.sqrt(Fp.add(Fp.mul(Fp.add(Fp.sqr(x), a), x), b));
  } catch {
    // Not a square: no point has this X.
    return undefined;
  }
  return Point.fromAffine({ x, y: Number(y & 1n) === ((header >> 1) & 1) ? y : Fp.neg(y) });
}

/** Whether a 131-byte signature of a message of any length is valid for a 66-byte public key. */
export function verifyP521Schnorr(signature: Bytes, message: Bytes, publicKey: Bytes): boolean {
  const header = signature[0];
  if (
    signature.length !== P521_SIGNATURE_BYTES ||
    header < (POINT_HEADER | SCALAR_HEADER) ||
    header > (POINT_HEADER | SCALAR_HEADER | 7)
  ) {
    return false;
  }
  const encodedNonce = concatBytes(
    new Uint8Array([header & (POINT_HEADER | 3)]),
    signature.subarray(1, P521_PUBLIC_KEY_BYTES),
  );
  const nonce = p521Point(encodedNonce);
  const key = p521Point(publicKey);
  const s = integer((header >> 2) & 1, signature.subarray(P521_PUBLIC_KEY_BYTES));
  if (!nonce || !key || s >= Fn.ORDER) {
    return false;
  }
  // 256 bits, so below the order of the group: no reduction.
  const e = BigInt(`0x${toHex(taggedHash('secp521r1-schnorr/challenge', encodedNonce, publicKey, message))}`);
  return Point.BASE.multiplyUnsafe(s).equals(nonce.add(key.multiplyUnsafe(e)));
}
