import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import * as btc from '@scure/btc-signer';
import { decodeSparkAddress } from '../addresses/spark-address';
import { BitcoinNetwork, bitcoinNetwork, readDestination } from '../bitcoin/bitcoin-network';
import { addressKey } from '../common/address-key';
import { bitcoinAddressNetworks } from '../config/wallet-networks';
import { keccak256 } from '../ens/keccak';
import { hexOf } from '../evm/evm-hex';
import { verifySparkIdentitySignature } from '../spark/spark-identity-proof';
import { SPARK_IDENTITY_PROOF_TITLE } from '../spark/spark-session';
import { personalMessageDigest } from './dfx-proof.signature';

/** Whether `signature` is the one of the key of the address over `message`. Never throws. */
type Verify = (message: string, signature: string) => boolean;

/** How the key of one address signs: the first line of its text, and the check of its signature. */
export type AddressSigning = { title: string; verify: Verify };

export const ADDRESS_PROOF_TITLE = 'DFX wallet: prove address';

const BITCOIN_MAGIC = Buffer.from('\x18Bitcoin Signed Message:\n', 'latin1');
/** BIP-137: the header byte of a P2WPKH signature is this plus the recovery id (0 to 3). */
const P2WPKH_HEADER = 39;

const sha256 = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest();

/** The digest of a text as Bitcoin wallets sign it: double SHA-256 over the prefix, the length and the text. */
export function bitcoinMessageDigest(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const length = bytes.length < 0xfd ? [bytes.length] : [0xfd, bytes.length & 0xff, bytes.length >> 8];
  return sha256(sha256(Buffer.concat([BITCOIN_MAGIC, Buffer.from(length), bytes])));
}

/** The point whose key signed `digest` (r || s, low s only), or undefined. */
function signerPoint(compact: Buffer, recovery: number, digest: Buffer) {
  try {
    const signature = secp256k1.Signature.fromCompact(compact).addRecoveryBit(recovery);
    return signature.hasHighS() ? undefined : signature.recoverPublicKey(digest);
  } catch {
    return undefined;
  }
}

/** BIP-137 of a P2WPKH address: base64 of the header byte 39 to 42, r and s. */
const verifyP2wpkh =
  (network: BitcoinNetwork, address: string): Verify =>
  (message, signature) => {
    if (!/^[A-Za-z0-9+/]{87}=$/.test(signature)) {
      return false;
    }
    const bytes = Buffer.from(signature, 'base64');
    const recovery = bytes[0] - P2WPKH_HEADER;
    if (recovery < 0 || recovery > 3) {
      return false;
    }
    const point = signerPoint(bytes.subarray(1), recovery, bitcoinMessageDigest(message));
    return point !== undefined && btc.p2wpkh(point.toRawBytes(true), network.params).address === address;
  };

/** `personal_sign` (EIP-191): r, s and v (27 or 28) as 0x hex. */
const verifyEvm =
  (address: string): Verify =>
  (message, signature) => {
    if (!/^0x[0-9a-f]{128}(1b|1c)$/i.test(signature)) {
      return false;
    }
    const bytes = Buffer.from(signature.slice(2), 'hex');
    const point = signerPoint(bytes.subarray(0, 64), bytes[64] - 27, personalMessageDigest(message));
    return point !== undefined && hexOf(keccak256(point.toRawBytes(false).subarray(1)).subarray(12)) === address;
  };

/**
 * How the key of `address` signs a text, for the kinds of address this service can check by itself: P2WPKH, EVM and
 * Spark; undefined for every other one. The text of a Spark address has the title of the Spark identity proof, because
 * the same key signs both: the sync service forwards no text with that title to a device (`sign-bridge.ts`).
 */
export function addressSigning(address: string): AddressSigning | undefined {
  const key = addressKey(address);
  if (/^0x[0-9a-f]{40}$/.test(key)) {
    return { title: ADDRESS_PROOF_TITLE, verify: verifyEvm(key) };
  }
  const spark = decodeSparkAddress(key);
  if (spark) {
    return {
      title: SPARK_IDENTITY_PROOF_TITLE,
      verify: (message, signature) => verifySparkIdentitySignature(spark.identityPublicKey, message, signature),
    };
  }
  const network = bitcoinNetwork(bitcoinAddressNetworks(key)[0] ?? '');
  const decoded = network && readDestination(network, key);
  if (!network || !decoded || decoded === 'wrongNetwork' || decoded.type !== 'wpkh') {
    return undefined;
  }
  return { title: ADDRESS_PROOF_TITLE, verify: verifyP2wpkh(network, decoded.address) };
}

/**
 * The text the key of an address signs, as UTF-8 with `\n` line ends and no final one. Every line is fixed, so the
 * device recognises it; the address is in the letter case of the request.
 */
export function addressProofMessage(
  title: string,
  { accountId, address, challenge }: { accountId: string; address: string; challenge: string },
): string {
  return [title, 'purpose: dfx-proof', `account: ${accountId}`, `address: ${address}`, `challenge: ${challenge}`].join(
    '\n',
  );
}
