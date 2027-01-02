import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256 } from '../ens/keccak';
import { Hex } from '../evm/evm-hex';

/**
 * The text that is signed for an address: the configured message, directly followed by the address in the letter case of
 * the request. The DFX API builds the same text, so a change of its form belongs here alone.
 */
export const proofText = (message: string, address: string): string => `${message}${address}`;

/** The digest of a text as `personal_sign` signs it (EIP-191, version 0x45). */
export function personalMessageDigest(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  return keccak256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${bytes.length}`), bytes]));
}

/** The `personal_sign` signature of a text: r, s and v (27 or 28), 65 bytes in hex. */
export function signPersonalMessage(text: string, privateKey: string): Hex {
  const signature = secp256k1.sign(personalMessageDigest(text), privateKey);
  return `0x${signature.toCompactHex()}${(27 + signature.recovery).toString(16)}`;
}
