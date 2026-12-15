import { Injectable } from '@nestjs/common';
import { schnorr } from '@noble/curves/secp256k1';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { decodeBase64Url } from '../encrypted-secret/encrypted-secret.format';
import { PasskeyService } from '../passkey/passkey.service';
import { EmailLoginLimiter } from './email-login-limiter';

/**
 * The transaction confirmation of an e-mail account (README.md, "E-mail login", "Transaction confirmation"; owner
 * decisions of 15.12.2026): where a passkey account confirms a payment with a fresh passkey assertion bound to that
 * payment (DFXswiss/wallet-api#176, feature `transactionPasskeyConfirmation`), an e-mail account, which has no passkey,
 * confirms with its wallet password: the device derives a secp256k1 key from the password (apart from the login proof;
 * its public key is the account's `confirm_key`) and signs, with BIP340 Schnorr, a one-time challenge of this service
 * that is bound to the payment and the session. Like the assertion it is single use and bound to exactly one payment:
 * a captured signature confirms nothing else, and a stolen session cannot sign. This service only verifies the
 * signature against the stored public key; it derives no key and holds no secret of it.
 *
 * The three steps are those of the passkey confirmation, with `digest` the 32-byte digest #176 binds the payment with
 * (`confirmationDigest(target)`):
 *
 * 1. `beginConfirmation`, in `confirm/begin`: stores the challenge (`passkey_challenge`, purpose `password-confirm`),
 *    32 random bytes followed by `digest`, bound to the account and the session; single use, 5 minutes, the limits of
 *    a revoke challenge.
 * 2. `verifyConfirmation`, in submit before the spend lock: the challenge of this account and session carries exactly
 *    `digest` and is unused and unexpired, and the signature verifies under the account's confirmation key, with the
 *    failure throttle of the e-mail login. Nothing is used up.
 * 3. `useConfirmation`, under the spend lock in the transaction that queues the payment: deletes the challenge, only
 *    while the account's confirmation key is still the one that verified (a password change in between refuses).
 */

/** Domain of the signed message, and the HKDF info of the confirmation seed on the device. */
export const CONFIRMATION_SIGNATURE_DOMAIN = 'dfx-wallet-email-confirm-v1';
const NONCE_BYTES = 32;
const DIGEST_BYTES = 32;
const SIGNATURE_BYTES = 64;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The provider token under which `TransactionConfirmations` of #176 injects {@link PasswordConfirmations}. */
export const PASSWORD_CONFIRMATIONS = Symbol('PASSWORD_CONFIRMATIONS');

/** A checked, not yet used, confirmation of an e-mail account; {@link PasswordConfirmations.useConfirmation} uses it up. */
export type VerifiedPasswordConfirmation = {
  kind: 'password';
  challengeId: string;
  /** The stored challenge, base64url. */
  challenge: string;
  walletAccountId: string;
  sessionKey: string;
  /** The confirmation key the signature verified under; the use refuses once it changed (a password change). */
  confirmKey: Buffer;
};

/** Anything that runs a query in the caller's transaction (an `EntityManager`, a `QueryRunner`, the spend transaction). */
export type QueryRunnerLike = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

/** The provider #176 calls for an e-mail account (README.md, "E-mail login", "Transaction confirmation"). */
export interface PasswordConfirmations {
  isPasswordAccount(walletAccountId: string): Promise<boolean>;
  beginConfirmation(input: {
    accountId: string;
    sessionKey: string;
    client: ClientKeys | null;
    digest: Uint8Array;
  }): Promise<{ challengeId: string; challenge: string }>;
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

/**
 * The message the device signs, 32 bytes: SHA-256 of the UTF-8 domain `dfx-wallet-email-confirm-v1`, the challenge
 * (64 bytes: nonce and digest) and the digest (32 bytes), concatenated without separators.
 */
export function confirmationMessage(challenge: Uint8Array, digest: Uint8Array): Buffer {
  return createHash('sha256').update(CONFIRMATION_SIGNATURE_DOMAIN).update(challenge).update(digest).digest();
}

/**
 * Uses up a confirmation ($1 challenge id, $2 challenge, $3 account, $4 session key, $5 confirmation key): deletes its
 * unused, unexpired `password-confirm` row of that account and session, only while the account's e-mail row still holds
 * that key, read `FOR SHARE`: a password change, which holds the row `FOR UPDATE`, makes the use wait and then refuse.
 */
export const USE_PASSWORD_CONFIRMATION_SQL = `WITH "current" AS (
  SELECT 1 FROM "email_login" WHERE "wallet_account_id" = $3 AND "confirm_key" = $5 FOR SHARE
), "used" AS (
  DELETE FROM "passkey_challenge"
  WHERE "id" = $1 AND "purpose" = 'password-confirm' AND "challenge" = $2 AND "wallet_account_id" = $3
    AND "session_key" = $4 AND "used_at" IS NULL AND "expires_at" > clock_timestamp()
    AND EXISTS (SELECT 1 FROM "current")
  RETURNING "id"
)
SELECT count(*)::int AS "count" FROM "used"`;

/**
 * An account with e-mail login that has never had a passkey credential, not even a revoked one; `confirm_key` is null
 * for an account registered before the key existed.
 */
const PASSWORD_ACCOUNT_SQL = `SELECT "e"."email_key", "e"."confirm_key" FROM "email_login" "e"
WHERE "e"."wallet_account_id" = $1
  AND NOT EXISTS (SELECT 1 FROM "passkey_credential" "c" WHERE "c"."wallet_account_id" = $1)`;

/**
 * The {@link PasswordConfirmations} of this service, exported by EmailLoginModule under {@link PASSWORD_CONFIRMATIONS}.
 * `beginConfirmation` and `verifyConfirmation` answer 403 `WalletFeatureDisabled` while `emailPasswordLogin` or
 * `passwordWallet` is off, 409 `EmailAccountRequired` for any other account, and 403 `TransactionConfirmationRequired`
 * with reason `ConfirmKeyMissing` for an e-mail account without a confirmation key; `isPasswordAccount` is the fact of the
 * database, whatever the switches say, so an e-mail account is never taken for a passkey account.
 */
@Injectable()
export class EmailConfirmations implements PasswordConfirmations {
  constructor(
    private readonly dataSource: DataSource,
    private readonly limiter: EmailLoginLimiter,
    private readonly passkeys: PasskeyService,
    private readonly features: WalletFeatures,
  ) {}

  /** True for an account with e-mail login that has never had a passkey; decided from the database only. */
  async isPasswordAccount(walletAccountId: string): Promise<boolean> {
    return (await this.passwordAccount(walletAccountId)) !== undefined;
  }

  /**
   * Step 1, in `confirm/begin` once the route has checked the prepared payment (live, unsubmitted, the account's):
   * stores the challenge `nonce ‖ digest` and answers its id and the challenge (base64url, 64 bytes). 400
   * `TransactionConfirmationInvalid` for a digest that is not 32 bytes (a programming error of the caller); 429
   * `ChallengeRateLimited`, and 503 `ChallengeLockBusy` with `retryAfter` 2, as on every begin.
   */
  async beginConfirmation(input: {
    accountId: string;
    sessionKey: string;
    client: ClientKeys | null;
    digest: Uint8Array;
  }): Promise<{ challengeId: string; challenge: string }> {
    await this.requirePasswordAccount(input.accountId);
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
      return { challengeId, challenge };
    } catch (error) {
      if ((error as { getResponse?: () => { code?: unknown } }).getResponse?.().code === 'ChallengeLockBusy') {
        throw walletError(503, 'ChallengeLockBusy', { retryAfter: 2 });
      }
      throw error;
    }
  }

  /**
   * Step 2, in submit before the spend lock, with the submit's `confirmation: { challengeId, signature }`. Refusals, in
   * this order: 409 `EmailAccountRequired`; 400 `TransactionConfirmationInvalid` for a `challengeId` that is no UUID;
   * 429 `EmailLoginRateLimited` with `retryAfter` while the address or the client is held (the throttle of the e-mail
   * login, shared with it); 400 `TransactionConfirmationInvalid` when no unused, unexpired challenge of this account and
   * session carries exactly `digest`; 400 `TransactionConfirmationInvalid` for a signature that is not 64 bytes of
   * base64url or does not verify under the account's confirmation key, counted as a failure of the throttle. Nothing is
   * used up.
   */
  async verifyConfirmation(input: {
    accountId: string;
    sessionKey: string;
    challengeId: unknown;
    digest: Uint8Array;
    signature: unknown;
    client?: ClientKeys | null;
  }): Promise<VerifiedPasswordConfirmation> {
    const invalid = () => walletError(400, 'TransactionConfirmationInvalid');
    const client = input.client ?? null;
    const account = await this.requirePasswordAccount(input.accountId);
    if (typeof input.challengeId !== 'string' || !UUID_PATTERN.test(input.challengeId)) {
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
      challenge.length !== NONCE_BYTES + DIGEST_BYTES ||
      input.digest.length !== DIGEST_BYTES ||
      !timingSafeEqual(challenge.subarray(NONCE_BYTES), Buffer.from(input.digest))
    ) {
      throw invalid();
    }
    const signature = decodeBase64Url(input.signature);
    if (
      !signature ||
      signature.length !== SIGNATURE_BYTES ||
      // BIP340; false (no throw) for a signature or key the curve refuses.
      !schnorr.verify(signature, confirmationMessage(challenge, input.digest), account.confirm_key)
    ) {
      this.limiter.fail(throttleKey, client);
      throw invalid();
    }
    return {
      kind: 'password',
      challengeId: input.challengeId,
      challenge: row.challenge,
      walletAccountId: input.accountId,
      sessionKey: input.sessionKey,
      confirmKey: account.confirm_key,
    };
  }

  /**
   * Step 3, under the spend lock, right before the payment is queued, in that transaction (`runner`): uses the
   * challenge up, so a payment refused afterwards rolls it back and keeps it until it expires. 400
   * `TransactionConfirmationInvalid` when it is gone (used by a parallel submit, expired) or the password changed since
   * the check.
   */
  async useConfirmation(runner: QueryRunnerLike, confirmed: VerifiedPasswordConfirmation): Promise<void> {
    const [row] = (await runner.query(USE_PASSWORD_CONFIRMATION_SQL, [
      confirmed.challengeId,
      confirmed.challenge,
      confirmed.walletAccountId,
      confirmed.sessionKey,
      confirmed.confirmKey,
    ])) as { count: number }[];
    if (row.count !== 1) {
      throw walletError(400, 'TransactionConfirmationInvalid');
    }
  }

  /**
   * The switches, then the account: 409 `EmailAccountRequired` for any account that is no password account, 403
   * `TransactionConfirmationRequired` with reason `ConfirmKeyMissing` for one without a confirmation key (the device
   * signs in again with `confirmKey`, `POST email/login`, and starts the confirmation anew).
   */
  private async requirePasswordAccount(walletAccountId: string): Promise<{ email_key: Buffer; confirm_key: Buffer }> {
    this.features.assertEnabled('emailPasswordLogin');
    this.features.assertEnabled('passwordWallet');
    const account = await this.passwordAccount(walletAccountId);
    if (!account) {
      throw walletError(409, 'EmailAccountRequired');
    }
    if (!account.confirm_key) {
      throw walletError(403, 'TransactionConfirmationRequired', { reason: 'ConfirmKeyMissing' });
    }
    return { email_key: account.email_key, confirm_key: account.confirm_key };
  }

  private async passwordAccount(
    walletAccountId: string,
  ): Promise<{ email_key: Buffer; confirm_key: Buffer | null } | undefined> {
    const [row]: { email_key: Buffer; confirm_key: Buffer | null }[] = await this.dataSource.query(
      PASSWORD_ACCOUNT_SQL,
      [walletAccountId],
    );
    return row;
  }
}
