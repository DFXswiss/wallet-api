import { p521 } from '@noble/curves/nist';
import { Bytes, concatBytes, fromHex, taggedHash, toHex } from '../../src/waystone/p2mr';

/**
 * Signing of the secp521r1 draft (docs/waystone-rules.md, "Sources") with the nonce function xSHA256, for the tests only:
 * the service verifies and never signs. Keys and signatures are those of the draft: a header byte and 65 bytes each.
 */
const { Point } = p521;
type P521Point = ReturnType<typeof Point.fromAffine>;

function bytes(value: bigint, length: number): Bytes {
  return fromHex(value.toString(16).padStart(length * 2, '0'));
}

function integer(data: Bytes): bigint {
  return BigInt(`0x${toHex(data)}`);
}

/** The low 520 bits of a value, and bit 520. */
function split(value: bigint): [number, Bytes] {
  return [Number(value >> 520n), bytes(value & ((1n << 520n) - 1n), 65)];
}

function encodePoint(point: P521Point): Bytes {
  const { x, y } = point.toAffine();
  const [high, low] = split(x);
  return concatBytes(new Uint8Array([0x08 | high | (Number(y & 1n) << 1)]), low);
}

/** `xSHA256`: tagged hashes of the message with its length before it and the number of the block after it. */
function xSha256(tag: string, message: Bytes, length: number): Bytes {
  const block = (index: number) => taggedHash(tag, bytes(BigInt(message.length), 4), message, bytes(BigInt(index), 4));
  return concatBytes(...Array.from({ length: Math.ceil(length / 32) }, (_, index) => block(index))).slice(0, length);
}

/** The scalar of a 66-byte secret key (header byte 0x10 or 0x14), or an error for any other. */
function secretScalar(secretKey: Bytes): bigint {
  const header = secretKey[0];
  const d = (BigInt((header >> 2) & 1) << 520n) + integer(secretKey.subarray(1));
  if (secretKey.length !== 66 || (header & ~0x04) !== 0x10 || d === 0n || d >= Point.Fn.ORDER) {
    throw new Error('invalid secret key');
  }
  return d;
}

export function p521PublicKey(secretKey: Bytes): Bytes {
  return encodePoint(Point.BASE.multiply(secretScalar(secretKey)));
}

export function signP521(message: Bytes, secretKey: Bytes, auxRand: Bytes): Bytes {
  const d = secretScalar(secretKey);
  const publicKey = p521PublicKey(secretKey);
  const mask = xSha256('secp521r1-schnorr/aux', concatBytes(auxRand, publicKey), 66);
  const masked = bytes(d, 66).map((byte, index) => byte ^ mask[index]);
  const k =
    integer(xSha256('secp521r1-schnorr/nonce', concatBytes(masked, publicKey, message), 66)) & ((1n << 521n) - 1n);
  const nonce = encodePoint(Point.BASE.multiply(k));
  const e = integer(taggedHash('secp521r1-schnorr/challenge', nonce, publicKey, message));
  const [high, low] = split((k + e * d) % Point.Fn.ORDER);
  return concatBytes(new Uint8Array([nonce[0] | 0x10 | (high << 2)]), nonce.slice(1), low);
}
