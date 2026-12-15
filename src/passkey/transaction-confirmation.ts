import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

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
