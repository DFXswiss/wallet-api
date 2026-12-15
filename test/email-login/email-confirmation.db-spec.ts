import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SessionService } from '../../src/auth/session.service';
import { API_ROLE } from '../../src/database/database-roles';
import {
  EMAIL_CONFIRMATION_KEY_INFO,
  EMAIL_CONFIRMATION_SIGNATURE_DOMAIN,
  emailConfirmationMessage,
  verifyEmailConfirmationSignature,
} from '../../src/email-login/email-confirmation';
import { EMAIL_LOGIN_FAILURES_PER_ACCOUNT, EmailLoginLimiter } from '../../src/email-login/email-login-limiter';
import { EmailLoginService } from '../../src/email-login/email-login.service';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { b64, failure, kdf } from '../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { SESSION_SECRET, configOf, confirmPublicKey, confirmSignature, emailLoginKeys, proof } from './fixtures';

const LOGIN = 'wallet_api_email_confirm_test';
const PASSKEY_ACCOUNT = '00000000-0000-4000-8000-0000000000ea';

/** A confirmation challenge as #176 makes it: 32 random bytes, then the 32-byte digest of the payment. */
const challengeOf = (payment: string) =>
  Buffer.concat([randomBytes(32), createHash('sha256').update(payment).digest()]);

/**
 * The provider of the transaction confirmation of an e-mail account (`PasswordConfirmations` of
 * DFXswiss/wallet-api#176; README.md, "E-mail login", "Transaction confirmation") on Postgres, as the login of the
 * service with only the grants of `wallet_api`: which account is an e-mail account, the key parameters for the device,
 * and the Ed25519 verification of a signature over exactly #176's message with the stored public key, with the failure
 * throttle of the login. The challenge itself (one time, bound to the payment and the session, its expiry and its use)
 * is #176's and tested there. Needs SYNC_TEST_DATABASE_URL.
 */
describe('the confirmation key of an e-mail account', () => {
  let owner: DataSource;
  let api: DataSource;
  let sessions: SessionService;
  let passkeys: PasskeyService;
  let limiter: EmailLoginLimiter;
  let logins: EmailLoginService;
  let account: string;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN
        CREATE ROLE "${LOGIN}" LOGIN PASSWORD 'confirm-test' NOSUPERUSER;
      END IF;
    END $$`);
    await owner.query(`GRANT "${API_ROLE}" TO "${LOGIN}"`);
    await owner.query(`GRANT CONNECT ON DATABASE "${new URL(testDatabaseUrl()).pathname.slice(1)}" TO "${LOGIN}"`);
    const url = new URL(testDatabaseUrl());
    url.username = LOGIN;
    url.password = 'confirm-test';
    api = new DataSource({
      type: 'postgres',
      url: url.toString(),
      entities: [
        WalletAccount,
        PasskeyCredential,
        PasskeyChallenge,
        PasskeyAddress,
        PasskeyDiagnostic,
        BitcoinPreparedPayment,
      ],
    });
    await api.initialize();
    sessions = new SessionService(new JwtService(), configOf({ WALLET_SESSION_SECRET: SESSION_SECRET }));
    passkeys = new PasskeyService(
      api.getRepository(PasskeyCredential),
      api.getRepository(PasskeyChallenge),
      {} as any,
      sessions,
      api,
      {} as any,
      featuresWith({}),
    );
  }, 60_000);

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf')`, [PASSKEY_ACCOUNT]);
    limiter = new EmailLoginLimiter();
    logins = new EmailLoginService(api, emailLoginKeys(), sessions, passkeys, new EncryptedSecretStore(api), limiter);
    ({ accountId: account } = await logins.register({
      email: 'alice@example.com',
      kdf: kdf({ salt: b64(16, 21) }),
      loginProof: proof(1),
      confirmPublicKey: confirmPublicKey(1),
    }));
  });

  /** What the device signs for `challenge`, with the confirmation key of `fill`. */
  const signed = (challenge: Buffer, fill = 1) => confirmSignature(emailConfirmationMessage(challenge), fill);
  const withoutKey = () =>
    owner.query(`UPDATE "email_login" SET "confirm_public_key" = NULL, "confirm_key_version" = NULL`);

  describe('the message and the verification', () => {
    it('is the UTF-8 domain, a line feed and the 64 challenge bytes', () => {
      const challenge = challengeOf('payment');
      expect(emailConfirmationMessage(challenge)).toEqual(
        Buffer.concat([Buffer.from('dfx-wallet-email-transaction-confirmation:v1\n', 'utf8'), challenge]),
      );
      expect(EMAIL_CONFIRMATION_SIGNATURE_DOMAIN).toBe('dfx-wallet-email-transaction-confirmation:v1');
    });

    it('verifies an Ed25519 signature of exactly that message with the public key, and never throws', () => {
      const challenge = challengeOf('payment');
      const key = Buffer.from(confirmPublicKey(1), 'base64url');
      const signature = Buffer.from(signed(challenge), 'base64url');
      expect(verifyEmailConfirmationSignature(key, challenge, signature)).toBe(true);
      // Another key, another challenge (another payment or a fresh nonce), a changed signature.
      expect(
        verifyEmailConfirmationSignature(Buffer.from(confirmPublicKey(2), 'base64url'), challenge, signature),
      ).toBe(false);
      expect(verifyEmailConfirmationSignature(key, challengeOf('other payment'), signature)).toBe(false);
      const changed = Buffer.from(signature);
      changed[0] ^= 1;
      expect(verifyEmailConfirmationSignature(key, challenge, changed)).toBe(false);
      // Wrong lengths, and a key that is no point of the curve.
      expect(verifyEmailConfirmationSignature(key.subarray(1), challenge, signature)).toBe(false);
      expect(verifyEmailConfirmationSignature(key, challenge.subarray(1), signature)).toBe(false);
      expect(verifyEmailConfirmationSignature(key, challenge, signature.subarray(1))).toBe(false);
      expect(verifyEmailConfirmationSignature(Buffer.alloc(32, 0xff), challenge, signature)).toBe(false);
    });
  });

  describe('isPasswordAccount', () => {
    it('is true for an account with an e-mail login row only', async () => {
      expect(await logins.isPasswordAccount(account)).toBe(true);
      expect(await logins.isPasswordAccount(PASSKEY_ACCOUNT)).toBe(false);
      // Without a key it is still an e-mail account (its begin answers 409 ConfirmationKeyMissing).
      await withoutKey();
      expect(await logins.isPasswordAccount(account)).toBe(true);
    });
  });

  describe('keyParameters', () => {
    it('answers the parameters of the account for the device to derive the key', async () => {
      const parameters = await logins.keyParameters(account);
      expect(parameters).toEqual({
        kdf: kdf({ salt: b64(16, 21) }),
        algorithm: 'Ed25519',
        keyInfo: 'dfx-wallet-email-confirm-v1',
      });
      expect(EMAIL_CONFIRMATION_KEY_INFO).toBe('dfx-wallet-email-confirm-v1');
      expect(Object.keys(parameters.kdf as object)).toEqual([
        'name',
        'version',
        'memoryKiB',
        'iterations',
        'parallelism',
        'salt',
      ]);
    });

    it('answers 409 ConfirmationKeyMissing, with its catalog sentence, for an account without a key or row', async () => {
      await withoutKey();
      const refusal = await logins.keyParameters(account).catch((error) => error);
      expect(refusal.getResponse()).toEqual({
        statusCode: 409,
        code: 'ConfirmationKeyMissing',
        message: 'ConfirmationKeyMissing',
        userMessage: 'Please sign in again to confirm payments.',
        retryable: false,
      });
      expect(await failure(logins.keyParameters(PASSKEY_ACCOUNT))).toBe('409 ConfirmationKeyMissing');
      // A sign-in with the key stores it; then the parameters are answered.
      await logins.login(
        { email: 'alice@example.com', loginProof: proof(1), confirmPublicKey: confirmPublicKey(1) },
        null,
      );
      expect((await logins.keyParameters(account)).algorithm).toBe('Ed25519');
    });
  });

  describe('verifyConfirmationSignature', () => {
    it('is true for a signature of the challenge with the account key', async () => {
      const challenge = challengeOf('payment');
      expect(await logins.verifyConfirmationSignature(account, challenge, signed(challenge))).toBe(true);
      expect(limiter.accounts.size).toBe(0);
    });

    it('is false for another key, another transaction or a malformed signature, each counted', async () => {
      const challenge = challengeOf('payment');
      for (const signature of [
        signed(challenge, 2),
        signed(challengeOf('other payment')),
        signed(challenge).slice(0, 40),
        'not base64url!',
        '',
      ]) {
        expect(await logins.verifyConfirmationSignature(account, challenge, signature)).toBe(false);
      }
      expect(limiter.accounts.size).toBe(1);
    });

    it('verifies with the key of the new password once the password changed', async () => {
      const challenge = challengeOf('payment');
      await owner.query(`UPDATE "email_login" SET "confirm_public_key" = $1`, [
        Buffer.from(confirmPublicKey(2), 'base64url'),
      ]);
      expect(await logins.verifyConfirmationSignature(account, challenge, signed(challenge))).toBe(false);
      expect(await logins.verifyConfirmationSignature(account, challenge, signed(challenge, 2))).toBe(true);
    });

    it('is false, uncounted, for an account without a key or without e-mail login', async () => {
      const challenge = challengeOf('payment');
      expect(await logins.verifyConfirmationSignature(PASSKEY_ACCOUNT, challenge, signed(challenge))).toBe(false);
      await withoutKey();
      expect(await logins.verifyConfirmationSignature(account, challenge, signed(challenge))).toBe(false);
      expect(limiter.accounts.size).toBe(0);
    });

    it('holds the address after 10 wrong signatures, also for a right one, and the sign-in with it', async () => {
      const challenge = challengeOf('payment');
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        expect(await logins.verifyConfirmationSignature(account, challenge, signed(challenge, 2))).toBe(false);
      }
      const held = await logins
        .verifyConfirmationSignature(account, challenge, signed(challenge))
        .catch((error) => error);
      expect(held.getResponse()).toMatchObject({ code: 'EmailLoginRateLimited', retryAfter: 900 });
      expect(
        await failure(
          logins.login({ email: 'alice@example.com', loginProof: proof(1) }, { key: 'k', networkKey: null }),
        ),
      ).toBe('429 EmailLoginRateLimited');
    });

    it('is held by failed sign-ins of the address as well', async () => {
      const challenge = challengeOf('payment');
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        await logins.login({ email: 'alice@example.com', loginProof: proof(9) }, null).catch(() => undefined);
      }
      expect(await failure(logins.verifyConfirmationSignature(account, challenge, signed(challenge)))).toBe(
        '429 EmailLoginRateLimited',
      );
    });
  });
});
