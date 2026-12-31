import { keccak256 } from '../ens/keccak';
import { Hex, hexOf } from './evm-hex';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO: Hex = `0x${'0'.repeat(40)}`;

/** The address with the upper and lower case of EIP-55. */
export function checksumAddress(address: Hex): Hex {
  const digits = address.slice(2);
  const hash = hexOf(keccak256(Buffer.from(digits))).slice(2);
  return `0x${[...digits].map((digit, at) => (parseInt(hash[at], 16) >= 8 ? digit.toUpperCase() : digit)).join('')}`;
}

/**
 * The address a customer wrote, in lower case; null when it is none. Mixed case is a checksum (EIP-55) and has to be
 * right; one case alone carries none. The zero address belongs to nobody, so it is none either.
 */
export function readEvmAddress(text: string): Hex | null {
  const address = text.toLowerCase() as Hex;
  if (!ADDRESS.test(text) || address === ZERO) {
    return null;
  }
  const digits = text.slice(2);
  const oneCase = digits === digits.toLowerCase() || digits === digits.toUpperCase();
  return oneCase || text === checksumAddress(address) ? address : null;
}
