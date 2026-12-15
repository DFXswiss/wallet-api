import { JwtService } from '@nestjs/jwt';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { SessionService } from '../../src/auth/session.service';
import { ClientKeys } from '../../src/common/client-key.service';
import { walletError } from '../../src/common/wallet-error';
import { API_ROLE } from '../../src/database/database-roles';
import {
  EMAIL_CONFIRMATION_DOMAIN,
  EmailConfirmationTarget,
  EmailConfirmations,
  VerifiedEmailConfirmation,
  emailChallengeConfirms,
  emailConfirmationChallenge,
  emailConfirmationDigest,
  useEmailConfirmation,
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
import { SESSION_SECRET, configOf, emailLoginKeys, proof } from './fixtures';
import { createHash } from 'node:crypto';

const LOGIN = 'wallet_api_email_confirm_test';
const PASSKEY_ACCOUNT = '00000000-0000-4000-8000-0000000000ea';
const SESSION = 'session-key-a';
const TARGET: EmailConfirmationTarget = {
  blockchain: 'Bitcoin',
  prepareId: '00000000-0000-4000-8000-0000000000b1',
  txid: 'ab'.repeat(32),
};
const client = (name: string): ClientKeys => ({ key: `${name}-key`, networkKey: `${name}-network` });

/**
 * The transaction confirmation of an e-mail account on Postgres (README.md, "E-mail login", "Transaction confirmation";
 * owner decision of 15.12.2026, option A), as the login of the service with only the grants of `wallet_api`: the binding
 * of the challenge to account, session and payment, the check of a fresh login proof with the throttle of the login, and
 * the use in the caller's transaction while the password is unchanged. Needs SYNC_TEST_DATABASE_URL.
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

  const build = (switches = {}, configured = true) =>
    new EmailConfirmations(api, emailLoginKeys(configured), limiter, passkeys, featuresWith(switches));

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
    // A fresh throttle per test, shared by the login and the confirmation as in the module.
    limiter = new EmailLoginLimiter();
    logins = new EmailLoginService(api, emailLoginKeys(), sessions, passkeys, new EncryptedSecretStore(api), limiter);
    confirmations = build();
    ({ accountId: account } = await logins.register({
      email: 'alice@example.com',
      kdf: kdf({ salt: b64(16, 21) }),
      loginProof: proof(1),
    }));
  });

  const begin = (target = TARGET, session = SESSION) => confirmations.begin(account, session, client('a'), target);
  const verify = (challengeId: string, loginProof = proof(1), target = TARGET, session = SESSION) =>
    confirmations.verify(account, session, target, { challengeId, loginProof }, client('a'));
  const inTransaction = (confirmed: VerifiedEmailConfirmation) =>
    api.transaction((manager) => useEmailConfirmation(manager, confirmed));
  const rows = () => owner.query(`SELECT "id" FROM "passkey_challenge" WHERE "purpose" = 'password-confirm'`);

  describe('the binding', () => {
    it('is a 32-byte nonce and the SHA-256 of the domain and the payment', () => {
      const nonce = Buffer.alloc(32, 5);
      const challenge = Buffer.from(emailConfirmationChallenge(TARGET, nonce), 'base64url');
      const expected = createHash('sha256')
        .update([EMAIL_CONFIRMATION_DOMAIN, 'Bitcoin', TARGET.prepareId, TARGET.txid].join('\n'))
        .digest();
      expect(challenge).toEqual(Buffer.concat([nonce, expected]));
      expect(
        emailConfirmationDigest({ ...TARGET, prepareId: TARGET.prepareId.toUpperCase(), txid: 'AB'.repeat(32) }),
      ).toEqual(expected);
      expect(() => emailConfirmationChallenge(TARGET, Buffer.alloc(31))).toThrow('32 bytes');
      expect(emailConfirmationChallenge(TARGET)).not.toBe(emailConfirmationChallenge(TARGET));
    });

    it('confirms exactly its payment', () => {
      const challenge = emailConfirmationChallenge(TARGET);
      expect(emailChallengeConfirms(challenge, TARGET)).toBe(true);
      for (const other of [
        { ...TARGET, blockchain: 'BitcoinTestnet4' },
        { ...TARGET, prepareId: '00000000-0000-4000-8000-0000000000b2' },
        { ...TARGET, txid: 'cd'.repeat(32) },
      ]) {
        expect(emailChallengeConfirms(challenge, other)).toBe(false);
      }
      expect(emailChallengeConfirms(b64(48), TARGET)).toBe(false);
    });
  });

  describe('begin', () => {
    it('stores a single-use challenge of the account, the session and exactly this payment', async () => {
      const { challengeId } = await begin();
      const [row] = await owner.query(
        `SELECT "purpose", "wallet_account_id", "session_key", "challenge", "client_key",
           "expires_at" - now() <= interval '5 minutes' AS "short" FROM "passkey_challenge" WHERE "id" = $1`,
        [challengeId],
      );
      expect(row).toMatchObject({
        purpose: 'password-confirm',
        wallet_account_id: account,
        session_key: SESSION,
        client_key: 'a-key',
        short: true,
      });
      expect(emailChallengeConfirms(row.challenge, TARGET)).toBe(true);
      expect(await confirmations.isEmailAccount(account)).toBe(true);
      expect(await confirmations.isEmailAccount(PASSKEY_ACCOUNT)).toBe(false);
    });

    it('keeps at most 5 live challenges per session, like a revocation', async () => {
      for (let n = 0; n < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 2; n++) {
        await begin();
      }
      expect(await rows()).toHaveLength(MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION);
    });

    it('answers 409 EmailAccountRequired for a passkey account, and stores nothing', async () => {
      expect(await failure(confirmations.begin(PASSKEY_ACCOUNT, SESSION, null, TARGET))).toBe(
        '409 EmailAccountRequired',
      );
      expect(await rows()).toEqual([]);
    });

    it.each([
      [{ emailPasswordLogin: false }, true, '403 WalletFeatureDisabled'],
      [{ passwordWallet: false }, true, '403 WalletFeatureDisabled'],
      [{}, false, '503 EmailLoginNotConfigured'],
    ])('refuses with switches %j and secrets %s: %s, before any read', async (switches, configured, answer) => {
      const off = build(switches, configured);
      expect(await failure(off.begin(account, SESSION, null, TARGET))).toBe(answer);
      expect(
        await failure(
          off.verify(account, SESSION, TARGET, { challengeId: TARGET.prepareId, loginProof: proof(1) }, null),
        ),
      ).toBe(answer);
      expect(await rows()).toEqual([]);
    });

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
      const limited = walletError(429, 'ChallengeRateLimited');
      for (const error of [limited, new Error('connection lost')]) {
        const store = jest.spyOn(passkeys, 'storeEmailConfirmation').mockRejectedValueOnce(error);
        await expect(begin()).rejects.toBe(error);
        store.mockRestore();
      }
    });
  });

  describe('verify', () => {
    it('checks a fresh proof against the challenge without using it up', async () => {
      const { challengeId } = await begin();
      const confirmed = await verify(challengeId);
      expect(confirmed).toMatchObject({ kind: 'email', challengeId, walletAccountId: account, sessionKey: SESSION });
      expect(confirmed.verifier).toHaveLength(32);
      expect(await rows()).toHaveLength(1);
      // Checked again (a retry before the payment is queued) it still passes.
      expect(await verify(challengeId)).toEqual(confirmed);
    });

    it.each([
      ['no object', null],
      ['a list', []],
      ['a text', 'confirm'],
      ['no challenge id', { loginProof: proof(1) }],
      ['a challenge id that is no UUID', { challengeId: 'x', loginProof: proof(1) }],
    ])('refuses %s with 400 TransactionConfirmationInvalid', async (_case, confirmation) => {
      expect(await failure(confirmations.verify(account, SESSION, TARGET, confirmation, null))).toBe(
        '400 TransactionConfirmationInvalid',
      );
    });

    it('refuses a malformed proof with 400 LoginProofInvalid, without counting a failure', async () => {
      const { challengeId } = await begin();
      expect(await failure(verify(challengeId, 'x'))).toBe('400 LoginProofInvalid');
      expect(limiter.accounts.size).toBe(0);
    });

    it('answers 409 EmailAccountRequired for a passkey account', async () => {
      const { challengeId } = await begin();
      expect(
        await failure(
          confirmations.verify(PASSKEY_ACCOUNT, SESSION, TARGET, { challengeId, loginProof: proof(1) }, null),
        ),
      ).toBe('409 EmailAccountRequired');
    });

    it('refuses a challenge of another payment, session or account, an unknown, used or expired one', async () => {
      const { challengeId } = await begin();
      const other = await logins.register({ email: 'bob@example.com', kdf: kdf(), loginProof: proof(3) });
      const { challengeId: othersChallenge } = await confirmations.begin(other.accountId, SESSION, null, TARGET);
      for (const attempt of [
        () => verify(challengeId, proof(1), { ...TARGET, txid: 'cd'.repeat(32) }),
        () => verify(challengeId, proof(1), { ...TARGET, prepareId: '00000000-0000-4000-8000-0000000000b2' }),
        () => verify(challengeId, proof(1), TARGET, 'session-key-b'),
        () => verify(othersChallenge),
        () => verify('00000000-0000-4000-8000-0000000000ff'),
      ]) {
        expect(await failure(attempt())).toBe('400 TransactionConfirmationInvalid');
      }
      await owner.query(`UPDATE "passkey_challenge" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
        challengeId,
      ]);
      expect(await failure(verify(challengeId))).toBe('400 TransactionConfirmationInvalid');
      // None of these was a wrong password.
      expect(limiter.accounts.size).toBe(0);
    });

    it('answers a wrong proof with 401 EmailLoginFailed and holds the address like the login does', async () => {
      const { challengeId } = await begin();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        expect(await failure(verify(challengeId, proof(9)))).toBe('401 EmailLoginFailed');
      }
      const held = await verify(challengeId).catch((error) => error);
      expect(held.getResponse()).toMatchObject({ code: 'EmailLoginRateLimited', retryAfter: 900 });
      // The same throttle as the sign-in of the address.
      expect(await failure(logins.login({ email: 'alice@example.com', loginProof: proof(1) }, client('fresh')))).toBe(
        '429 EmailLoginRateLimited',
      );
    });

    it('is held by failed sign-ins of the address as well', async () => {
      const { challengeId } = await begin();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        await logins
          .login({ email: 'alice@example.com', loginProof: proof(9) }, client('guesser'))
          .catch(() => undefined);
      }
      expect(await failure(verify(challengeId))).toBe('429 EmailLoginRateLimited');
    });
  });

  describe('use, in the transaction that queues the payment', () => {
    it('uses the confirmation up once', async () => {
      const confirmed = await verify((await begin()).challengeId);
      await inTransaction(confirmed);
      expect(await rows()).toEqual([]);
      expect(await failure(inTransaction(confirmed))).toBe('400 TransactionConfirmationInvalid');
      expect(await failure(verify(confirmed.challengeId))).toBe('400 TransactionConfirmationInvalid');
    });

    it('keeps it when the payment is refused afterwards (the transaction rolls back)', async () => {
      const confirmed = await verify((await begin()).challengeId);
      await expect(
        api.transaction(async (manager) => {
          await useEmailConfirmation(manager, confirmed);
          throw new Error('refused under the lock');
        }),
      ).rejects.toThrow('refused under the lock');
      expect(await rows()).toHaveLength(1);
      await inTransaction(confirmed);
    });

    it('lets one of two parallel uses win', async () => {
      const confirmed = await verify((await begin()).challengeId);
      const results = await Promise.allSettled([inTransaction(confirmed), inTransaction(confirmed)]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('refuses once the password changed since the check, also when the change is still running', async () => {
      const confirmed = await verify((await begin()).challengeId);
      const holder = new Client({ connectionString: testDatabaseUrl() });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`UPDATE "email_login" SET "verifier" = $2 WHERE "wallet_account_id" = $1`, [
          account,
          Buffer.alloc(32, 7),
        ]);
        const use = inTransaction(confirmed).catch((error) => error);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await holder.query('COMMIT');
        expect((await use).getResponse()).toMatchObject({ code: 'TransactionConfirmationInvalid' });
      } finally {
        await holder.end();
      }
      expect(await rows()).toHaveLength(1);
    });
  });
});
