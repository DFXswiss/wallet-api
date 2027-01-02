import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { SessionService } from '../../src/auth/session.service';
import { ClientKeys } from '../../src/common/client-key.service';
import { walletError } from '../../src/common/wallet-error';
import { API_ROLE } from '../../src/database/database-roles';
import { WalletFeatures } from '../../src/config/wallet-features';
import {
  EMAIL_CONFIRMATION_KEY_INFO,
  EMAIL_CONFIRMATION_SIGNATURE_DOMAIN,
  EmailConfirmations,
  emailConfirmationMessage,
  verifyEmailConfirmationSignature,
} from '../../src/email-login/email-confirmation';
import type { VerifiedPasswordConfirmation } from '../../src/bitcoin/transaction-confirmations';

/** What `verifyConfirmation` answers here beyond #176's type: the challenge and the key, for the use. */
type VerifiedEmailConfirmation = VerifiedPasswordConfirmation & { challenge: string; confirmPublicKey: Buffer };
import {
  EMAIL_LOGIN_FAILURES_PER_ACCOUNT,
  EMAIL_LOGIN_FAILURE_WINDOW_MS,
  EMAIL_SESSION_FAILURES_PER_SESSION,
  EmailLoginLimiter,
} from '../../src/email-login/email-login-limiter';
import { EmailLoginService } from '../../src/email-login/email-login.service';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION, PasskeyService } from '../../src/passkey/passkey.service';
import { b64, failure, kdf, passphraseSlot, uuid } from '../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { lifetimesWith } from '../wallet-lifetimes.fixtures';
import { SESSION_SECRET, configOf, confirmPublicKey, confirmSignature, emailLoginKeys, proof } from './fixtures';

const LOGIN = 'wallet_api_email_confirm_test';
const PASSKEY_ACCOUNT = '00000000-0000-4000-8000-0000000000ea';
const SESSION = 'session-key-a';
/** The digest #176 binds a payment with (`confirmationDigest(target)`); here of two arbitrary payments. */
const DIGEST = createHash('sha256').update('payment one').digest();
const OTHER_DIGEST = createHash('sha256').update('payment two').digest();
const client = (name: string): ClientKeys => ({ key: `${name}-key`, networkKey: `${name}-network` });

/** What the device signs for a challenge (base64url), with the confirmation key of `fill`. */
const sign = (challenge: string, fill = 1) =>
  confirmSignature(emailConfirmationMessage(Buffer.from(challenge, 'base64url')), fill);

/**
 * The provider of the transaction confirmation of an e-mail account (`PasswordConfirmations` of
 * DFXswiss/wallet-api#176; README.md, "E-mail login", "Transaction confirmation") on Postgres, as the login of the
 * service with only the grants of `wallet_api`: the one-time challenge bound to the payment's digest, the account and
 * the session; the Ed25519 signature of exactly the challenge under the stored public key with the failure throttle of
 * its session; and its use in the caller's transaction while the key is unchanged. Needs SYNC_TEST_DATABASE_URL.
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

  const build = () => new EmailConfirmations(api, limiter, passkeys);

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
      confirmPublicKey: confirmPublicKey(1),
    }));
  });

  const begin = (digest: Uint8Array = DIGEST, session = SESSION, accountId = account) =>
    confirmations.beginConfirmation({ accountId, sessionKey: session, client: client('a'), digest });
  const verify = (
    challengeId: unknown,
    signature: unknown,
    digest: Uint8Array = DIGEST,
    session = SESSION,
    from: ClientKeys | null | undefined = client('a'),
    accountId = account,
  ) =>
    confirmations.verifyConfirmation({ accountId, sessionKey: session, challengeId, digest, signature, client: from });
  /** A begin and the device's signature: what a submit carries, checked. */
  const confirmed = async () => {
    const { challengeId, challenge } = await begin();
    return verify(challengeId, sign(challenge));
  };
  const inTransaction = (value: VerifiedPasswordConfirmation) =>
    api.transaction((manager) => confirmations.useConfirmation(manager, value));
  const rows = () => owner.query(`SELECT "id" FROM "passkey_challenge" WHERE "purpose" = 'password-confirm'`);
  /**
   * A challenge row of another purpose (`confirm`, `step-up`) of this account and session that carries the digest of the
   * payment, as the provider's own challenge does.
   */
  const foreignRow = async (purpose: string): Promise<{ id: string; challenge: string }> => {
    const challenge = Buffer.concat([randomBytes(32), DIGEST]).toString('base64url');
    const id = randomUUID();
    await owner.query(
      `INSERT INTO "passkey_challenge" ("id", "wallet_account_id", "challenge", "purpose", "session_key", "expires_at")
       VALUES ($1, $2, $3, $4, $5, now() + interval '5 minutes')`,
      [id, account, challenge, purpose, SESSION],
    );
    return { id, challenge };
  };
  const withoutKey = () =>
    owner.query(`UPDATE "email_login" SET "confirm_public_key" = NULL, "confirm_key_version" = NULL`);

  describe('the message and the verification', () => {
    it('is the UTF-8 domain, a line feed and the 64 challenge bytes', () => {
      const challenge = Buffer.alloc(64, 3);
      expect(emailConfirmationMessage(challenge)).toEqual(
        Buffer.concat([Buffer.from('dfx-wallet-email-transaction-confirmation:v1\n', 'utf8'), challenge]),
      );
      expect(EMAIL_CONFIRMATION_SIGNATURE_DOMAIN).toBe('dfx-wallet-email-transaction-confirmation:v1');
    });

    it('verifies an Ed25519 signature of exactly that message with the public key, and never throws', () => {
      const challenge = Buffer.concat([Buffer.alloc(32, 9), DIGEST]);
      const key = Buffer.from(confirmPublicKey(1), 'base64url');
      const signature = Buffer.from(sign(challenge.toString('base64url')), 'base64url');
      expect(verifyEmailConfirmationSignature(key, challenge, signature)).toBe(true);
      expect(
        verifyEmailConfirmationSignature(Buffer.from(confirmPublicKey(2), 'base64url'), challenge, signature),
      ).toBe(false);
      expect(verifyEmailConfirmationSignature(key, Buffer.concat([Buffer.alloc(32, 9), OTHER_DIGEST]), signature)).toBe(
        false,
      );
      expect(verifyEmailConfirmationSignature(key.subarray(1), challenge, signature)).toBe(false);
      expect(verifyEmailConfirmationSignature(key, challenge.subarray(1), signature)).toBe(false);
      expect(verifyEmailConfirmationSignature(key, challenge, signature.subarray(1))).toBe(false);
      expect(verifyEmailConfirmationSignature(Buffer.alloc(32, 0xff), challenge, signature)).toBe(false);
    });
  });

  describe('isPasswordAccount', () => {
    it('is true only for an e-mail account that never had a passkey, also a revoked one, whatever the switches', async () => {
      expect(await confirmations.isPasswordAccount(account)).toBe(true);
      expect(await confirmations.isPasswordAccount(PASSKEY_ACCOUNT)).toBe(false);
      // Without a key it is still an e-mail account (its begin answers 409 ConfirmationKeyMissing).
      await withoutKey();
      expect(await confirmations.isPasswordAccount(account)).toBe(true);
      await owner.query(
        `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle",
           "revoked_at") VALUES ($1, 'b3RoZXI', 'pk', 'handle', now())`,
        [account],
      );
      expect(await confirmations.isPasswordAccount(account)).toBe(false);
    });
  });

  describe('beginConfirmation', () => {
    it('stores a one-time challenge of the account and session that ends with the digest, with the key parameters', async () => {
      const begun = await begin();
      const bytes = Buffer.from(begun.challenge, 'base64url');
      expect(bytes).toHaveLength(64);
      expect(bytes.subarray(32)).toEqual(DIGEST);
      expect(begun.keyParameters).toEqual({
        kdf: kdf({ salt: b64(16, 21) }),
        algorithm: 'Ed25519',
        keyInfo: 'dfx-wallet-email-confirm-v1',
      });
      expect(EMAIL_CONFIRMATION_KEY_INFO).toBe('dfx-wallet-email-confirm-v1');
      expect(Object.keys((begun.keyParameters as Record<string, unknown>).kdf as object)).toEqual([
        'name',
        'version',
        'memoryKiB',
        'iterations',
        'parallelism',
        'salt',
      ]);
      const [row] = await owner.query(
        `SELECT "purpose", "wallet_account_id", "session_key", "challenge", "client_key",
           "expires_at" - now() <= interval '5 minutes' AS "short" FROM "passkey_challenge" WHERE "id" = $1`,
        [begun.challengeId],
      );
      expect(row).toEqual({
        purpose: 'password-confirm',
        wallet_account_id: account,
        session_key: SESSION,
        challenge: begun.challenge,
        client_key: 'a-key',
        short: true,
      });
      expect((await begin()).challenge).not.toBe(begun.challenge);
    });

    it('gives the challenge the lifetime of a transaction confirmation of the deployment', async () => {
      const short = new PasskeyService(
        api.getRepository(PasskeyCredential),
        api.getRepository(PasskeyChallenge),
        {} as any,
        sessions,
        api,
        {} as any,
        featuresWith({}),
        lifetimesWith({ transactionConfirmationSeconds: 60 }),
      );
      const { challengeId } = await new EmailConfirmations(api, limiter, short).beginConfirmation({
        accountId: account,
        sessionKey: SESSION,
        client: client('a'),
        digest: DIGEST,
      });
      const [row] = await owner.query(
        `SELECT "expires_at" - now() <= interval '60 seconds' AS "short" FROM "passkey_challenge" WHERE "id" = $1`,
        [challengeId],
      );
      expect(row).toEqual({ short: true });
    });

    it('keeps at most 5 live challenges per session, like a revocation', async () => {
      for (let n = 0; n < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 2; n++) {
        await begin();
      }
      expect(await rows()).toHaveLength(MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION);
    });

    it('answers 409 ConfirmationKeyMissing, with its catalog sentence, for an account without a key', async () => {
      await withoutKey();
      const refusal = await begin().catch((error) => error);
      expect(refusal.getResponse()).toEqual({
        statusCode: 409,
        code: 'ConfirmationKeyMissing',
        message: 'ConfirmationKeyMissing',
        userMessage: 'Please sign in again to confirm payments.',
        retryable: false,
      });
      expect(await rows()).toEqual([]);
      // A sign-in with the key stores it; then the begin works.
      await logins.login(
        { email: 'alice@example.com', loginProof: proof(1), confirmPublicKey: confirmPublicKey(1) },
        null,
      );
      expect((await begin()).challengeId).toBeDefined();
    });

    it('answers 409 EmailAccountRequired for a passkey account and 400 for a digest that is not 32 bytes', async () => {
      expect(await failure(begin(DIGEST, SESSION, PASSKEY_ACCOUNT))).toBe('409 EmailAccountRequired');
      expect(await failure(begin(DIGEST.subarray(1)))).toBe('400 TransactionConfirmationInvalid');
      expect(await rows()).toEqual([]);
    });

    it.each([
      [{ emailPasswordLogin: false }],
      [{ passwordWallet: false }],
      [{ emailPasswordLogin: false, passwordWallet: false }],
    ])(
      'confirms a payment of an existing e-mail account while %j, so the switch never strands its coins',
      async (switches) => {
        // The provider as the application builds it, with the switches off in its WalletFeatures: it reads none.
        const moduleRef = await Test.createTestingModule({
          providers: [
            EmailConfirmations,
            { provide: DataSource, useValue: api },
            { provide: EmailLoginLimiter, useValue: limiter },
            { provide: PasskeyService, useValue: passkeys },
            { provide: WalletFeatures, useValue: featuresWith(switches) },
          ],
        }).compile();
        const off = moduleRef.get(EmailConfirmations);
        expect(await off.isPasswordAccount(account)).toBe(true);
        const { challengeId, challenge } = await off.beginConfirmation({
          accountId: account,
          sessionKey: SESSION,
          client: null,
          digest: DIGEST,
        });
        const value = await off.verifyConfirmation({
          accountId: account,
          sessionKey: SESSION,
          challengeId,
          digest: DIGEST,
          signature: sign(challenge),
        });
        await api.transaction((manager) => off.useConfirmation(manager, value));
        expect(await rows()).toEqual([]);
        // The key, challenge and throttle checks stay: a wrong signature is still refused and counted.
        const again = await off.beginConfirmation({
          accountId: account,
          sessionKey: SESSION,
          client: null,
          digest: DIGEST,
        });
        expect(
          await failure(
            off.verifyConfirmation({
              accountId: account,
              sessionKey: SESSION,
              challengeId: again.challengeId,
              digest: DIGEST,
              signature: sign(again.challenge, 2),
            }),
          ),
        ).toBe('400 TransactionConfirmationInvalid');
        expect(limiter.sessions.size).toBe(1);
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

  describe('verifyConfirmation', () => {
    it('accepts the signature of the challenge under the account key, without using it up', async () => {
      const { challengeId, challenge } = await begin();
      const value = (await verify(challengeId, sign(challenge))) as VerifiedEmailConfirmation;
      expect(value).toEqual({
        kind: 'password',
        challengeId,
        walletAccountId: account,
        sessionKey: SESSION,
        challenge,
        confirmPublicKey: Buffer.from(confirmPublicKey(1), 'base64url'),
      });
      expect(await rows()).toHaveLength(1);
      // Without client keys (no public address) alike: the session bucket reads no client.
      expect(await verify(challengeId, sign(challenge), DIGEST, SESSION, undefined)).toEqual(value);
    });

    it('refuses a signature under another key or of another challenge, or malformed, and counts each', async () => {
      const { challengeId, challenge } = await begin();
      const other = await begin(OTHER_DIGEST);
      for (const signature of [
        sign(challenge, 2),
        sign(other.challenge),
        b64(64, 0xff),
        b64(63),
        `${sign(challenge)}=`,
        42,
        undefined,
      ]) {
        expect(await failure(verify(challengeId, signature))).toBe('400 TransactionConfirmationInvalid');
      }
      // Counted for the session alone, never for the address of the sign-in.
      expect(limiter.sessions.size).toBe(1);
      expect(limiter.accounts.size).toBe(0);
      expect(limiter.clients.size).toBe(0);
    });

    it('refuses another transaction, another session, another account, unknown or expired challenges, uncounted', async () => {
      const { challengeId, challenge } = await begin();
      const bob = await logins.register({
        email: 'bob@example.com',
        kdf: kdf(),
        loginProof: proof(3),
        confirmPublicKey: confirmPublicKey(1),
      });
      const bobs = await begin(DIGEST, SESSION, bob.accountId);
      for (const attempt of [
        // The challenge of this payment presented for another one.
        () => verify(challengeId, sign(challenge), OTHER_DIGEST),
        () => verify(challengeId, sign(challenge), DIGEST, 'session-key-b'),
        () => verify(bobs.challengeId, sign(bobs.challenge)),
        () => verify('00000000-0000-4000-8000-0000000000ff', sign(challenge)),
        () => verify(challengeId, sign(challenge), DIGEST.subarray(1)),
        () => verify('not-a-uuid', sign(challenge)),
        () => verify(undefined, sign(challenge)),
        // A passkey account (no e-mail row) and an account without a key.
        () => verify(challengeId, sign(challenge), DIGEST, SESSION, client('a'), PASSKEY_ACCOUNT),
      ]) {
        expect(await failure(attempt())).toBe('400 TransactionConfirmationInvalid');
      }
      await owner.query(`UPDATE "passkey_challenge" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
        challengeId,
      ]);
      expect(await failure(verify(challengeId, sign(challenge)))).toBe('400 TransactionConfirmationInvalid');
      await withoutKey();
      expect(await failure(verify(bobs.challengeId, sign(bobs.challenge)))).toBe('400 TransactionConfirmationInvalid');
      expect(limiter.sessions.size).toBe(0);
    });

    it('holds the session after 10 wrong signatures, also for a right one, but not another session or the sign-in', async () => {
      const { challengeId, challenge } = await begin();
      const before = Date.now();
      for (let n = 0; n < EMAIL_SESSION_FAILURES_PER_SESSION; n++) {
        expect(await failure(verify(challengeId, sign(challenge, 2), DIGEST, SESSION, client(`c${n}`)))).toBe(
          '400 TransactionConfirmationInvalid',
        );
      }
      const held = await verify(challengeId, sign(challenge), DIGEST, SESSION, client('fresh')).catch((error) => error);
      const passedMs = Date.now() - before;
      const { code, retryAfter } = held.getResponse();
      expect(code).toBe('EmailLoginRateLimited');
      // The window from the first failure on, less what passed since, however long that took (A38: no time window).
      expect(retryAfter).toBeLessThanOrEqual(EMAIL_LOGIN_FAILURE_WINDOW_MS / 1000);
      expect(retryAfter).toBeGreaterThanOrEqual(Math.ceil((EMAIL_LOGIN_FAILURE_WINDOW_MS - passedMs) / 1000));
      // Another session of the account confirms, and the sign-in of the address is not held.
      const other = await begin(DIGEST, 'session-key-b');
      expect((await verify(other.challengeId, sign(other.challenge), DIGEST, 'session-key-b')).challengeId).toBe(
        other.challengeId,
      );
      expect(
        (await logins.login({ email: 'alice@example.com', loginProof: proof(1) }, client('other'))).accountId,
      ).toBe(account);
    });

    it('counts parallel wrong signatures exactly: 10 refused, every further one held', async () => {
      const { challengeId, challenge } = await begin();
      const answers = await Promise.all(
        Array.from({ length: EMAIL_SESSION_FAILURES_PER_SESSION + 5 }, () =>
          failure(verify(challengeId, sign(challenge, 2))),
        ),
      );
      expect(answers.filter((answer) => answer === '400 TransactionConfirmationInvalid')).toHaveLength(
        EMAIL_SESSION_FAILURES_PER_SESSION,
      );
      expect(answers.filter((answer) => answer === '429 EmailLoginRateLimited')).toHaveLength(5);
      expect(await failure(verify(challengeId, sign(challenge)))).toBe('429 EmailLoginRateLimited');
    });

    it('is not held by failed sign-ins of the address, which anyone who knows it can cause', async () => {
      const { challengeId, challenge } = await begin();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        expect(
          await failure(logins.login({ email: 'alice@example.com', loginProof: proof(9) }, client(`guesser${n}`))),
        ).toBe('401 EmailLoginFailed');
      }
      expect(await failure(logins.login({ email: 'alice@example.com', loginProof: proof(1) }, null))).toBe(
        '429 EmailLoginRateLimited',
      );
      expect((await verify(challengeId, sign(challenge))).challengeId).toBe(challengeId);
    });

    it('refuses a challenge of another purpose with the payment digest, signed with the right key, uncounted', async () => {
      for (const purpose of ['confirm', 'step-up']) {
        const other = await foreignRow(purpose);
        expect(await failure(verify(other.id, sign(other.challenge)))).toBe('400 TransactionConfirmationInvalid');
      }
      expect(limiter.sessions.size).toBe(0);
    });

    it('holds the session before it reads the challenge, also for an unknown one', async () => {
      const { challengeId, challenge } = await begin();
      for (let n = 0; n < EMAIL_SESSION_FAILURES_PER_SESSION; n++) {
        await failure(verify(challengeId, sign(challenge, 2)));
      }
      expect(await failure(verify('00000000-0000-4000-8000-0000000000ff', sign(challenge)))).toBe(
        '429 EmailLoginRateLimited',
      );
    });

    it('shares the bucket of its session with the step-up of the password change', async () => {
      const { challengeId, challenge } = await begin();
      const wrongStepUp = () =>
        logins.changePassword(
          account,
          { id: '00000000-0000-4000-8000-0000000000fe', key: SESSION },
          {
            loginProof: proof(7),
            kdf: kdf(),
            newLoginProof: proof(2),
            newConfirmPublicKey: confirmPublicKey(2),
            slots: [{ secretId: uuid('d', 1), slot: passphraseSlot({ id: uuid('f', 1) }) }],
          },
        );
      for (let n = 0; n < EMAIL_SESSION_FAILURES_PER_SESSION; n++) {
        expect(await failure(wrongStepUp())).toBe('401 EmailLoginFailed');
      }
      expect(await failure(verify(challengeId, sign(challenge)))).toBe('429 EmailLoginRateLimited');
      expect(await failure(wrongStepUp())).toBe('429 EmailLoginRateLimited');
    });
  });

  describe('useConfirmation, in the transaction that queues the payment', () => {
    it('uses the confirmation up once: a replay is refused', async () => {
      const value = await confirmed();
      await inTransaction(value);
      expect(await rows()).toEqual([]);
      expect(await failure(inTransaction(value))).toBe('400 TransactionConfirmationInvalid');
      expect(await failure(verify(value.challengeId, sign((value as VerifiedEmailConfirmation).challenge)))).toBe(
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

    it('refuses a confirmation this provider did not check', async () => {
      const value = await confirmed();
      const bare: VerifiedPasswordConfirmation = {
        kind: 'password',
        challengeId: value.challengeId,
        walletAccountId: value.walletAccountId,
        sessionKey: value.sessionKey,
      };
      expect(await failure(inTransaction(bare))).toBe('400 TransactionConfirmationInvalid');
      expect(await failure(inTransaction({ ...bare, challenge: 'x' } as VerifiedPasswordConfirmation))).toBe(
        '400 TransactionConfirmationInvalid',
      );
      expect(await rows()).toHaveLength(1);
    });

    it('uses only a password-confirm challenge: a confirm or step-up row with the digest is refused and kept', async () => {
      for (const purpose of ['confirm', 'step-up']) {
        const other = await foreignRow(purpose);
        const value = {
          kind: 'password',
          challengeId: other.id,
          walletAccountId: account,
          sessionKey: SESSION,
          challenge: other.challenge,
          confirmPublicKey: Buffer.from(confirmPublicKey(1), 'base64url'),
        } as VerifiedPasswordConfirmation;
        expect(await failure(inTransaction(value))).toBe('400 TransactionConfirmationInvalid');
      }
      expect(await owner.query(`SELECT "purpose" FROM "passkey_challenge" ORDER BY "purpose"`)).toEqual([
        { purpose: 'confirm' },
        { purpose: 'step-up' },
      ]);
    });

    it('uses it only for its own session and account, and only while it is unexpired', async () => {
      const value = (await confirmed()) as VerifiedEmailConfirmation;
      // Another account with the same confirmation key, so only the account of the challenge row decides.
      const bob = await logins.register({
        email: 'bob@example.com',
        kdf: kdf(),
        loginProof: proof(3),
        confirmPublicKey: confirmPublicKey(1),
      });
      for (const other of [
        { ...value, sessionKey: 'session-key-b' },
        { ...value, walletAccountId: bob.accountId },
      ]) {
        expect(await failure(inTransaction(other))).toBe('400 TransactionConfirmationInvalid');
      }
      expect(await rows()).toHaveLength(1);
      // It expires between the check and the use.
      await owner.query(`UPDATE "passkey_challenge" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
        value.challengeId,
      ]);
      expect(await failure(inTransaction(value))).toBe('400 TransactionConfirmationInvalid');
    });

    it('refuses once the password (its public key) changed, also while the change is still running', async () => {
      const value = await confirmed();
      const holder = new Client({ connectionString: testDatabaseUrl() });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`UPDATE "email_login" SET "confirm_public_key" = $2 WHERE "wallet_account_id" = $1`, [
          account,
          Buffer.from(confirmPublicKey(2), 'base64url'),
        ]);
        const use = inTransaction(value).catch((error) => error);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await holder.query('COMMIT');
        expect((await use).getResponse()).toMatchObject({ code: 'TransactionConfirmationInvalid' });
      } finally {
        await holder.end();
      }
      expect(await rows()).toHaveLength(1);
      const challenge = (value as VerifiedEmailConfirmation).challenge;
      expect(await failure(verify(value.challengeId, sign(challenge)))).toBe('400 TransactionConfirmationInvalid');
      expect((await verify(value.challengeId, sign(challenge, 2))).challengeId).toBe(value.challengeId);
    });
  });
});
