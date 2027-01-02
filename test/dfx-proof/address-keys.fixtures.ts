import { secp256k1 } from '@noble/curves/secp256k1';
import { addressOf } from '../../simulators/evm/transaction';
import { bitcoinMessageDigest } from '../../src/dfx-proof/address-signature';
import { signPersonalMessage } from '../../src/dfx-proof/dfx-proof.signature';
import { privateKey } from '../bitcoin-fixtures';
import { signSparkMessage } from '../spark-identity-proof.fixtures';

/** Signs a text with the key of an address, as the device does. */
export type SignText = (text: string) => string;

/** BIP-137 with the P2WPKH key `seed` of test/bitcoin-fixtures.ts. */
export const bitcoinKey =
  (seed: number): SignText =>
  (text) => {
    const signature = secp256k1.sign(bitcoinMessageDigest(text), privateKey(seed));
    return Buffer.from([39 + signature.recovery, ...signature.toCompactRawBytes()]).toString('base64');
  };

export const evmAddress = (seed: number): string => addressOf(secp256k1.getPublicKey(privateKey(seed), false));

export const evmKey =
  (seed: number): SignText =>
  (text) =>
    signPersonalMessage(text, Buffer.from(privateKey(seed)).toString('hex'));

/** The identity key with the secret `scalar`; 1 is the one of VALID_SPARK_ADDRESS. */
export const sparkKey =
  (scalar: bigint): SignText =>
  (text) =>
    signSparkMessage(scalar, text);
