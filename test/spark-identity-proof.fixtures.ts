import { createPrivateKey, sign } from 'node:crypto';
import type { SparkIdentityProofs } from '../src/spark/spark-identity-proof';

/**
 * Signs `message` as the SDK's Spark signer does for `signMessage` (ECDSA over SHA-256, 64 bytes r || s, hex) with the
 * secp256k1 secret `scalar`. KEY_G, KEY_2G and KEY_3G of spark-address.fixtures.ts are the keys of 1, 2 and 3.
 */
export function signSparkMessage(scalar: bigint, message: string): string {
  // SEC1 ECPrivateKey without the public key: version 1, the 32-byte secret, parameters secp256k1.
  const secret = Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex');
  const der = Buffer.concat([Buffer.from('302e0201010420', 'hex'), secret, Buffer.from('a00706052b8104000a', 'hex')]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'sec1' });
  return sign('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }).toString('hex');
}

/**
 * A vector of the SDK's own signer (Breez SDK Spark 0.28.3, `defaultExternalSigners` of the test mnemonic
 * "abandon … about", mainnet, account 1): `sparkSigner.signMessage(utf8("hello"))`.
 */
export const SDK_SIGNER_VECTOR = {
  identityPublicKey: '0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5',
  message: 'hello',
  signature:
    '33d68007b6c4675c6280cea9434d1b95c05d6dc3b285b94d2b390774b14ff84943cfe6392d8cda5cbbad55890dcad8e84a25d7dd1f851e6c7dadd729bb0f3176',
};

/** Proofs that accept every proof: for tests of what happens after the proof. */
export function acceptingSparkProofs(): SparkIdentityProofs & { verify: jest.Mock; issue: jest.Mock } {
  return { verify: jest.fn(async () => undefined), issue: jest.fn() } as unknown as SparkIdentityProofs & {
    verify: jest.Mock;
    issue: jest.Mock;
  };
}

/** A proof body for tests that do not check it (`acceptingSparkProofs`). */
export const ANY_SPARK_PROOF = { challenge: 'ab'.repeat(32), signature: 'cd'.repeat(64) };
