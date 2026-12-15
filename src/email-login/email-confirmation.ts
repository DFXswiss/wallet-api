import { Injectable } from '@nestjs/common';
import { createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { decodeBase64Url } from '../encrypted-secret/encrypted-secret.format';
import { PasskeyService } from '../passkey/passkey.service';
import { EmailLoginLimiter } from './email-login-limiter';
import { kdfView } from './email-login.format';

/**
 * The transaction confirmation of an e-mail account (README.md, "E-mail login", "Transaction confirmation"): the
 * `PasswordConfirmations` provider of DFXswiss/wallet-api#176 (`src/bitcoin/transaction-confirmations.ts` there, feature
 * `transactionPasskeyConfirmation`). #176 decides which payment is confirmed (the 32-byte `digest` of its blockchain,
 * prepareId and txid), the account and session, when it is checked, and that the confirmation is used up in the
 * database transaction that queues the payment. This provider owns the rest: the key, its storage, the algorithm, the
 * signed message, the challenge and its purpose, and the throttle of wrong signatures.
 *
 * The device derives an Ed25519 key from the wallet password (the 32-byte private key `HKDF-SHA-256(loginKey, salt
 * empty, info "dfx-wallet-email-confirm-v1")`, with `loginKey` the Argon2id output of the login proof) and registers
 * only its public key (`email_login.confirm_public_key`). It signs the UTF-8 text
 * `dfx-wallet-email-transaction-confirmation:v1`, a line feed, then the 64 bytes of a one-time challenge of this
 * provider: 32 random bytes followed by the digest, so the signature covers the challenge and the digest. This service
 * verifies with Node's own crypto; it derives no key and adds no library.
 *
 * Until #176 is on `develop` the interface types below are local copies, structurally identical to #176's, and there is
 * no token here: whichever of #176 and #183 merges second imports `PASSWORD_CONFIRMATIONS`, `PasswordConfirmations`,
 * `VerifiedPasswordConfirmation` and `QueryRunnerLike` from `src/bitcoin/transaction-confirmations.ts` instead, provides
 * `{ provide: PASSWORD_CONFIRMATIONS, useExisting: EmailConfirmations }` in EmailLoginModule (and exports the token), and
 * imports EmailLoginModule in BitcoinModule.
 */

/** The domain of the signed message, so the key signs nothing that could be read as another message. */
export const EMAIL_CONFIRMATION_SIGNATURE_DOMAIN = 'dfx-wallet-email-transaction-confirmation:v1';

/** The HKDF info of the confirmation key on the device, answered in `keyParameters`. */
export const EMAIL_CONFIRMATION_KEY_INFO = 'dfx-wallet-email-confirm-v1';

/** The version of the key derivation stored with a public key (`confirm_key_version`): 1 is {@link EMAIL_CONFIRMATION_KEY_INFO}. */
export const EMAIL_CONFIRMATION_KEY_VERSION = 1;

const NONCE_BYTES = 32;
const DIGEST_BYTES = 32;
/** A confirmation challenge: 32 random bytes, then the 32-byte digest of the payment. */
const CHALLENGE_BYTES = NONCE_BYTES + DIGEST_BYTES;
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Anything that runs a query in the caller's transaction (#176's `QueryRunnerLike`). */
export type QueryRunnerLike = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

/** #176's `VerifiedPasswordConfirmation`: a checked, not yet used confirmation of an e-mail account. */
export type VerifiedPasswordConfirmation = {
  kind: 'password';
  challengeId: string;
  walletAccountId: string;
  sessionKey: string;
};

/** What this provider carries from the check to the use: the challenge, and the key it verified under. */
export type VerifiedEmailConfirmation = VerifiedPasswordConfirmation & { challenge: string; confirmPublicKey: Buffer };

/** #176's `PasswordConfirmations`, structurally identical (README.md, "E-mail login", "Transaction confirmation"). */
export interface PasswordConfirmations {
  isPasswordAccount(walletAccountId: string): Promise<boolean>;
  beginConfirmation(input: {
    accountId: string;
    sessionKey: string;
    client: ClientKeys | null;
    digest: Uint8Array;
  }): Promise<{ challengeId: string; challenge: string; keyParameters?: Record<string, unknown> }>;
  verifyConfirmation(input: {
    accountId: string;
    sessionKey: string;
    challengeId: unknown;
    digest: Uint8Array;
    signature: unknown;
    client?: ClientKeys | null;
  }): Promise<VerifiedPasswordConfirmation>;
  useConfirmation(runner: QueryRunnerLike, confirmed: VerifiedPasswordConfirmation): Promise<void>;
}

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

/**
 * Uses up a confirmation ($1 challenge id, $2 challenge, $3 account, $4 session key, $5 public key): deletes its
 * unused, unexpired `password-confirm` row of that account and session, only while the account's e-mail row still holds
 * that public key, read `FOR SHARE`: a password change, which holds the row `FOR UPDATE`, makes the use wait and then
 * refuse.
 */
export const USE_PASSWORD_CONFIRMATION_SQL = `WITH "current" AS (
  SELECT 1 FROM "email_login" WHERE "wallet_account_id" = $3 AND "confirm_public_key" = $5 FOR SHARE
), "used" AS (
  DELETE FROM "passkey_challenge"
  WHERE "id" = $1 AND "purpose" = 'password-confirm' AND "challenge" = $2 AND "wallet_account_id" = $3
    AND "session_key" = $4 AND "used_at" IS NULL AND "expires_at" > clock_timestamp()
    AND EXISTS (SELECT 1 FROM "current")
  RETURNING "id"
)
SELECT count(*)::int AS "count" FROM "used"`;

/** The e-mail row of an account that has never had a passkey credential, not even a revoked one. */
const PASSWORD_ACCOUNT_SQL = `SELECT "e"."email_key", "e"."auth_kdf", "e"."confirm_public_key" FROM "email_login" "e"
WHERE "e"."wallet_account_id" = $1
  AND NOT EXISTS (SELECT 1 FROM "passkey_credential" "c" WHERE "c"."wallet_account_id" = $1)`;

type PasswordAccountRow = { email_key: Buffer; auth_kdf: Record<string, unknown>; confirm_public_key: Buffer | null };

@Injectable()
export class EmailConfirmations implements PasswordConfirmations {
  constructor(
    private readonly dataSource: DataSource,
    private readonly limiter: EmailLoginLimiter,
    private readonly passkeys: PasskeyService,
    private readonly features: WalletFeatures,
  ) {}

  /**
   * True only for an account with e-mail login that has never had a passkey credential, decided from the database,
   * whatever the switches say (so an e-mail account is never checked as a passkey account).
   */
  async isPasswordAccount(walletAccountId: string): Promise<boolean> {
    return (await this.passwordAccount(walletAccountId)) !== undefined;
  }

  /**
   * In `confirm/begin`, once #176 has checked the prepared payment: stores the challenge `32 random bytes ‖ digest`
   * (purpose `password-confirm`, bound to the account and the session, 5 minutes, single use, the limits of a revoke
   * challenge) and answers `{ challengeId, challenge, keyParameters }` with `keyParameters` =
   * `{ kdf, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' }`, `kdf` the account's `auth_kdf` in canonical
   * order. Refusals: 403 `WalletFeatureDisabled` while `emailPasswordLogin` or `passwordWallet` is off; 409
   * `EmailAccountRequired` for an account that is no e-mail account; 409 `ConfirmationKeyMissing` for one without a
   * public key (it signs in again with `confirmPublicKey`); 400 `TransactionConfirmationInvalid` for a digest that is
   * not 32 bytes; 429 `ChallengeRateLimited`; 503 `ChallengeLockBusy` with `retryAfter` 2.
   */
  async beginConfirmation(input: {
    accountId: string;
    sessionKey: string;
    client: ClientKeys | null;
    digest: Uint8Array;
  }): Promise<{ challengeId: string; challenge: string; keyParameters: Record<string, unknown> }> {
    this.features.assertEnabled('emailPasswordLogin');
    this.features.assertEnabled('passwordWallet');
    const account = await this.passwordAccount(input.accountId);
    if (!account) {
      throw walletError(409, 'EmailAccountRequired');
    }
    if (!account.confirm_public_key) {
      throw walletError(409, 'ConfirmationKeyMissing');
    }
    if (input.digest.length !== DIGEST_BYTES) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    const challenge = Buffer.concat([randomBytes(NONCE_BYTES), Buffer.from(input.digest)]).toString('base64url');
    try {
      const challengeId = await this.passkeys.storePasswordConfirmation(
        input.accountId,
        input.sessionKey,
        input.client,
        challenge,
      );
      return {
        challengeId,
        challenge,
        keyParameters: { kdf: kdfView(account.auth_kdf), algorithm: 'Ed25519', keyInfo: EMAIL_CONFIRMATION_KEY_INFO },
      };
    } catch (error) {
      if ((error as { getResponse?: () => { code?: unknown } }).getResponse?.().code === 'ChallengeLockBusy') {
        throw walletError(503, 'ChallengeLockBusy', { retryAfter: 2 });
      }
      throw error;
    }
  }

  /**
   * In submit, before the spend lock, with the submit's `confirmation: { challengeId, signature }`. Every refusal is
   * 400 `TransactionConfirmationInvalid`: the switches off, a `challengeId` that is no UUID, an account that is no
   * e-mail account or has no public key, no unused and unexpired `password-confirm` challenge of this account and
   * session that ends with exactly `digest` (none of these counted), and a signature that is not 64 bytes of canonical
   * base64url or does not verify under the stored public key (counted in the failure throttle of the e-mail login).
   * While that throttle holds the address or the client: 429 `EmailLoginRateLimited` with `retryAfter`. Nothing is
   * used up.
   */
  async verifyConfirmation(input: {
    accountId: string;
    sessionKey: string;
    challengeId: unknown;
    digest: Uint8Array;
    signature: unknown;
    client?: ClientKeys | null;
  }): Promise<VerifiedEmailConfirmation> {
    const invalid = () => walletError(400, 'TransactionConfirmationInvalid');
    const client = input.client ?? null;
    if (!this.features.isEnabled('emailPasswordLogin') || !this.features.isEnabled('passwordWallet')) {
      throw invalid();
    }
    if (typeof input.challengeId !== 'string' || !UUID_PATTERN.test(input.challengeId)) {
      throw invalid();
    }
    const account = await this.passwordAccount(input.accountId);
    if (!account?.confirm_public_key) {
      throw invalid();
    }
    const throttleKey = account.email_key.toString('hex');
    const retryAfter = this.limiter.retryAfter(throttleKey, client);
    if (retryAfter !== undefined) {
      throw walletError(429, 'EmailLoginRateLimited', { retryAfter });
    }
    const [row]: { challenge: string }[] = await this.dataSource.query(
      `SELECT "challenge" FROM "passkey_challenge"
       WHERE "id" = $1 AND "purpose" = 'password-confirm' AND "wallet_account_id" = $2 AND "session_key" = $3
         AND "used_at" IS NULL AND "expires_at" > clock_timestamp()`,
      [input.challengeId, input.accountId, input.sessionKey],
    );
    const challenge = row ? Buffer.from(row.challenge, 'base64url') : Buffer.alloc(0);
    if (
      challenge.length !== CHALLENGE_BYTES ||
      input.digest.length !== DIGEST_BYTES ||
      !timingSafeEqual(challenge.subarray(NONCE_BYTES), Buffer.from(input.digest))
    ) {
      throw invalid();
    }
    const signature = decodeBase64Url(input.signature);
    if (!signature || !verifyEmailConfirmationSignature(account.confirm_public_key, challenge, signature)) {
      this.limiter.fail(throttleKey, client);
      throw invalid();
    }
    return {
      kind: 'password',
      challengeId: input.challengeId,
      walletAccountId: input.accountId,
      sessionKey: input.sessionKey,
      challenge: row.challenge,
      confirmPublicKey: account.confirm_public_key,
    };
  }

  /**
   * Under the spend lock, right before the payment is queued, in that transaction (`runner`): uses the challenge up, so
   * a payment refused afterwards rolls it back and keeps it until it expires. 400 `TransactionConfirmationInvalid` when
   * it is gone (used by a parallel submit, expired), the public key changed since the check (a password change), or
   * `confirmed` is no confirmation this provider checked.
   */
  async useConfirmation(runner: QueryRunnerLike, confirmed: VerifiedPasswordConfirmation): Promise<void> {
    const { challenge, confirmPublicKey } = confirmed as Partial<VerifiedEmailConfirmation>;
    if (typeof challenge !== 'string' || !Buffer.isBuffer(confirmPublicKey)) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
    const [row] = (await runner.query(USE_PASSWORD_CONFIRMATION_SQL, [
      confirmed.challengeId,
      challenge,
      confirmed.walletAccountId,
      confirmed.sessionKey,
      confirmPublicKey,
    ])) as { count: number }[];
    if (row.count !== 1) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
  }

  private async passwordAccount(walletAccountId: string): Promise<PasswordAccountRow | undefined> {
    const [row]: PasswordAccountRow[] = await this.dataSource.query(PASSWORD_ACCOUNT_SQL, [walletAccountId]);
    return row;
  }
}
