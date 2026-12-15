import { JwtService } from '@nestjs/jwt';
import { schnorr } from '@noble/curves/secp256k1';
import { createHash } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { SessionService } from '../../src/auth/session.service';
import { ClientKeys } from '../../src/common/client-key.service';
import { walletError } from '../../src/common/wallet-error';
import { API_ROLE } from '../../src/database/database-roles';
import {
  CONFIRMATION_SIGNATURE_DOMAIN,
  EmailConfirmations,
  VerifiedPasswordConfirmation,
  confirmationMessage,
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
import { MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION, PasskeyService } from '../../src/passkey/passkey.service';
import { b64, failure, kdf } from '../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { SESSION_SECRET, configOf, confirmKey, confirmPrivateKey, emailLoginKeys, proof } from './fixtures';

const LOGIN = 'wallet_api_email_confirm_test';
const PASSKEY_ACCOUNT = '00000000-0000-4000-8000-0000000000ea';
const SESSION = 'session-key-a';
/** The digest #176 binds a payment with (`confirmationDigest(target)`); here two arbitrary payments. */
const DIGEST = createHash('sha256').update('payment one').digest();
const OTHER_DIGEST = createHash('sha256').update('payment two').digest();
const client = (name: string): ClientKeys => ({ key: `${name}-key`, networkKey: `${name}-network` });

/** What the device signs, with the confirmation key derived from the password (here the fixed key `fill`). */
function sign(challenge: string, digest: Uint8Array = DIGEST, fill = 1): string {
  const message = confirmationMessage(Buffer.from(challenge, 'base64url'), digest);
  return Buffer.from(schnorr.sign(message, confirmPrivateKey(fill))).toString('base64url');
}

/**
 * The transaction confirmation of an e-mail account on Postgres (README.md, "E-mail login", "Transaction confirmation";
 * owner decision of 15.12.2026): a one-time challenge bound to the payment's digest and the session, a BIP340 signature
 * of it under the confirmation key the device derives from the password, the failure throttle of the login, and the
 * use in the caller's transaction while the key is unchanged. As the login of the service with only the grants of
 * `wallet_api`. Needs SYNC_TEST_DATABASE_URL.
 */
describe('the transaction confirmation of an e-mail account', () => {
  let owner: DataSource;
  let api: DataSource;
  let sessions: SessionService;
  let passkeys: PasskeyService;
  let limiter: EmailLoginLimiter;
  let logins: EmailLoginService;
  let confirmations: EmailConfirmations;
  let account: string;

  const build = (switches = {}) => new EmailConfirmations(api, limiter, passkeys, featuresWith(switches));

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
    await owner.query(`DELETE FROM "passkey_challenge"`);
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'password')`, [
      PASSKEY_ACCOUNT,
    ]);
    await owner.query(
      `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
       VALUES ($1, 'Y3JlZGVudGlhbA', 'pk', 'handle')`,
      [PASSKEY_ACCOUNT],
    );
    // A fresh throttle per test, shared by the login and the confirmation as in the module.
    limiter = new EmailLoginLimiter();
    logins = new EmailLoginService(api, emailLoginKeys(), sessions, passkeys, new EncryptedSecretStore(api), limiter);
    confirmations = build();
    ({ accountId: account } = await logins.register({
      email: 'alice@example.com',
      kdf: kdf({ salt: b64(16, 21) }),
      loginProof: proof(1),
      confirmKey: confirmKey(1),
    }));
  });

  const begin = (digest: Uint8Array = DIGEST, session = SESSION) =>
    confirmations.beginConfirmation({ accountId: account, sessionKey: session, client: client('a'), digest });
  const verify = (
    challengeId: unknown,
    signature: unknown,
    digest: Uint8Array = DIGEST,
    session = SESSION,
    from: ClientKeys | null | undefined = client('a'),
  ) =>
    confirmations.verifyConfirmation({
      accountId: account,
      sessionKey: session,
      challengeId,
      digest,
      signature,
      client: from,
    });
  /** A begin and its signature by the device: the confirmation a submit carries. */
  const confirmed = async () => {
    const { challengeId, challenge } = await begin();
    return verify(challengeId, sign(challenge));
  };
  const inTransaction = (value: VerifiedPasswordConfirmation) =>
    api.transaction((manager) => confirmations.useConfirmation(manager, value));
  const rows = () => owner.query(`SELECT "id" FROM "passkey_challenge" WHERE "purpose" = 'password-confirm'`);

  describe('the account kind', () => {
    it('is a password account only with an e-mail row and never a passkey, also a revoked one', async () => {
      expect(await confirmations.isPasswordAccount(account)).toBe(true);
      expect(await confirmations.isPasswordAccount(PASSKEY_ACCOUNT)).toBe(false);
      // An e-mail row next to a passkey (none of the routes makes one; any credential, also a revoked one, decides).
      await owner.query(
        `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle",
           "revoked_at") VALUES ($1, 'b3RoZXI', 'pk', 'handle', now())`,
        [account],
      );
      expect(await confirmations.isPasswordAccount(account)).toBe(false);
      expect(await failure(begin())).toBe('409 EmailAccountRequired');
    });

    it('is the fact of the database whatever the switches say', async () => {
      expect(await build({ emailPasswordLogin: false, passwordWallet: false }).isPasswordAccount(account)).toBe(true);
    });
  });

  describe('an e-mail account without a confirmation key', () => {
    it('is refused with 403 TransactionConfirmationRequired, reason ConfirmKeyMissing, until it signs in with one', async () => {
      await owner.query(`UPDATE "email_login" SET "confirm_key" = NULL WHERE "wallet_account_id" = $1`, [account]);
      expect(await confirmations.isPasswordAccount(account)).toBe(true);
      const refusal = await begin().catch((error) => error);
      expect(refusal.getResponse()).toEqual({
        statusCode: 403,
        code: 'TransactionConfirmationRequired',
        message: 'TransactionConfirmationRequired',
        reason: 'ConfirmKeyMissing',
      });
      expect(await failure(verify(PASSKEY_ACCOUNT, sign(b64(64))))).toBe('403 TransactionConfirmationRequired');
      expect(await rows()).toEqual([]);
      await logins.login({ email: 'alice@example.com', loginProof: proof(1), confirmKey: confirmKey(1) }, null);
      const { challengeId, challenge } = await begin();
      expect((await verify(challengeId, sign(challenge))).kind).toBe('password');
    });
  });

  describe('the message', () => {
    it('is SHA-256 of the domain, the challenge and the digest', () => {
      const challenge = Buffer.alloc(64, 3);
      expect(confirmationMessage(challenge, DIGEST)).toEqual(
        createHash('sha256')
          .update(Buffer.concat([Buffer.from(CONFIRMATION_SIGNATURE_DOMAIN, 'utf8'), challenge, DIGEST]))
          .digest(),
      );
      expect(CONFIRMATION_SIGNATURE_DOMAIN).toBe('dfx-wallet-email-confirm-v1');
    });
  });

  describe('begin', () => {
    it('stores a one-time challenge of the account and session that ends with the digest', async () => {
      const { challengeId, challenge } = await begin();
      const bytes = Buffer.from(challenge, 'base64url');
      expect(bytes).toHaveLength(64);
      expect(bytes.subarray(32)).toEqual(DIGEST);
      const [row] = await owner.query(
        `SELECT "purpose", "wallet_account_id", "session_key", "challenge", "client_key",
           "expires_at" - now() <= interval '5 minutes' AS "short" FROM "passkey_challenge" WHERE "id" = $1`,
        [challengeId],
      );
      expect(row).toEqual({
        purpose: 'password-confirm',
        wallet_account_id: account,
        session_key: SESSION,
        challenge,
        client_key: 'a-key',
        short: true,
      });
      expect((await begin()).challenge).not.toBe(challenge);
    });

    it('keeps at most 5 live challenges per session, like a revocation', async () => {
      for (let n = 0; n < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 2; n++) {
        await begin();
      }
      expect(await rows()).toHaveLength(MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION);
    });

    it('answers 409 EmailAccountRequired for a passkey account and 400 for a digest that is not 32 bytes', async () => {
      expect(
        await failure(
          confirmations.beginConfirmation({
            accountId: PASSKEY_ACCOUNT,
            sessionKey: SESSION,
            client: null,
            digest: DIGEST,
          }),
        ),
      ).toBe('409 EmailAccountRequired');
      expect(await failure(begin(DIGEST.subarray(1)))).toBe('400 TransactionConfirmationInvalid');
      expect(await rows()).toEqual([]);
    });

    it.each([[{ emailPasswordLogin: false }], [{ passwordWallet: false }]])(
      'answers 403 WalletFeatureDisabled with %j, also to verify, before any read',
      async (switches) => {
        const off = build(switches);
        expect(
          await failure(
            off.beginConfirmation({ accountId: account, sessionKey: SESSION, client: null, digest: DIGEST }),
          ),
        ).toBe('403 WalletFeatureDisabled');
        expect(
          await failure(
            off.verifyConfirmation({
              accountId: account,
              sessionKey: SESSION,
              challengeId: PASSKEY_ACCOUNT,
              digest: DIGEST,
              signature: 'x',
            }),
          ),
        ).toBe('403 WalletFeatureDisabled');
        expect(await rows()).toEqual([]);
      },
    );

    it('answers 503 ChallengeLockBusy with retryAfter 2 while the challenge lock is held', async () => {
      const holder = new Client({ connectionString: testDatabaseUrl() });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(481201001::bigint)');
        const refusal = await begin().catch((error) => error);
        expect(refusal.getResponse()).toEqual({
          statusCode: 503,
          code: 'ChallengeLockBusy',
          message: 'ChallengeLockBusy',
          retryAfter: 2,
        });
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
    });

    it('passes every other refusal and error of the store on', async () => {
      for (const error of [walletError(429, 'ChallengeRateLimited'), new Error('connection lost')]) {
        const store = jest.spyOn(passkeys, 'storePasswordConfirmation').mockRejectedValueOnce(error);
        await expect(begin()).rejects.toBe(error);
        store.mockRestore();
      }
    });
  });

  describe('verify', () => {
    it('accepts the signature of the challenge under the confirmation key, without using it up', async () => {
      const { challengeId, challenge } = await begin();
      const value = await verify(challengeId, sign(challenge));
      expect(value).toEqual({
        kind: 'password',
        challengeId,
        challenge,
        walletAccountId: account,
        sessionKey: SESSION,
        confirmKey: Buffer.from(confirmKey(1), 'base64url'),
      });
      expect(await rows()).toHaveLength(1);
      // Without client keys (a request without a public address) the address alone is throttled.
      expect(await verify(challengeId, sign(challenge), DIGEST, SESSION, undefined)).toEqual(value);
    });

    it('refuses a signature under another key, of another payment, or malformed, and counts each as a failure', async () => {
      const { challengeId, challenge } = await begin();
      for (const signature of [
        sign(challenge, DIGEST, 2),
        sign(challenge, OTHER_DIGEST),
        sign(Buffer.alloc(64).toString('base64url')),
        b64(64, 0xff),
        b64(63),
        'not base64url!',
        42,
        undefined,
      ]) {
        expect(await failure(verify(challengeId, signature))).toBe('400 TransactionConfirmationInvalid');
      }
      expect(limiter.accounts.size).toBe(1);
    });

    it('refuses a challenge of another payment, another session, another account, unknown or expired, uncounted', async () => {
      const { challengeId, challenge } = await begin();
      const other = await logins.register({
        email: 'bob@example.com',
        kdf: kdf(),
        loginProof: proof(3),
        confirmKey: confirmKey(1),
      });
      const others = await confirmations.beginConfirmation({
        accountId: other.accountId,
        sessionKey: SESSION,
        client: null,
        digest: DIGEST,
      });
      for (const attempt of [
        // The challenge of this payment presented for another one (also signed for that one).
        () => verify(challengeId, sign(challenge, OTHER_DIGEST), OTHER_DIGEST),
        () => verify(challengeId, sign(challenge), DIGEST, 'session-key-b'),
        () => verify(others.challengeId, sign(others.challenge)),
        () => verify('00000000-0000-4000-8000-0000000000ff', sign(challenge)),
        () => verify(challengeId, sign(challenge), DIGEST.subarray(1)),
        () => verify('not-a-uuid', sign(challenge)),
        () => verify(undefined, sign(challenge)),
      ]) {
        expect(await failure(attempt())).toBe('400 TransactionConfirmationInvalid');
      }
      await owner.query(`UPDATE "passkey_challenge" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
        challengeId,
      ]);
      expect(await failure(verify(challengeId, sign(challenge)))).toBe('400 TransactionConfirmationInvalid');
      expect(limiter.accounts.size).toBe(0);
    });

    it('answers 409 EmailAccountRequired for a passkey account', async () => {
      const { challengeId, challenge } = await begin();
      expect(
        await failure(
          confirmations.verifyConfirmation({
            accountId: PASSKEY_ACCOUNT,
            sessionKey: SESSION,
            challengeId,
            digest: DIGEST,
            signature: sign(challenge),
          }),
        ),
      ).toBe('409 EmailAccountRequired');
    });

    it('holds the address after 10 bad signatures, also for a good one, and the sign-in with it', async () => {
      const { challengeId, challenge } = await begin();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        await verify(challengeId, sign(challenge, DIGEST, 2), DIGEST, SESSION, client(`c${n}`)).catch(() => undefined);
      }
      const held = await verify(challengeId, sign(challenge), DIGEST, SESSION, client('fresh')).catch((error) => error);
      expect(held.getResponse()).toMatchObject({ code: 'EmailLoginRateLimited', retryAfter: 900 });
      expect(await failure(logins.login({ email: 'alice@example.com', loginProof: proof(1) }, client('other')))).toBe(
        '429 EmailLoginRateLimited',
      );
    });

    it('is held by failed sign-ins of the address as well', async () => {
      const { challengeId, challenge } = await begin();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        await logins
          .login({ email: 'alice@example.com', loginProof: proof(9) }, client('guesser'))
          .catch(() => undefined);
      }
      expect(await failure(verify(challengeId, sign(challenge)))).toBe('429 EmailLoginRateLimited');
    });
  });

  describe('use, in the transaction that queues the payment', () => {
    it('uses the confirmation up once: a replay is refused', async () => {
      const value = await confirmed();
      await inTransaction(value);
      expect(await rows()).toEqual([]);
      expect(await failure(inTransaction(value))).toBe('400 TransactionConfirmationInvalid');
      expect(await failure(verify(value.challengeId, sign(value.challenge)))).toBe(
        '400 TransactionConfirmationInvalid',
      );
    });

    it('keeps it when the payment is refused afterwards (the transaction rolls back)', async () => {
      const value = await confirmed();
      await expect(
        api.transaction(async (manager) => {
          await confirmations.useConfirmation(manager, value);
          throw new Error('refused under the lock');
        }),
      ).rejects.toThrow('refused under the lock');
      expect(await rows()).toHaveLength(1);
      await inTransaction(value);
    });

    it('lets one of two parallel uses win', async () => {
      const value = await confirmed();
      const results = await Promise.allSettled([inTransaction(value), inTransaction(value)]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('refuses once the password (its confirmation key) changed, also while the change is still running', async () => {
      const value = await confirmed();
      const holder = new Client({ connectionString: testDatabaseUrl() });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`UPDATE "email_login" SET "confirm_key" = $2 WHERE "wallet_account_id" = $1`, [
          account,
          Buffer.from(confirmKey(2), 'base64url'),
        ]);
        const use = inTransaction(value).catch((error) => error);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await holder.query('COMMIT');
        expect((await use).getResponse()).toMatchObject({ code: 'TransactionConfirmationInvalid' });
      } finally {
        await holder.end();
      }
      expect(await rows()).toHaveLength(1);
      // The signature under the old key no longer verifies either; one of the new key does.
      expect(await failure(verify(value.challengeId, sign(value.challenge)))).toBe(
        '400 TransactionConfirmationInvalid',
      );
      expect((await verify(value.challengeId, sign(value.challenge, DIGEST, 2))).confirmKey).toEqual(
        Buffer.from(confirmKey(2), 'base64url'),
      );
    });
  });
});
