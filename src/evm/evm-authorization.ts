import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256 } from '../ens/keccak';
import { Hex, bytesOf, hexOf } from './evm-hex';

// The authorizations of a transaction of type 4 (EIP-7702, https://eips.ethereum.org/EIPS/eip-7702): each one that is
// valid raises the nonce of the address that signed it, whoever sent the transaction.

const MAGIC = 0x05;

export type EvmAuthorization = {
  /** 0 is every chain. */
  chainId: bigint;
  /** The contract whose code the signer takes on. */
  address: Hex;
  nonce: bigint;
  yParity: bigint;
  r: bigint;
  s: bigint;
};

function encodeNumber(value: bigint): Buffer {
  if (value > 0n && value < 0x80n) {
    return Buffer.from([Number(value)]);
  }
  const hex = value === 0n ? '' : value.toString(16);
  const bytes = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return Buffer.concat([Buffer.from([0x80 + bytes.length]), bytes]);
}

/** What the signer signs: `keccak256(0x05 || rlp([chain_id, address, nonce]))`. */
export function authorizationDigest({
  chainId,
  address,
  nonce,
}: Pick<EvmAuthorization, 'chainId' | 'address' | 'nonce'>): Buffer {
  const content = Buffer.concat([
    encodeNumber(chainId),
    Buffer.from([0x80 + 20]),
    bytesOf(address),
    encodeNumber(nonce),
  ]);
  // At most 64 bytes, so one byte always holds the length.
  const prefix = content.length < 56 ? [0xc0 + content.length] : [0xf8, content.length];
  return keccak256(Buffer.concat([Buffer.from([MAGIC, ...prefix]), content]));
}

/** The address that signed; null for a signature that is none, or not the canonical one. */
export function authorityOf(authorization: EvmAuthorization): Hex | null {
  const { yParity, r, s } = authorization;
  try {
    const signature = new secp256k1.Signature(r, s).addRecoveryBit(Number(yParity));
    if (signature.hasHighS()) {
      return null;
    }
    const publicKey = signature.recoverPublicKey(authorizationDigest(authorization)).toRawBytes(false);
    return hexOf(keccak256(publicKey.subarray(1)).subarray(12));
  } catch {
    return null;
  }
}
