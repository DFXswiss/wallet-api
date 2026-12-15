import { Injectable } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { PasskeyService } from '../passkey/passkey.service';
import { EmailLoginLimiter } from './email-login-limiter';
import { EmailLoginKeys } from './email-login.keys';
import { parseLoginProof } from './email-login.format';

/**
 * The transaction confirmation of an e-mail account (README.md, "E-mail login", "Transaction confirmation"; owner
 * decision of 15.12.2026, option A): where the wallet asks a passkey account for a fresh passkey assertion bound to one
 * prepared payment (DFXswiss/wallet-api#176, feature `transactionPasskeyConfirmation`), an e-mail account, which has no
 * passkey, confirms with its wallet password: a fresh login proof together with a challenge of this service that is
 * bound to the account, the session and exactly that payment. The three steps are those of the passkey confirmation:
 *
 * 1. `begin`: stores the challenge (`passkey_challenge`, purpose `password-confirm`): 32 random bytes, then the digest of
 *    the payment; single use, 5 minutes, the limits of a revoke challenge.
 * 2. `verify`, before the spend lock: the challenge of this account and session carries the digest of exactly this
 *    payment, is unused and unexpired, and the proof matches the stored verifier (constant time, the failure throttle of
 *    the login). Nothing is used up.
 * 3. `useEmailConfirmation`, under the spend lock, in the transaction that queues the payment: deletes the challenge,
 *    only while the verifier is still the one the proof matched (a password change in between refuses).
 *
 * Unlike an assertion, the proof itself does not commit to the payment (it is the same for every payment); the binding is
 * the single-use challenge this service keeps. Whoever holds the session and the proof (that is, the password) can
 * confirm, exactly as they can sign in. Nothing here derives a key from a password; it compares HMACs.
 */

/** The payment a confirmation is bound to: its blockchain, its prepared payment and the txid of its transaction. */
export type EmailConfirmationTarget = { blockchain: string; prepareId: string; txid: string };

/** A checked, not yet used, confirmation of an e-mail account (`verify`); `useEmailConfirmation` uses it up. */
export type VerifiedEmailConfirmation = {
  kind: 'email';
  challengeId: string;
  /** The stored challenge, base64url. */
  challenge: string;
  walletAccountId: string;
  sessionKey: string;
  /** The verifier the proof matched; the use refuses once it changed (a password change). */
  verifier: Buffer;
};

/** The domain of the digest, so this challenge can never be read as the challenge of another ceremony. */
export const EMAIL_CONFIRMATION_DOMAIN = 'dfx-wallet-email-transaction-confirmation:v1';
const NONCE_BYTES = 32;
const DIGEST_BYTES = 32;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** SHA-256 of the domain and the target, one field per line (prepareId and txid in lower case). */
export function emailConfirmationDigest(target: EmailConfirmationTarget): Buffer {
  return createHash('sha256')
    .update(
      [EMAIL_CONFIRMATION_DOMAIN, target.blockchain, target.prepareId.toLowerCase(), target.txid.toLowerCase()].join(
        '\n',
      ),
    )
    .digest();
}

/** The stored challenge (base64url): `nonce` (32 bytes) and the digest of the target. */
export function emailConfirmationChallenge(
  target: EmailConfirmationTarget,
  nonce: Buffer = randomBytes(NONCE_BYTES),
): string {
  if (nonce.length !== NONCE_BYTES) {
    throw new Error(`A confirmation nonce has ${NONCE_BYTES} bytes`);
  }
  return Buffer.concat([nonce, emailConfirmationDigest(target)]).toString('base64url');
}

/** True when the stored challenge is a confirmation challenge of exactly this target. */
export function emailChallengeConfirms(storedChallenge: string, target: EmailConfirmationTarget): boolean {
  const bytes = Buffer.from(storedChallenge, 'base64url');
  if (bytes.length !== NONCE_BYTES + DIGEST_BYTES) {
    return false;
  }
  return timingSafeEqual(bytes.subarray(NONCE_BYTES), emailConfirmationDigest(target));
}

/**
 * Uses up a confirmation ($1 challenge id, $2 challenge, $3 account, $4 session key, $5 verifier): deletes its unused,
 * unexpired `password-confirm` row of that account and session, only while the account's e-mail row still holds that
 * verifier, read `FOR SHARE`: a password change, which holds it `FOR UPDATE`, makes the use wait and then refuse.
 */
export const USE_EMAIL_CONFIRMATION_SQL = `WITH "current" AS (
  SELECT 1 FROM "email_login" WHERE "wallet_account_id" = $3 AND "verifier" = $5 FOR SHARE
), "used" AS (
  DELETE FROM "passkey_challenge"
  WHERE "id" = $1 AND "purpose" = 'password-confirm' AND "challenge" = $2 AND "wallet_account_id" = $3
    AND "session_key" = $4 AND "used_at" IS NULL AND "expires_at" > clock_timestamp()
    AND EXISTS (SELECT 1 FROM "current")
  RETURNING "id"
)
SELECT count(*)::int AS "count" FROM "used"`;

/** Anything that runs a query in the caller's transaction (an `EntityManager`, a `QueryRunner`, the spend transaction). */
export type QueryRunnerLike = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

/**
 * Step 3: uses the confirmation up inside the caller's transaction (the one that queues the payment), so a payment that
 * is refused afterwards rolls it back and keeps it usable until it expires. 400 `TransactionConfirmationInvalid` when it
 * is gone (used by a parallel submit, expired) or the password changed since the check.
 */
export async function useEmailConfirmation(
  runner: QueryRunnerLike,
  confirmation: VerifiedEmailConfirmation,
): Promise<void> {
  const [row] = (await runner.query(USE_EMAIL_CONFIRMATION_SQL, [
    confirmation.challengeId,
    confirmation.challenge,
    confirmation.walletAccountId,
    confirmation.sessionKey,
    confirmation.verifier,
  ])) as { count: number }[];
  if (row.count !== 1) {
    throw walletError(400, 'TransactionConfirmationInvalid');
  }
}

/**
 * Steps 1 and 2 (exported by EmailLoginModule for the routes of DFXswiss/wallet-api#176). Both answer 403
 * `WalletFeatureDisabled` while `emailPasswordLogin` or `passwordWallet` is off, 503 `EmailLoginNotConfigured` without the
 * two secrets, and 409 `EmailAccountRequired` for an account without e-mail login (a passkey account confirms with its
 * passkey).
 */
@Injectable()
export class EmailConfirmations {
  constructor(
    private readonly dataSource: DataSource,
    private readonly keys: EmailLoginKeys,
    private readonly limiter: EmailLoginLimiter,
    private readonly passkeys: PasskeyService,
    private readonly features: WalletFeatures,
  ) {}

  /** Whether the account signs in with e-mail and password (and so confirms with its password); false for a passkey account. */
  async isEmailAccount(walletAccountId: string): Promise<boolean> {
    return (await this.emailKeyOf(walletAccountId)) !== undefined;
  }

  /**
   * Step 1: the challenge of a confirmation of `target`, a prepared payment of the account the caller has checked is
   * live and unsubmitted. Answers `{ challengeId }`; 429 `ChallengeRateLimited` and 503 `ChallengeLockBusy` (with
   * `retryAfter` 2) as on every begin.
   */
  async begin(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    target: EmailConfirmationTarget,
  ): Promise<{ challengeId: string }> {
    await this.emailAccount(walletAccountId);
    try {
      const challengeId = await this.passkeys.storeEmailConfirmation(
        walletAccountId,
        sessionKey,
        client,
        emailConfirmationChallenge(target),
      );
      return { challengeId };
    } catch (error) {
      if ((error as { getResponse?: () => { code?: unknown } }).getResponse?.().code === 'ChallengeLockBusy') {
        throw walletError(503, 'ChallengeLockBusy', { retryAfter: 2 });
      }
      throw error;
    }
  }

  /**
   * Step 2, before the spend lock: `confirmation` is `{ challengeId, loginProof }`. Refusals, in this order: 400
   * `TransactionConfirmationInvalid` (no object, no challenge id), 400 `LoginProofInvalid`, 409 `EmailAccountRequired`,
   * 429 `EmailLoginRateLimited` with `retryAfter` (the throttle of the login, shared with it), 400
   * `TransactionConfirmationInvalid` (no usable challenge of this account and session for exactly `target`), 401
   * `EmailLoginFailed` (a wrong proof, counted like a failed sign-in). Nothing is used up.
   */
  async verify(
    walletAccountId: string,
    sessionKey: string,
    target: EmailConfirmationTarget,
    confirmation: unknown,
    client: ClientKeys | null,
  ): Promise<VerifiedEmailConfirmation> {
    const invalid = () => walletError(400, 'TransactionConfirmationInvalid');
    if (!confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation)) {
      throw invalid();
    }
    const { challengeId, loginProof } = confirmation as { challengeId?: unknown; loginProof?: unknown };
    if (typeof challengeId !== 'string' || !UUID_PATTERN.test(challengeId)) {
      throw invalid();
    }
    const proof = parseLoginProof(loginProof);
    const emailKey = await this.emailAccount(walletAccountId);
    const throttleKey = emailKey.toString('hex');
    const retryAfter = this.limiter.retryAfter(throttleKey, client);
    if (retryAfter !== undefined) {
      throw walletError(429, 'EmailLoginRateLimited', { retryAfter });
    }
    const [challenge]: { challenge: string }[] = await this.dataSource.query(
      `SELECT "challenge" FROM "passkey_challenge"
       WHERE "id" = $1 AND "purpose" = 'password-confirm' AND "wallet_account_id" = $2 AND "session_key" = $3
         AND "used_at" IS NULL AND "expires_at" > clock_timestamp()`,
      [challengeId, walletAccountId, sessionKey],
    );
    if (!challenge || !emailChallengeConfirms(challenge.challenge, target)) {
      throw invalid();
    }
    const rows: { verifier: Buffer }[] = await this.dataSource.query(
      `SELECT "verifier" FROM "email_login" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    const [verifier] = rows.map((row) => row.verifier);
    if (!this.keys.verifies(proof, verifier)) {
      this.limiter.fail(throttleKey, client);
      throw walletError(401, 'EmailLoginFailed');
    }
    return {
      kind: 'email',
      challengeId,
      challenge: challenge.challenge,
      walletAccountId,
      sessionKey,
      verifier: verifier as Buffer,
    };
  }

  /** The switches and the secrets, then the account's address key; 409 `EmailAccountRequired` without one. */
  private async emailAccount(walletAccountId: string): Promise<Buffer> {
    this.features.assertEnabled('emailPasswordLogin');
    this.features.assertEnabled('passwordWallet');
    this.keys.assertConfigured();
    const emailKey = await this.emailKeyOf(walletAccountId);
    if (!emailKey) {
      throw walletError(409, 'EmailAccountRequired');
    }
    return emailKey;
  }

  private async emailKeyOf(walletAccountId: string): Promise<Buffer | undefined> {
    const [row]: { email_key: Buffer }[] = await this.dataSource.query(
      `SELECT "email_key" FROM "email_login" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    return row?.email_key;
  }
}
