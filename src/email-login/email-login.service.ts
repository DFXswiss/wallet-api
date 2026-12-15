import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { SessionService } from '../auth/session.service';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { KdfParams, parseKdf } from '../encrypted-secret/encrypted-secret.format';
import { EncryptedSecretStore, StoredSlot } from '../encrypted-secret/encrypted-secret.store';
import { parsePasswordChange, refused } from '../encrypted-secret/wallet-seed.service';
import { PasskeyService } from '../passkey/passkey.service';
import {
  EMAIL_CONFIRMATION_KEY_INFO,
  EMAIL_CONFIRMATION_KEY_VERSION,
  verifyEmailConfirmationSignature,
} from './email-confirmation';
import { EmailLoginLimiter } from './email-login-limiter';
import { EmailLoginKeys } from './email-login.keys';
import {
  defaultKdf,
  kdfView,
  parseConfirmPublicKey,
  parseEmail,
  parseLoginProof,
  parseWalletName,
} from './email-login.format';

/**
 * Ends every live session of an account ($1) but one ($2, the session that changed the password), in database time,
 * and erases their reload secrets.
 */
export const END_OTHER_SESSIONS_SQL = `
UPDATE "wallet_session" SET "revoked_at" = now(), "reload_secret" = NULL
WHERE "wallet_account_id" = $1 AND "id" <> $2 AND "revoked_at" IS NULL`;

/** The row of an e-mail account. */
type EmailLoginRow = {
  wallet_account_id: string;
  email_key: Buffer;
  auth_kdf: Record<string, unknown>;
  verifier: Buffer;
};

/** The answer of a sign-in: the same as `register/finish` and `authenticate/finish`. */
export type SignIn = { token: string; accountId: string };

/** A unique violation of Postgres (TypeORM's `QueryFailedError` carries the driver's `code`). */
function uniqueViolation(error: object): boolean {
  return (error as { code?: unknown }).code === '23505';
}

/**
 * The e-mail login (README.md, "E-mail login"; feature `emailPasswordLogin` with `passwordWallet`): a wallet account
 * with seed protection `password` and no passkey, which signs in with an e-mail address and a login proof the device
 * derives from the password (Argon2id with its own salt, then HKDF; both on the device). This service stores per such
 * account one row of `email_login`: `email_key` (an HMAC of the address), `auth_kdf` (the public Argon2id parameters of
 * the proof) and `verifier` (an HMAC of the proof). It stores no address in clear, never receives the password or a key
 * derived from it but the proof, which cannot open the seed, and only compares HMACs in constant time
 * (`EmailLoginKeys`). The seed itself is the password wallet's (`/v1/wallet/seed`), unchanged.
 *
 * Every route reads and writes only the database of this service (docs/architecture-rule.md).
 */
@Injectable()
export class EmailLoginService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly keys: EmailLoginKeys,
    private readonly sessions: SessionService,
    private readonly passkeys: PasskeyService,
    private readonly secrets: EncryptedSecretStore,
    private readonly limiter: EmailLoginLimiter,
  ) {}

  /** 503 `EmailLoginNotConfigured` while the two secrets are not set (`EmailLoginKeys`). */
  assertConfigured(): void {
    this.keys.assertConfigured();
  }

  /**
   * `{ email }` -> `{ kdf }`: the parameters of the account's login proof, or for an address no account has the
   * default parameters with a salt derived from the address, so the answer does not tell whether an account exists.
   * Counts as a sign-in begin of the client (`PasskeyService.takeSignInBegin`).
   */
  async prelogin(body: { email?: unknown }, client: ClientKeys | null): Promise<{ kdf: KdfParams }> {
    this.keys.assertConfigured();
    const email = parseEmail(body.email);
    await this.passkeys.takeSignInBegin(client);
    const emailKey = this.keys.emailKey(email);
    const row = await this.find(this.dataSource.manager, emailKey);
    return { kdf: row ? kdfView(row.auth_kdf) : defaultKdf(this.keys.fakeSalt(emailKey)) };
  }

  /**
   * `{ email, kdf, loginProof, confirmPublicKey, walletName? }` -> a session: creates the account (seed protection `password`) and its
   * e-mail row in one transaction and opens a session in it. 409 `EmailTaken` when an account has the address.
   * `beforeCreate` runs in that transaction once both rows are written (the network budget of the registrations); an
   * error it throws rolls everything back.
   */
  async register(
    body: { email?: unknown; kdf?: unknown; loginProof?: unknown; confirmPublicKey?: unknown; walletName?: unknown },
    beforeCreate: () => void = () => undefined,
  ): Promise<SignIn> {
    this.keys.assertConfigured();
    const email = parseEmail(body.email);
    const kdf = parseKdf(body.kdf);
    const proof = parseLoginProof(body.loginProof);
    const confirmPublicKey = parseConfirmPublicKey(body.confirmPublicKey);
    parseWalletName(body.walletName);
    const emailKey = this.keys.emailKey(email);
    const verifier = this.keys.verifierOf(proof);
    try {
      return await this.dataSource.transaction(async (manager) => {
        const [account]: { id: string }[] = await manager.query(
          `INSERT INTO "wallet_account" ("seed_protection") VALUES ('password') RETURNING "id"`,
        );
        await manager.query(
          `INSERT INTO "email_login" ("wallet_account_id", "email_key", "auth_kdf", "verifier", "confirm_public_key",
             "confirm_key_version") VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
          [account.id, emailKey, JSON.stringify(kdf), verifier, confirmPublicKey, EMAIL_CONFIRMATION_KEY_VERSION],
        );
        beforeCreate();
        return { token: await this.sessions.issue(account.id, manager), accountId: account.id };
      });
    } catch (error) {
      if (uniqueViolation(error as object)) {
        throw walletError(409, 'EmailTaken');
      }
      throw error;
    }
  }

  /**
   * `{ email, loginProof, confirmPublicKey? }` -> a session. A valid `confirmPublicKey` (400 `ConfirmPublicKeyInvalid`
   * otherwise, before
   * anything else is read) is stored, in the transaction that opens the session, only while the account has none (an
   * account registered before the key existed); an existing key is never replaced here (only `POST email/password`
   * replaces it). A wrong proof and an address no account has answer the same 401
   * `EmailLoginFailed` after the same work (one indexed read, one HMAC, one constant-time comparison) and count as a
   * failure of the address and the client; at the limit of either, 429 `EmailLoginRateLimited` before the proof is
   * checked.
   */
  async login(
    body: { email?: unknown; loginProof?: unknown; confirmPublicKey?: unknown },
    client: ClientKeys | null,
  ): Promise<SignIn> {
    this.keys.assertConfigured();
    const email = parseEmail(body.email);
    const proof = parseLoginProof(body.loginProof);
    const confirmPublicKey =
      body.confirmPublicKey === undefined ? undefined : parseConfirmPublicKey(body.confirmPublicKey);
    const emailKey = this.keys.emailKey(email);
    const throttleKey = emailKey.toString('hex');
    this.assertNotThrottled(throttleKey, client);
    const row = await this.find(this.dataSource.manager, emailKey);
    if (!this.keys.verifies(proof, row?.verifier) || !row) {
      this.limiter.fail(throttleKey, client);
      throw walletError(401, 'EmailLoginFailed');
    }
    const walletAccountId = row.wallet_account_id;
    return this.dataSource.transaction(async (manager) => {
      if (confirmPublicKey) {
        await manager.query(
          `UPDATE "email_login" SET "confirm_public_key" = $2, "confirm_key_version" = $3, "updated_at" = now()
           WHERE "wallet_account_id" = $1 AND "confirm_public_key" IS NULL`,
          [walletAccountId, confirmPublicKey, EMAIL_CONFIRMATION_KEY_VERSION],
        );
      }
      return { token: await this.sessions.issue(walletAccountId, manager), accountId: walletAccountId };
    });
  }

  /**
   * `{ loginProof, kdf, newLoginProof, newConfirmPublicKey, slots }` of a session of an e-mail account: the password change. Its step-up is
   * the current login proof (instead of a passkey assertion). In one transaction under the account's lock: the current
   * proof is checked (401 `EmailLoginFailed`, counted like a failed sign-in), every passphrase slot of the account is
   * replaced by the rules of `POST /v1/wallet/seed/password` (409 `PassphraseSlotsMismatch`, 409
   * `EncryptedSecretIdTaken`), the verifier, `auth_kdf` and the public key of the confirmation key (`newConfirmPublicKey`, of the new password)
   * are replaced, and every other session of the account ends.
   * 409 `EmailAccountRequired` for an account without e-mail login.
   */
  async changePassword(
    walletAccountId: string,
    sessionId: string,
    body: {
      loginProof?: unknown;
      kdf?: unknown;
      newLoginProof?: unknown;
      newConfirmPublicKey?: unknown;
      slots?: unknown;
    },
    client: ClientKeys | null,
  ): Promise<{ slots: { secretId: string; slot: StoredSlot }[] }> {
    this.keys.assertConfigured();
    const entries = parsePasswordChange(body.slots);
    const kdf = parseKdf(body.kdf);
    const proof = parseLoginProof(body.loginProof);
    const nextVerifier = this.keys.verifierOf(parseLoginProof(body.newLoginProof));
    const nextConfirmPublicKey = parseConfirmPublicKey(body.newConfirmPublicKey);
    const [login]: { email_key: Buffer }[] = await this.dataSource.query(
      `SELECT "email_key" FROM "email_login" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    if (!login) {
      throw walletError(409, 'EmailAccountRequired');
    }
    const throttleKey = login.email_key.toString('hex');
    this.assertNotThrottled(throttleKey, client);
    const stored = await this.secrets.replacePassphraseSlots<'login-failed'>(walletAccountId, entries, {
      before: async (manager) => {
        // Locked until the commit, so two changes with the same current proof run one after the other and the second
        // one finds the new verifier. Gone (the account was deleted meanwhile): no verifier, so the proof fails.
        const rows: { verifier: Buffer }[] = await manager.query(
          `SELECT "verifier" FROM "email_login" WHERE "wallet_account_id" = $1 FOR UPDATE`,
          [walletAccountId],
        );
        const [verifier] = rows.map((row) => row.verifier);
        return this.keys.verifies(proof, verifier) ? undefined : 'login-failed';
      },
      after: async (manager) => {
        await manager.query(
          `UPDATE "email_login" SET "verifier" = $2, "auth_kdf" = $3::jsonb, "confirm_public_key" = $4, "confirm_key_version" = $5,
             "updated_at" = now()
           WHERE "wallet_account_id" = $1`,
          [walletAccountId, nextVerifier, JSON.stringify(kdf), nextConfirmPublicKey, EMAIL_CONFIRMATION_KEY_VERSION],
        );
        await manager.query(END_OTHER_SESSIONS_SQL, [walletAccountId, sessionId]);
      },
    });
    if (stored === 'login-failed') {
      this.limiter.fail(throttleKey, client);
      throw walletError(401, 'EmailLoginFailed');
    }
    return typeof stored === 'string' ? refused(stored) : { slots: stored };
  }

  // The provider of the transaction confirmation of an e-mail account: `PasswordConfirmations` of
  // DFXswiss/wallet-api#176 (src/bitcoin/transaction-confirmations.ts, token `PASSWORD_CONFIRMATIONS`), which owns the
  // challenge, its binding to the payment and the session, and its use; this service owns the key, its algorithm and
  // the throttle of wrong signatures (README.md, "E-mail login", "Transaction confirmation").

  /** True when the account signs in with e-mail and password (it has an e-mail login row). */
  async isPasswordAccount(walletAccountId: string): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(`SELECT 1 FROM "email_login" WHERE "wallet_account_id" = $1`, [
      walletAccountId,
    ]);
    return rows.length > 0;
  }

  /**
   * What the device needs to derive the confirmation key from the entered password, answered by `confirm/begin`:
   * `{ kdf, algorithm: 'Ed25519', keyInfo: 'dfx-wallet-email-confirm-v1' }` (`kdf`, the account's `auth_kdf` in
   * canonical order). 409 `ConfirmationKeyMissing` for an account without a public key (registered before the key
   * existed): it signs in again with `confirmPublicKey`.
   */
  async keyParameters(walletAccountId: string): Promise<Record<string, unknown>> {
    const [row]: { auth_kdf: Record<string, unknown>; confirm_public_key: Buffer | null }[] =
      await this.dataSource.query(
        `SELECT "auth_kdf", "confirm_public_key" FROM "email_login" WHERE "wallet_account_id" = $1`,
        [walletAccountId],
      );
    if (!row?.confirm_public_key) {
      throw walletError(409, 'ConfirmationKeyMissing');
    }
    return { kdf: kdfView(row.auth_kdf), algorithm: 'Ed25519', keyInfo: EMAIL_CONFIRMATION_KEY_INFO };
  }

  /**
   * Verifies `signature` (base64url, as the device sent it) over the 64 challenge bytes with the account's stored public
   * key (Ed25519, {@link verifyEmailConfirmationSignature}). While the address holds its failures of the e-mail login,
   * 429 `EmailLoginRateLimited` with `retryAfter` before the check; a wrong signature counts as such a failure. False for
   * an account without a key or row, uncounted.
   */
  async verifyConfirmationSignature(walletAccountId: string, challenge: Buffer, signature: string): Promise<boolean> {
    const [row]: { email_key: Buffer; confirm_public_key: Buffer | null }[] = await this.dataSource.query(
      `SELECT "email_key", "confirm_public_key" FROM "email_login" WHERE "wallet_account_id" = $1`,
      [walletAccountId],
    );
    if (!row?.confirm_public_key) {
      return false;
    }
    const throttleKey = row.email_key.toString('hex');
    this.assertNotThrottled(throttleKey, null);
    if (verifyEmailConfirmationSignature(row.confirm_public_key, challenge, Buffer.from(signature, 'base64url'))) {
      return true;
    }
    this.limiter.fail(throttleKey, null);
    return false;
  }

  /** 429 `EmailLoginRateLimited` with `retryAfter` (body and `Retry-After` header) while the address or client is held. */
  private assertNotThrottled(throttleKey: string, client: ClientKeys | null): void {
    const retryAfter = this.limiter.retryAfter(throttleKey, client);
    if (retryAfter !== undefined) {
      throw walletError(429, 'EmailLoginRateLimited', { retryAfter });
    }
  }

  private async find(manager: EntityManager, emailKey: Buffer): Promise<EmailLoginRow | undefined> {
    const [row]: EmailLoginRow[] = await manager.query(
      `SELECT "wallet_account_id", "email_key", "auth_kdf", "verifier" FROM "email_login" WHERE "email_key" = $1`,
      [emailKey],
    );
    return row;
  }
}
