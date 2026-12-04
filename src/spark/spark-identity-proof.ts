import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { WalletErrors } from '../common/wallet-error';
import { SPARK_IDENTITY_PROOF_TITLE } from './spark-session';

/**
 * Proof that the device holds the key of a Spark identity (docs/spark-spike.md, section 9). Before an identity is stored
 * for an account (its Spark address, or a device session), the device signs a challenge that this service issued for
 * that account, that purpose and that identity. The challenge lives in the database (`spark_identity_challenge`); the
 * check is local cryptography, so no endpoint reaches anything but its database.
 */

export type SparkIdentityPurpose = 'address' | 'session';

/** How long an issued challenge may be answered. */
export const SPARK_IDENTITY_CHALLENGE_SECONDS = 120;

export type SparkIdentityChallenge = {
  purpose: SparkIdentityPurpose;
  accountId: string;
  identityPublicKey: string;
  challenge: string;
};

export type SparkIdentityProof = { challenge: string; signature: string };

/**
 * The message of a challenge, as UTF-8 text with `\n` line ends and no final line end. Every line is fixed, so the
 * device can recognise it; it signs one only in its own flow, never as the answer to a sign request (spike, 6.2 and 9).
 */
export function sparkIdentityProofMessage(challenge: SparkIdentityChallenge): string {
  return [
    SPARK_IDENTITY_PROOF_TITLE,
    `purpose: ${challenge.purpose}`,
    `account: ${challenge.accountId}`,
    `identity: ${challenge.identityPublicKey}`,
    `challenge: ${challenge.challenge}`,
  ].join('\n');
}

/** A fresh challenge: 32 random bytes, hex. */
export function newSparkIdentityChallenge(): string {
  return randomBytes(32).toString('hex');
}

// DER prefix of a SubjectPublicKeyInfo of a compressed secp256k1 key (id-ecPublicKey, secp256k1, 33-byte BIT STRING).
const SECP256K1_SPKI_PREFIX = Buffer.from('3036301006072a8648ce3d020106052b8104000a032200', 'hex');

/**
 * True when `signatureHex` is an ECDSA signature over SHA-256 of `message` (UTF-8) by the compressed secp256k1 key
 * `identityPublicKey`, as 64 bytes r || s in hex. This is what `signMessage` of the SDK's Spark signer returns
 * (`ExternalSparkSigner.signMessage`, identity key). Never throws.
 */
export function verifySparkIdentitySignature(
  identityPublicKey: string,
  message: string,
  signatureHex: string,
): boolean {
  if (!/^0[23][0-9a-f]{64}$/.test(identityPublicKey) || !/^[0-9a-f]{128}$/.test(signatureHex)) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([SECP256K1_SPKI_PREFIX, Buffer.from(identityPublicKey, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return verify(
      'sha256',
      Buffer.from(message, 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signatureHex, 'hex'),
    );
  } catch {
    // A key that is not a point of the curve.
    return false;
  }
}

/** Where the challenges are kept: SparkStore over the database of this service. */
export interface SparkIdentityChallengeStore {
  issueIdentityChallenge(
    accountId: string,
    purpose: SparkIdentityPurpose,
    identityPublicKey: string,
    challenge: string,
    lifetimeSeconds: number,
  ): Promise<{ expiresAt: Date }>;
  /** Deletes the account's unexpired challenge of `purpose` for `identityPublicKey` and `challenge`; false if none. */
  takeIdentityChallenge(
    accountId: string,
    purpose: SparkIdentityPurpose,
    identityPublicKey: string,
    challenge: string,
  ): Promise<boolean>;
}

/** Issues challenges and checks proofs; every challenge is taken by the first proof that names it. */
export class SparkIdentityProofs {
  constructor(private readonly store: SparkIdentityChallengeStore) {}

  async issue(accountId: string, purpose: SparkIdentityPurpose, identityPublicKey: string) {
    const identity = identityPublicKey.toLowerCase();
    const challenge = newSparkIdentityChallenge();
    const { expiresAt } = await this.store.issueIdentityChallenge(
      accountId,
      purpose,
      identity,
      challenge,
      SPARK_IDENTITY_CHALLENGE_SECONDS,
    );
    return {
      purpose,
      identityPublicKey: identity,
      challenge,
      message: sparkIdentityProofMessage({ purpose, accountId, identityPublicKey: identity, challenge }),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /**
   * Throws unless `proof` answers an unexpired challenge of the account for `purpose` and `identityPublicKey`, signed by
   * that identity: 400 `SparkIdentityProofRequired` without a proof, 403 `SparkIdentityProofInvalid` otherwise. The
   * challenge is taken before the signature is checked, so a wrong signature cannot be retried against it.
   */
  async verify(
    accountId: string,
    purpose: SparkIdentityPurpose,
    identityPublicKey: string,
    proof: Partial<SparkIdentityProof>,
  ): Promise<void> {
    if (!proof.challenge || !proof.signature) {
      throw WalletErrors.sparkIdentityProofRequired();
    }
    const identity = identityPublicKey.toLowerCase();
    const challenge = proof.challenge.toLowerCase();
    if (!(await this.store.takeIdentityChallenge(accountId, purpose, identity, challenge))) {
      throw WalletErrors.sparkIdentityProofInvalid();
    }
    const message = sparkIdentityProofMessage({ purpose, accountId, identityPublicKey: identity, challenge });
    if (!verifySparkIdentitySignature(identity, message, proof.signature.toLowerCase())) {
      throw WalletErrors.sparkIdentityProofInvalid();
    }
  }
}
