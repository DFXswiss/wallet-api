import { createPublicKey, verify } from 'node:crypto';

/**
 * The signature of the transaction confirmation of an e-mail account (README.md, "E-mail login", "Transaction
 * confirmation"; the contract of DFXswiss/wallet-api#176, README "Transaction confirmation", "E-mail accounts"). The
 * device derives an Ed25519 key from the wallet password (`HKDF-SHA-256(loginKey, salt empty, info
 * "dfx-wallet-email-confirm-v1")` as the 32-byte private key) and signs the one-time challenge #176 binds to one payment
 * and one session. This service stores only the public key and verifies with Node's own crypto: it derives no key and
 * adds no library.
 *
 * The domain and the message are exactly those of `src/passkey/transaction-confirmation.ts` of #176
 * (`EMAIL_CONFIRMATION_SIGNATURE_DOMAIN`, `emailConfirmationMessage`, `verifyEmailConfirmationSignature`); whichever of
 * #176 and #183 merges second keeps one of the two copies.
 */

/** The domain of the signed message, so the key signs nothing that could be read as another message. */
export const EMAIL_CONFIRMATION_SIGNATURE_DOMAIN = 'dfx-wallet-email-transaction-confirmation:v1';

/** The HKDF info of the confirmation key on the device, answered in `keyParameters`. */
export const EMAIL_CONFIRMATION_KEY_INFO = 'dfx-wallet-email-confirm-v1';

/** The version of the key derivation stored with a public key (`confirm_key_version`): 1 is {@link EMAIL_CONFIRMATION_KEY_INFO}. */
export const EMAIL_CONFIRMATION_KEY_VERSION = 1;

/** A confirmation challenge of #176: 32 random bytes, then the 32-byte digest of the payment. */
const CHALLENGE_BYTES = 64;
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

/** The message an e-mail account signs: the UTF-8 domain, a line feed, then the 64 challenge bytes. */
export function emailConfirmationMessage(challenge: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${EMAIL_CONFIRMATION_SIGNATURE_DOMAIN}\n`, 'utf8'), challenge]);
}

/**
 * Verifies the Ed25519 signature of an e-mail account over a confirmation challenge with the account's stored public key
 * (32 raw bytes). False for a key, challenge or signature of the wrong length and for every signature that does not
 * verify; never throws.
 */
export function verifyEmailConfirmationSignature(publicKey: Buffer, challenge: Buffer, signature: Buffer): boolean {
  if (
    publicKey.length !== PUBLIC_KEY_BYTES ||
    challenge.length !== CHALLENGE_BYTES ||
    signature.length !== SIGNATURE_BYTES
  ) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.toString('base64url') },
      format: 'jwk',
    });
    return verify(null, emailConfirmationMessage(challenge), key, signature);
  } catch {
    /* istanbul ignore next -- a guard: Node imports every 32-byte Ed25519 public key and verify answers false, but a
       refusal of a future OpenSSL must not turn a wrong key into a 500 */
    return false;
  }
}
