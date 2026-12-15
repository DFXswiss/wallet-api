import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';

/**
 * The prepared payment a transaction confirmation is bound to (feature `transactionPasskeyConfirmation`, README.md,
 * "Transaction confirmation"): its blockchain, its `prepareId` and the txid of its unsigned transaction. The txid commits
 * to every input and every output (destination, amount, change, fee), so a confirmation of this payment confirms
 * exactly what the device signs and nothing else.
 */
export type ConfirmationTarget = { blockchain: string; prepareId: string; txid: string };

/** The domain of the digest, so a confirmation challenge can never be read as the challenge of another ceremony. */
export const CONFIRMATION_DOMAIN = 'dfx-wallet-transaction-confirmation:v1';
const NONCE_BYTES = 32;
const DIGEST_BYTES = 32;

/** SHA-256 of the domain and the target, one field per line. */
export function confirmationDigest(target: ConfirmationTarget): Buffer {
  return createHash('sha256')
    .update(
      [CONFIRMATION_DOMAIN, target.blockchain, target.prepareId.toLowerCase(), target.txid.toLowerCase()].join('\n'),
    )
    .digest();
}

/**
 * The WebAuthn challenge of a confirmation: 32 random bytes, then the digest of the target. The passkey signs the
 * client data that holds this challenge, so the assertion itself commits to the prepared payment; the random part keeps
 * every challenge single and unpredictable.
 */
export function confirmationChallenge(
  target: ConfirmationTarget,
  nonce: Buffer = randomBytes(NONCE_BYTES),
): Uint8Array<ArrayBuffer> {
  if (nonce.length !== NONCE_BYTES) {
    throw new Error(`A confirmation nonce has ${NONCE_BYTES} bytes`);
  }
  const bytes = new Uint8Array(new ArrayBuffer(NONCE_BYTES + DIGEST_BYTES));
  bytes.set(nonce, 0);
  bytes.set(confirmationDigest(target), NONCE_BYTES);
  return bytes;
}

/** True when the stored challenge (base64url) is a confirmation challenge of exactly this target. */
export function challengeConfirms(storedChallenge: string, target: ConfirmationTarget): boolean {
  const bytes = Buffer.from(storedChallenge, 'base64url');
  if (bytes.length !== NONCE_BYTES + DIGEST_BYTES) {
    return false;
  }
  return timingSafeEqual(bytes.subarray(NONCE_BYTES), confirmationDigest(target));
}

/**
 * The domain of the signature an e-mail account makes over a confirmation challenge (README.md, "Transaction
 * confirmation", "E-mail accounts"), so the key signs nothing that could be read as another message.
 */
export const EMAIL_CONFIRMATION_SIGNATURE_DOMAIN = 'dfx-wallet-email-transaction-confirmation:v1';

/** The message an e-mail account signs: the UTF-8 domain, a line feed, then the 64 challenge bytes. */
export function emailConfirmationMessage(challenge: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${EMAIL_CONFIRMATION_SIGNATURE_DOMAIN}\n`, 'utf8'), challenge]);
}

/**
 * Verifies the Ed25519 signature of an e-mail account over a confirmation challenge with the account's stored public key
 * (32 raw bytes). False for a key, challenge or signature of the wrong length and for every signature that does not
 * verify; never throws. Ed25519 is verified with Node's own crypto, without a library.
 */
export function verifyEmailConfirmationSignature(publicKey: Buffer, challenge: Buffer, signature: Buffer): boolean {
  if (publicKey.length !== 32 || challenge.length !== NONCE_BYTES + DIGEST_BYTES || signature.length !== 64) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.toString('base64url') },
      format: 'jwk',
    });
    return verify(null, emailConfirmationMessage(challenge), key, signature);
  } catch {
    return false;
  }
}
