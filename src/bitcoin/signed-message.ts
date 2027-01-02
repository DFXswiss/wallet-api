import { secp256k1 } from '@noble/curves/secp256k1';
import { createHash } from 'node:crypto';

const PREFIX = Buffer.from('\x18Bitcoin Signed Message:\n', 'latin1');

/** Longest message this service has signed; its length fits one byte of the compact size. */
const MAX_MESSAGE_BYTES = 252;

/** 65 bytes in base64: 87 characters and one `=`. */
const COMPACT_BASE64 = /^[A-Za-z0-9+/]{87}=$/;

/**
 * The header bytes of a signature by a compressed key: 31 to 34 as Bitcoin Core and Electrum write them, 35 to 38 and
 * 39 to 42 as BIP-137 marks P2SH-P2WPKH and P2WPKH. 27 to 30 name an uncompressed key, which no P2WPKH address has.
 */
const FIRST_COMPRESSED_HEADER = 31;
const LAST_HEADER = 42;

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();

/** The hash a Bitcoin signed message signs: double SHA-256 of the prefix, the length and the message (UTF-8). */
export function signedMessageHash(message: string): Buffer {
  const text = Buffer.from(message, 'utf8');
  if (text.length > MAX_MESSAGE_BYTES) {
    throw new Error('signed message is too long');
  }
  return sha256(sha256(Buffer.concat([PREFIX, Buffer.from([text.length]), text])));
}

/**
 * True when `signature` is a Bitcoin signed message over `message` in the compact 65-byte form (base64) by the key of
 * the compressed public key `publicKey`: the key recovered from it is that key. Never throws for a signature.
 */
export function verifySignedMessage(publicKey: Uint8Array, message: string, signature: unknown): boolean {
  if (typeof signature !== 'string' || !COMPACT_BASE64.test(signature)) {
    return false;
  }
  const bytes = Buffer.from(signature, 'base64');
  const header = bytes[0];
  if (header < FIRST_COMPRESSED_HEADER || header > LAST_HEADER) {
    return false;
  }
  const hash = signedMessageHash(message);
  try {
    const recovered = secp256k1.Signature.fromCompact(new Uint8Array(bytes.subarray(1)))
      .addRecoveryBit((header - 27) & 3)
      .recoverPublicKey(new Uint8Array(hash))
      .toRawBytes(true);
    return Buffer.from(recovered).equals(Buffer.from(publicKey));
  } catch {
    // r or s out of range, or no point of the curve.
    return false;
  }
}
