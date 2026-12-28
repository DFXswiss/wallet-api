import { JwtService } from '@nestjs/jwt';
import { createHmac } from 'node:crypto';
import { Client } from 'pg';
import { DataSource, EntityManager } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionService } from '../../src/auth/session.service';
import { ClientKeys } from '../../src/common/client-key.service';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import {
  EMAIL_LOGIN_FAILURES_PER_ACCOUNT,
  EMAIL_LOGIN_FAILURES_PER_CLIENT,
  EMAIL_LOGIN_FAILURE_WINDOW_MS,
  EMAIL_SESSION_FAILURES_PER_SESSION,
  EmailLoginLimiter,
} from '../../src/email-login/email-login-limiter';
import { EmailLoginKeys } from '../../src/email-login/email-login.keys';
import { EmailLoginService } from '../../src/email-login/email-login.service';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { WalletSeedService } from '../../src/encrypted-secret/wallet-seed.service';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { EmailLogin1799231000000 } from '../../src/migrations/1799231000000-EmailLogin';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  PasskeyService,
} from '../../src/passkey/passkey.service';
import { SessionReloadService } from '../../src/session-reload/session-reload.service';
import { b64, failure, kdf, passphraseSlot, payload, uuid } from '../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import {
  LOOKUP_SECRET,
  SESSION_SECRET,
  VERIFIER_SECRET,
  configOf,
  confirmPublicKey,
  emailLoginKeys,
  proof,
} from './fixtures';

const LOGIN = 'wallet_api_email_test';
const PASSKEY_ACCOUNT = '00000000-0000-4000-8000-0000000000e9';

async function apiSource(): Promise<DataSource> {
  const url = new URL(testDatabaseUrl());
  url.username = LOGIN;
  url.password = 'email-test';
  const source = new DataSource({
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
  await source.initialize();
  return source;
}

const client = (name: string): ClientKeys => ({ key: `${name}-key`, networkKey: `${name}-network` });

/**
 * The e-mail login on Postgres (feature `emailPasswordLogin`; README.md "E-mail login"), as the login of the service
 * with only the grants of `wallet_api`: the table and its migration, the four routes' services, the enumeration- and
 * timing-uniform paths, the failure throttle, the password change under the account's lock, and an account without a
 * passkey on the existing session, passkey and seed routes. Needs SYNC_TEST_DATABASE_URL (`npm run test:sync`), a
 * database the test wipes.
 */
describe('the e-mail login in the database', () => {
  let owner: DataSource;
  let api: DataSource;
  let sessions: SessionService;
  let accounts: SessionAccountService;
  let passkeys: PasskeyService;
  let store: EncryptedSecretStore;
  let seeds: WalletSeedService;
  let keys: EmailLoginKeys;
  let limiter: EmailLoginLimiter;
  let logins: EmailLoginService;
  const waits: number[] = [];
  /** Records the `retryAfter` of a refusal (the body field the client reads) and passes the refusal on. */
  const recorded = <T>(promise: Promise<T>): Promise<T> =>
    promise.catch((error) => {
      const after = (error.getResponse() as { retryAfter?: number }).retryAfter;
      if (after !== undefined) {
        waits.push(after);
      }
      throw error;
    });
  /**
   * Checks a wait in whole seconds that was `windowMs` long at `started` (`Date.now()`) or later: at most the whole
   * window, at least what is left of it now, however long the work took (A38: no time window).
   */
  const expectWait = (wait: number, windowMs: number, started: number) => {
    expect(wait).toBeGreaterThanOrEqual(Math.ceil((windowMs - (Date.now() - started)) / 1000));
    expect(wait).toBeLessThanOrEqual(windowMs / 1000);
  };

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN
        CREATE ROLE "${LOGIN}" LOGIN PASSWORD 'email-test' NOSUPERUSER;
      END IF;
    END $$`);
    await owner.query(`GRANT "${API_ROLE}" TO "${LOGIN}"`);
    await owner.query(`GRANT CONNECT ON DATABASE "${new URL(testDatabaseUrl()).pathname.slice(1)}" TO "${LOGIN}"`);
    api = await apiSource();
    sessions = new SessionService(new JwtService(), configOf({ WALLET_SESSION_SECRET: SESSION_SECRET }));
    accounts = new SessionAccountService(sessions, api.getRepository(WalletAccount), api);
    passkeys = new PasskeyService(
      api.getRepository(PasskeyCredential),
      api.getRepository(PasskeyChallenge),
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'http://localhost:3000' }) } as any,
      sessions,
      api,
      {} as any,
      featuresWith({}),
    );
    store = new EncryptedSecretStore(api);
    seeds = new WalletSeedService(store, passkeys);
  }, 60_000);

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(async () => {
    waits.length = 0;
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`DELETE FROM "passkey_ceremony_begin"`);
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'password')`, [
      PASSKEY_ACCOUNT,
    ]);
    await owner.query(
      `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
       VALUES ($1, 'Y3JlZGVudGlhbA', 'pk', 'handle')`,
      [PASSKEY_ACCOUNT],
    );
    keys = emailLoginKeys();
    limiter = new EmailLoginLimiter();
    logins = new EmailLoginService(api, keys, sessions, passkeys, store, limiter);
  });

  const registration = (overrides: Record<string, unknown> = {}) => ({
    email: 'alice@example.com',
    kdf: kdf({ salt: b64(16, 21) }),
    loginProof: proof(1),
    confirmPublicKey: confirmPublicKey(1),
    ...overrides,
  });
  const register = (overrides: Record<string, unknown> = {}) => logins.register(registration(overrides));
  const emailRows = () =>
    owner.query(
      `SELECT "wallet_account_id", "email_key", "auth_kdf", "verifier", "confirm_public_key", "confirm_key_version" FROM "email_login"`,
    ) as Promise<
      {
        wallet_account_id: string;
        email_key: Buffer;
        auth_kdf: Record<string, unknown>;
        verifier: Buffer;
        confirm_public_key: Buffer | null;
        confirm_key_version: number | null;
      }[]
    >;
  const loginWith = (email: string, loginProof: string, from: ClientKeys | null = client('a')) =>
    recorded(logins.login({ email, loginProof }, from));
  const seedBody = (n: number) => ({
    id: uuid('d', n),
    payload: payload({ ciphertext: b64(48, n) }),
    slots: [passphraseSlot({ id: uuid('e', n) })],
  });
  const newKdf = kdf({ memoryKiB: 131072, iterations: 4, salt: b64(16, 33) });
  /** A password change in session `sessionId`; its throttle bucket is `sessionKey` (by default one per session). */
  const change = (
    account: string,
    sessionId: string,
    overrides: Record<string, unknown> = {},
    sessionKey = `key-of-${sessionId}`,
  ) =>
    recorded(
      logins.changePassword(
        account,
        { id: sessionId, key: sessionKey },
        {
          loginProof: proof(1),
          kdf: newKdf,
          newLoginProof: proof(2),
          newConfirmPublicKey: confirmPublicKey(2),
          slots: [{ secretId: uuid('d', 1), slot: passphraseSlot({ id: uuid('f', 1), wrappedKey: b64(48, 9) }) }],
          ...overrides,
        },
      ),
    );
  const sessionIdOf = async (token: string) => (await sessions.verify(token)).jti;

  describe('the table', () => {
    it("is the endpoints' alone, with one row per account and per address key", async () => {
      const [grants] = await owner.query(`SELECT
        has_table_privilege('${API_ROLE}', 'email_login', 'SELECT, INSERT, UPDATE, DELETE') AS "api",
        has_table_privilege('${SYNC_ROLE}', 'email_login', 'SELECT') AS "sync"`);
      expect(grants).toEqual({ api: true, sync: false });
      const { accountId } = await register();
      const [row] = await emailRows();
      // A second row of the same account or the same address key, and keys or verifiers of another size, are refused.
      for (const [sql, params] of [
        [
          `INSERT INTO "email_login" VALUES ($1, $2, '{}', $3, $4)`,
          [accountId, Buffer.alloc(32, 1), Buffer.alloc(32), Buffer.alloc(32)],
        ],
        [
          `INSERT INTO "email_login" VALUES ($1, $2, '{}', $3, $4)`,
          [PASSKEY_ACCOUNT, row.email_key, Buffer.alloc(32), Buffer.alloc(32)],
        ],
        [
          `INSERT INTO "email_login" VALUES ($1, $2, '{}', $3, $4)`,
          [PASSKEY_ACCOUNT, Buffer.alloc(31), Buffer.alloc(32), Buffer.alloc(32)],
        ],
        [
          `INSERT INTO "email_login" VALUES ($1, $2, '{}', $3, $4)`,
          [PASSKEY_ACCOUNT, Buffer.alloc(32), Buffer.alloc(33), Buffer.alloc(32)],
        ],
        [
          `INSERT INTO "email_login" VALUES ($1, $2, '{}', $3, $4)`,
          [PASSKEY_ACCOUNT, Buffer.alloc(32), Buffer.alloc(32), Buffer.alloc(31)],
        ],
        [
          `INSERT INTO "email_login" VALUES ($1, $2, '[]', $3, $4)`,
          [PASSKEY_ACCOUNT, Buffer.alloc(32), Buffer.alloc(32), Buffer.alloc(32)],
        ],
      ] as const) {
        await expect(api.query(sql, [...params])).rejects.toThrow();
      }
      // An account registered before the confirmation key existed has none (null); its next sign-in stores one.
      await api.query(`INSERT INTO "email_login" VALUES ($1, $2, '{}', $3, NULL)`, [
        PASSKEY_ACCOUNT,
        Buffer.alloc(32, 9),
        Buffer.alloc(32),
      ]);
      await api.query(`DELETE FROM "email_login" WHERE "wallet_account_id" = $1`, [PASSKEY_ACCOUNT]);
      // The row goes with its account.
      await api.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [accountId]);
      expect(await emailRows()).toEqual([]);
    });

    it('refuses a rollback while an e-mail account exists, and rolls back and forth without one', async () => {
      await register();
      const runner = owner.createQueryRunner();
      try {
        await expect(new EmailLogin1799231000000().down(runner)).rejects.toThrow('the rollback is refused');
        await owner.query(`TRUNCATE "wallet_account" CASCADE`);
        await new EmailLogin1799231000000().down(runner);
        expect(await owner.query(`SELECT to_regclass('email_login') AS "table"`)).toEqual([{ table: null }]);
        await new EmailLogin1799231000000().up(runner);
        expect(await owner.query(`SELECT to_regclass('email_login')::text AS "table"`)).toEqual([
          { table: 'email_login' },
        ]);
      } finally {
        await runner.release();
      }
    });
  });

  describe('POST /v1/wallet/email/register', () => {
    it('creates a password account with its e-mail row and opens a session', async () => {
      const { token, accountId } = await register({ email: '  Alice@Example.COM ', walletName: 'Savings' });
      expect(await accounts.requireAccountId(token)).toBe(accountId);
      const [account] = await owner.query(`SELECT "seed_protection" FROM "wallet_account" WHERE "id" = $1`, [
        accountId,
      ]);
      expect(account).toEqual({ seed_protection: 'password' });
      const [row] = await emailRows();
      expect(row.wallet_account_id).toBe(accountId);
      expect(row.email_key).toEqual(createHmac('sha256', LOOKUP_SECRET).update('alice@example.com').digest());
      expect(row.verifier).toEqual(createHmac('sha256', VERIFIER_SECRET).update(Buffer.alloc(32, 1)).digest());
      expect(row.auth_kdf).toEqual(kdf({ salt: b64(16, 21) }));
      expect(row.confirm_public_key).toEqual(Buffer.from(confirmPublicKey(1), 'base64url'));
      expect(row.confirm_key_version).toBe(1);
      // No address, proof or name in clear anywhere in the database.
      const [dump] = await owner.query(
        `SELECT (SELECT json_agg(e)::text FROM "email_login" e) || (SELECT json_agg(a)::text FROM "wallet_account" a)
           || (SELECT json_agg(s)::text FROM "wallet_session" s) AS "text"`,
      );
      for (const clear of ['alice', 'example', proof(1), Buffer.alloc(32, 1).toString('hex'), 'Savings']) {
        expect(dump.text.toLowerCase()).not.toContain(clear.toLowerCase());
      }
    });

    it('answers 409 EmailTaken for an address an account has, however it is written, and creates nothing', async () => {
      await register();
      for (const email of ['alice@example.com', 'ALICE@example.com', ' alice@EXAMPLE.com\t']) {
        expect(await failure(register({ email, loginProof: proof(5) }))).toBe('409 EmailTaken');
      }
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "wallet_account"`)).toEqual([{ n: 2 }]);
      // Two registrations of one address at the same time: one account.
      await owner.query(`TRUNCATE "wallet_account" CASCADE`);
      const results = await Promise.allSettled([register(), register()]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await emailRows()).toHaveLength(1);
    });

    it('rolls the account back when the network budget refuses it', async () => {
      const refusal = new Error('network budget');
      await expect(
        logins.register(registration(), () => {
          throw refusal;
        }),
      ).rejects.toBe(refusal);
      expect(await emailRows()).toEqual([]);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "wallet_account"`)).toEqual([{ n: 1 }]);
    });

    it.each([
      ['an invalid address', { email: 'alice' }, '400 EmailInvalid'],
      ['no key derivation', { kdf: undefined }, '400 EncryptedSecretInvalid'],
      ['weak parameters', { kdf: kdf({ memoryKiB: 1024 }) }, '400 KdfParametersTooWeak'],
      ['a second lane', { kdf: kdf({ parallelism: 4 }) }, '400 EncryptedSecretInvalid'],
      ['a short salt', { kdf: kdf({ salt: b64(8) }) }, '400 KdfParametersTooWeak'],
      ['no proof', { loginProof: undefined }, '400 LoginProofInvalid'],
      ['a short proof', { loginProof: b64(16) }, '400 LoginProofInvalid'],
      ['an empty wallet name', { walletName: ' ' }, '400 WalletNameInvalid'],
      ['no confirmation public key', { confirmPublicKey: undefined }, '400 ConfirmPublicKeyInvalid'],
      ['a confirmation public key of 31 bytes', { confirmPublicKey: b64(31) }, '400 ConfirmPublicKeyInvalid'],
    ])('refuses %s and stores nothing', async (_case, overrides, answer) => {
      expect(await failure(register(overrides))).toBe(answer);
      expect(await emailRows()).toEqual([]);
    });
  });

  describe('POST /v1/wallet/email/prelogin', () => {
    it('answers the stored parameters of an account in canonical order', async () => {
      await register({
        kdf: { salt: b64(16, 21), parallelism: 1, iterations: 5, memoryKiB: 70000, version: 19, name: 'argon2id' },
      });
      const { kdf: answered } = await logins.prelogin({ email: 'ALICE@example.com' }, client('a'));
      expect(JSON.stringify(answered)).toBe(
        JSON.stringify(kdf({ memoryKiB: 70000, iterations: 5, salt: b64(16, 21) })),
      );
    });

    it('answers stand-in parameters of the same shape for an unknown address, always the same ones', async () => {
      await register();
      const known = (await logins.prelogin({ email: 'alice@example.com' }, client('a'))).kdf;
      const unknown = (await logins.prelogin({ email: 'nobody@example.com' }, client('a'))).kdf;
      expect(Object.keys(unknown)).toEqual(Object.keys(known));
      expect({ ...unknown, salt: undefined }).toEqual({ ...known, salt: undefined });
      expect(Buffer.from(unknown.salt, 'base64url')).toHaveLength(16);
      expect(unknown.salt).toBe(keys.fakeSalt(keys.emailKey('nobody@example.com')));
      expect((await logins.prelogin({ email: ' Nobody@Example.com' }, client('b'))).kdf).toEqual(unknown);
      expect((await logins.prelogin({ email: 'other@example.com' }, client('b'))).kdf.salt).not.toBe(unknown.salt);
      // Another instance with the same secrets answers the same.
      const other = new EmailLoginService(api, emailLoginKeys(), sessions, passkeys, store, new EmailLoginLimiter());
      expect((await other.prelogin({ email: 'nobody@example.com' }, client('c'))).kdf).toEqual(unknown);
    });

    it('counts as a sign-in begin of the client, in the budget of authenticate/begin', async () => {
      const started = Date.now();
      for (let n = 0; n < MAX_LIVE_CHALLENGES_PER_CLIENT; n++) {
        await logins.prelogin({ email: `user${n}@example.com` }, client('busy'));
      }
      expect(await failure(logins.prelogin({ email: 'one@example.com' }, client('busy')))).toBe(
        '429 ChallengeRateLimited',
      );
      // The wait until the oldest counted begin of the client leaves the 5-minute window, in whole seconds.
      const refusal = await logins.prelogin({ email: 'one@example.com' }, client('busy')).catch((error) => error);
      const { retryAfter } = refusal.getResponse() as { retryAfter: number };
      expectWait(retryAfter, CHALLENGE_TTL_SECONDS * 1000, started);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin"`)).toEqual([
        { n: MAX_LIVE_CHALLENGES_PER_CLIENT },
      ]);
      // Another client, and a request without a public client address (which records nothing), go on.
      await logins.prelogin({ email: 'one@example.com' }, client('calm'));
      await logins.prelogin({ email: 'one@example.com' }, null);
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin"`)).toEqual([
        { n: MAX_LIVE_CHALLENGES_PER_CLIENT + 1 },
      ]);
      // An invalid address is refused before it counts.
      expect(await failure(logins.prelogin({ email: 'x' }, client('calm')))).toBe('400 EmailInvalid');
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin"`)).toEqual([
        { n: MAX_LIVE_CHALLENGES_PER_CLIENT + 1 },
      ]);
    });
  });

  describe('POST /v1/wallet/email/login', () => {
    const keyOf = async () =>
      (
        (await owner.query(`SELECT "confirm_public_key" FROM "email_login"`)) as {
          confirm_public_key: Buffer | null;
        }[]
      )[0].confirm_public_key;
    const signIn = (key: unknown, loginProof = proof(1)) =>
      recorded(logins.login({ email: 'alice@example.com', loginProof, confirmPublicKey: key }, client('a')));

    it('stores a confirmation key only while the account has none, with the successful sign-in', async () => {
      await register();
      await owner.query(`UPDATE "email_login" SET "confirm_public_key" = NULL, "confirm_key_version" = NULL`);
      // A failed sign-in stores nothing.
      expect(await failure(signIn(confirmPublicKey(4), proof(9)))).toBe('401 EmailLoginFailed');
      expect(await keyOf()).toBeNull();
      await signIn(confirmPublicKey(4));
      expect(await keyOf()).toEqual(Buffer.from(confirmPublicKey(4), 'base64url'));
      // Never replaced by a sign-in, only by a password change.
      await signIn(confirmPublicKey(5));
      expect(await keyOf()).toEqual(Buffer.from(confirmPublicKey(4), 'base64url'));
      // Without the field nothing changes.
      await signIn(undefined);
      expect(await keyOf()).toEqual(Buffer.from(confirmPublicKey(4), 'base64url'));
    });

    it('lets two parallel sign-ins store a missing key without a deadlock, both with a session', async () => {
      await register();
      await owner.query(`UPDATE "email_login" SET "confirm_public_key" = NULL, "confirm_key_version" = NULL`);
      const query = jest.spyOn(EntityManager.prototype, 'query');
      // Both read the row with the write lock at once, so the second waits for the first instead of deadlocking.
      const [first, second] = await Promise.all([signIn(confirmPublicKey(4)), signIn(confirmPublicKey(5))]);
      expect(second.accountId).toBe(first.accountId);
      expect(query.mock.calls.filter(([sql]) => /FOR NO KEY UPDATE/.test(sql))).toHaveLength(2);
      query.mockRestore();
      // The first to commit stores its key; the other finds it set and keeps it.
      expect([confirmPublicKey(4), confirmPublicKey(5)].map((key) => Buffer.from(key, 'base64url'))).toContainEqual(
        await keyOf(),
      );
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "wallet_session"`)).toEqual([{ n: 3 }]);
    });

    it('refuses an invalid confirmation key before the proof is checked, without counting a failure', async () => {
      await register();
      expect(await failure(signIn(b64(31)))).toBe('400 ConfirmPublicKeyInvalid');
      expect(await failure(signIn('x'))).toBe('400 ConfirmPublicKeyInvalid');
      expect(limiter.accounts.size).toBe(0);
    });

    it('opens a session of the account for the right proof, however the address is written', async () => {
      const { accountId } = await register();
      const signIn = await loginWith(' ALICE@example.com', proof(1));
      expect(signIn.accountId).toBe(accountId);
      expect(await accounts.requireAccountId(signIn.token)).toBe(accountId);
      expect(waits).toEqual([]);
    });

    it('answers a wrong proof and an unknown address alike, after the same work', async () => {
      await register();
      const verifies = jest.spyOn(keys, 'verifies');
      const transaction = jest.spyOn(api, 'transaction');
      const query = jest.spyOn(EntityManager.prototype, 'query');
      const wrong = await loginWith('alice@example.com', proof(2)).catch((error) => error);
      const unknown = await loginWith('nobody@example.com', proof(1)).catch((error) => error);
      expect(wrong.getStatus()).toBe(401);
      expect(wrong.getResponse()).toEqual({ statusCode: 401, code: 'EmailLoginFailed', message: 'EmailLoginFailed' });
      expect(unknown.getResponse()).toEqual(wrong.getResponse());
      // One transaction with one read (FOR SHARE), one HMAC and one constant-time comparison each.
      expect(verifies).toHaveBeenCalledTimes(2);
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(2);
      expect(query.mock.calls.every(([sql]) => /FOR SHARE/.test(sql))).toBe(true);
      verifies.mockRestore();
      transaction.mockRestore();
      query.mockRestore();
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "wallet_session"`)).toEqual([{ n: 1 }]);
    });

    it.each([
      ['an unknown address', 'nobody@example.com'],
      ['an account', 'alice@example.com'],
    ])('holds %s after 10 failures, also for the right proof, whatever client asks', async (_case, email) => {
      await register();
      const started = Date.now();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        expect(await failure(loginWith(email, proof(9), client(`c${n}`)))).toBe('401 EmailLoginFailed');
      }
      expect(await failure(loginWith(email, proof(1), client('fresh')))).toBe('429 EmailLoginRateLimited');
      expect(await failure(loginWith(email, proof(1), null))).toBe('429 EmailLoginRateLimited');
      expect(waits).toHaveLength(2);
      waits.forEach((wait) => expectWait(wait, EMAIL_LOGIN_FAILURE_WINDOW_MS, started));
      // Another address is not held.
      expect(await failure(loginWith('carol@example.com', proof(9), client('fresh')))).toBe('401 EmailLoginFailed');
    });

    it('holds a client after 20 failures over any addresses', async () => {
      await register();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_CLIENT; n++) {
        expect(await failure(loginWith(`guess${n}@example.com`, proof(9), client('guesser')))).toBe(
          '401 EmailLoginFailed',
        );
      }
      expect(await failure(loginWith('alice@example.com', proof(1), client('guesser')))).toBe(
        '429 EmailLoginRateLimited',
      );
      expect((await loginWith('alice@example.com', proof(1), client('owner'))).token).toBeDefined();
    });

    it('counts parallel wrong proofs exactly: 10 refused, every further one held', async () => {
      await register();
      const answers = await Promise.all(
        Array.from({ length: EMAIL_LOGIN_FAILURES_PER_ACCOUNT + 5 }, (_, n) =>
          failure(loginWith('alice@example.com', proof(9), client(`c${n}`))),
        ),
      );
      expect(answers.filter((answer) => answer === '401 EmailLoginFailed')).toHaveLength(
        EMAIL_LOGIN_FAILURES_PER_ACCOUNT,
      );
      expect(answers.filter((answer) => answer === '429 EmailLoginRateLimited')).toHaveLength(5);
      expect(await failure(loginWith('alice@example.com', proof(1), client('fresh')))).toBe(
        '429 EmailLoginRateLimited',
      );
    });

    it('refuses the old proof once a concurrent password change committed first', async () => {
      const { accountId, token } = await register();
      await seeds.create(accountId, seedBody(1));
      let signIn: Promise<unknown> | undefined;
      // The change holds the row FOR UPDATE when it checks the throttle the second time (the first check runs before
      // its transaction): the sign-in starts there and waits for the change's commit.
      const check = limiter.sessionRetryAfter.bind(limiter);
      let checks = 0;
      jest.spyOn(limiter, 'sessionRetryAfter').mockImplementation((walletAccountId, sessionKey) => {
        if (++checks === 2) {
          signIn = loginWith('alice@example.com', proof(1)).catch((error) => error);
        }
        return check(walletAccountId, sessionKey);
      });
      // The change goes on only once the sign-in has had time to send its read, which then waits for the commit.
      const query = EntityManager.prototype.query;
      let paused = false;
      jest.spyOn(EntityManager.prototype, 'query').mockImplementation(async function (
        this: EntityManager,
        sql: string,
        params?: unknown[],
      ) {
        if (signIn && !paused && !/FOR SHARE/.test(sql)) {
          paused = true;
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return query.call(this, sql, params);
      });
      await change(accountId, await sessionIdOf(token));
      const refused = (await signIn) as { getResponse(): { code: string } };
      expect(refused.getResponse().code).toBe('EmailLoginFailed');
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "wallet_session"`)).toEqual([{ n: 1 }]);
    });

    it('ends the session of a sign-in that committed first, when a concurrent password change follows', async () => {
      const { accountId, token } = await register();
      await seeds.create(accountId, seedBody(1));
      const sessionId = await sessionIdOf(token);
      let changed: Promise<unknown> | undefined;
      // The sign-in holds the row FOR SHARE when it opens its session: the change starts there and waits for it.
      const issue = sessions.issue.bind(sessions);
      jest.spyOn(sessions, 'issue').mockImplementationOnce(async (walletAccountId, manager) => {
        changed = change(accountId, sessionId);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return issue(walletAccountId, manager);
      });
      const signedIn = await loginWith('alice@example.com', proof(1));
      await changed;
      expect(await failure(accounts.requireAccountId(signedIn.token))).toBe('401 SessionInvalid');
      expect(await accounts.requireAccountId(token)).toBe(accountId);
    });

    it.each([
      ['an invalid address', 'alice', proof(1), '400 EmailInvalid'],
      ['an invalid proof', 'alice@example.com', 'x', '400 LoginProofInvalid'],
    ])('refuses %s without counting a failure', async (_case, email, loginProof, answer) => {
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT + 1; n++) {
        expect(await failure(loginWith(email, loginProof))).toBe(answer);
      }
      expect(limiter.accounts.size).toBe(0);
    });
  });

  describe('POST /v1/wallet/email/password', () => {
    /** An e-mail account with its stored wallet seed and two sessions; answers the account and both sessions. */
    async function account() {
      const first = await register();
      await seeds.create(first.accountId, seedBody(1));
      const second = await loginWith('alice@example.com', proof(1));
      return { accountId: first.accountId, current: first.token, other: second.token };
    }

    it('replaces the slots, the verifier and the parameters in one change, and ends the other sessions', async () => {
      const { accountId, current, other } = await account();
      const { slots } = await change(accountId, await sessionIdOf(current));
      expect(slots).toEqual([
        { secretId: uuid('d', 1), slot: expect.objectContaining({ id: uuid('f', 1), kind: 'passphrase', kdf: kdf() }) },
      ]);
      const seed = (await seeds.get(accountId)).walletSeed;
      expect(seed?.slots.map((slot) => slot.id)).toEqual([uuid('f', 1)]);
      expect(seed?.payload.ciphertext).toBe(b64(48, 1));
      expect(JSON.stringify((await logins.prelogin({ email: 'alice@example.com' }, null)).kdf)).toBe(
        JSON.stringify(newKdf),
      );
      expect(await failure(loginWith('alice@example.com', proof(1)))).toBe('401 EmailLoginFailed');
      expect((await loginWith('alice@example.com', proof(2))).accountId).toBe(accountId);
      expect(await accounts.requireAccountId(current)).toBe(accountId);
      expect(await failure(accounts.requireAccountId(other))).toBe('401 SessionInvalid');
      // The confirmation key of the new password replaces the old one in the same change.
      expect((await emailRows())[0].confirm_public_key).toEqual(Buffer.from(confirmPublicKey(2), 'base64url'));
    });

    it('answers 401 EmailLoginFailed for a wrong current proof, changes nothing, and counts it for the session', async () => {
      const { accountId, current, other } = await account();
      const before = await emailRows();
      const started = Date.now();
      for (let n = 0; n < EMAIL_SESSION_FAILURES_PER_SESSION; n++) {
        expect(await failure(change(accountId, await sessionIdOf(current), { loginProof: proof(7) }))).toBe(
          '401 EmailLoginFailed',
        );
      }
      expect(await emailRows()).toEqual(before);
      expect((await seeds.get(accountId)).walletSeed?.slots.map((slot) => slot.id)).toEqual([uuid('e', 1)]);
      expect(await accounts.requireAccountId(other)).toBe(accountId);
      // Held for this session, also the right proof; the sign-in of the address and another session are not held.
      expect(await failure(change(accountId, await sessionIdOf(current)))).toBe('429 EmailLoginRateLimited');
      expect(waits).toHaveLength(1);
      expectWait(waits[0], EMAIL_LOGIN_FAILURE_WINDOW_MS, started);
      expect(limiter.accounts.size).toBe(0);
      expect((await loginWith('alice@example.com', proof(1))).accountId).toBe(accountId);
      expect((await change(accountId, await sessionIdOf(other))).slots).toHaveLength(1);
    });

    it('counts parallel wrong current proofs exactly: 10 refused, every further one held', async () => {
      const { accountId, current } = await account();
      const sessionId = await sessionIdOf(current);
      const answers = await Promise.all(
        Array.from({ length: EMAIL_SESSION_FAILURES_PER_SESSION + 5 }, () =>
          failure(change(accountId, sessionId, { loginProof: proof(7) })),
        ),
      );
      expect(answers.filter((answer) => answer === '401 EmailLoginFailed')).toHaveLength(
        EMAIL_SESSION_FAILURES_PER_SESSION,
      );
      expect(answers.filter((answer) => answer === '429 EmailLoginRateLimited')).toHaveLength(5);
    });

    it('is not held by failed sign-ins of the address, which anyone who knows it can cause', async () => {
      const { accountId, current } = await account();
      for (let n = 0; n < EMAIL_LOGIN_FAILURES_PER_ACCOUNT; n++) {
        expect(await failure(loginWith('alice@example.com', proof(9), client(`guesser${n}`)))).toBe(
          '401 EmailLoginFailed',
        );
      }
      expect(await failure(loginWith('alice@example.com', proof(1)))).toBe('429 EmailLoginRateLimited');
      expect((await change(accountId, await sessionIdOf(current))).slots).toHaveLength(1);
    });

    it.each([
      [
        'a secret the account does not have',
        [{ secretId: uuid('d', 9), slot: passphraseSlot({ id: uuid('f', 2) }) }],
        '409 PassphraseSlotsMismatch',
      ],
      [
        'a slot id that exists',
        [{ secretId: uuid('d', 1), slot: passphraseSlot({ id: uuid('e', 1) }) }],
        '409 EncryptedSecretIdTaken',
      ],
    ])('refuses %s and keeps the old password', async (_case, slots, answer) => {
      const { accountId, current, other } = await account();
      const before = await emailRows();
      expect(await failure(change(accountId, await sessionIdOf(current), { slots }))).toBe(answer);
      expect(await emailRows()).toEqual(before);
      expect(await accounts.requireAccountId(other)).toBe(accountId);
      expect((await loginWith('alice@example.com', proof(1))).accountId).toBe(accountId);
    });

    it('lets one of two changes with the same current proof win', async () => {
      const { accountId, current } = await account();
      const sessionId = await sessionIdOf(current);
      const results = await Promise.allSettled([
        change(accountId, sessionId),
        change(accountId, sessionId, {
          newLoginProof: proof(3),
          slots: [{ secretId: uuid('d', 1), slot: passphraseSlot({ id: uuid('f', 3) }) }],
        }),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason.getResponse().code).toBe('EmailLoginFailed');
    });

    it.each([
      ['no slots', { slots: [] }, '400 EncryptedSecretInvalid'],
      ['weak parameters', { kdf: kdf({ iterations: 2 }) }, '400 KdfParametersTooWeak'],
      ['no current proof', { loginProof: undefined }, '400 LoginProofInvalid'],
      ['no new confirmation public key', { newConfirmPublicKey: undefined }, '400 ConfirmPublicKeyInvalid'],
      ['an invalid new proof', { newLoginProof: 'x' }, '400 LoginProofInvalid'],
    ])('refuses %s before the proof is checked', async (_case, overrides, answer) => {
      const { accountId, current } = await account();
      expect(await failure(change(accountId, await sessionIdOf(current), overrides))).toBe(answer);
      expect(limiter.accounts.size).toBe(0);
    });

    it('answers 409 EmailAccountRequired for an account without e-mail login', async () => {
      expect(await failure(change(PASSKEY_ACCOUNT, uuid('a', 1)))).toBe('409 EmailAccountRequired');
    });

    it('answers a deleted account like a wrong proof', async () => {
      const { accountId, current } = await account();
      const sessionId = await sessionIdOf(current);
      // The row is gone between the read of the address key and the change.
      const read = api.query.bind(api);
      jest.spyOn(api, 'query').mockImplementationOnce(async (sql: string, params?: unknown[]) => {
        const rows = await read(sql, params);
        await owner.query(`DELETE FROM "email_login" WHERE "wallet_account_id" = $1`, [accountId]);
        return rows;
      });
      expect(await failure(change(accountId, sessionId))).toBe('401 EmailLoginFailed');
    });
  });

  describe('an e-mail account on the existing routes', () => {
    it('has no passkey, and the passkey routes say so', async () => {
      const { accountId, token } = await register();
      const sessionKey = 'session-key';
      expect(await passkeys.listCredentials(accountId)).toEqual([]);
      expect(await failure(passkeys.beginRevocation(accountId, sessionKey, client('a')))).toBe(
        '404 PasskeyCredentialNotFound',
      );
      expect(await failure(passkeys.beginStepUp(accountId, sessionKey, client('a')))).toBe(
        '404 PasskeyCredentialNotFound',
      );
      expect(await failure(seeds.beginPasswordChange(accountId, sessionKey, null))).toBe(
        '404 PasskeyCredentialNotFound',
      );
      expect(await accounts.requireAccountId(token)).toBe(accountId);
    });

    it('stores and reads its wallet seed, keeps a reload secret, and signs out like any account', async () => {
      const { accountId, token } = await register();
      expect(await seeds.get(accountId)).toEqual({ seedProtection: 'password', walletSeed: null });
      const stored = await seeds.create(accountId, seedBody(1));
      expect((await seeds.get(accountId)).walletSeed).toEqual(stored);
      const reload = new SessionReloadService(sessions, api);
      const secret = await reload.secret(token);
      expect(await reload.secret(token)).toEqual(secret);
      await accounts.endSession(token);
      expect(await failure(accounts.requireAccountId(token))).toBe('401 SessionInvalid');
    });
  });

  describe('without the two secrets', () => {
    it('answers 503 EmailLoginNotConfigured on every route', async () => {
      const off = new EmailLoginService(api, emailLoginKeys(false), sessions, passkeys, store, limiter);
      expect(() => off.assertConfigured()).toThrow();
      expect(await failure(off.prelogin({ email: 'alice@example.com' }, client('a')))).toBe(
        '503 EmailLoginNotConfigured',
      );
      expect(await failure(off.register(registration()))).toBe('503 EmailLoginNotConfigured');
      expect(await failure(off.login({ email: 'alice@example.com', loginProof: proof(1) }, null))).toBe(
        '503 EmailLoginNotConfigured',
      );
      expect(await failure(off.changePassword(PASSKEY_ACCOUNT, { id: uuid('a', 1), key: 'key' }, {}))).toBe(
        '503 EmailLoginNotConfigured',
      );
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin"`)).toEqual([{ n: 0 }]);
    });
  });

  describe('the sign-in begin of prelogin', () => {
    it('answers the wait of a network at its limit, and 1 second when no key holds its limit any more', async () => {
      // 500 begins of other clients of one network, the oldest expiring in 101 seconds by the clock of the service.
      const started = Date.now();
      await owner.query(
        `INSERT INTO "passkey_ceremony_begin" ("client_key", "client_network_key", "expires_at")
         SELECT 'other-' || n, 'shared-network', $1::timestamptz + make_interval(secs => 100 + n)
         FROM generate_series(1, 500) n`,
        [new Date(started)],
      );
      const refusal = await passkeys
        .takeSignInBegin({ key: 'newcomer', networkKey: 'shared-network' })
        .catch((error) => error);
      expect(refusal.getResponse()).toMatchObject({ code: 'ChallengeRateLimited' });
      const { retryAfter } = refusal.getResponse() as { retryAfter: number };
      expectWait(retryAfter, 101_000, started);
      expect(await (passkeys as any).signInRetryAfter({ key: 'nobody', networkKey: 'no-network' })).toBe(1);
    });

    it('refuses an empty client key as a programming error', async () => {
      await expect(passkeys.takeSignInBegin({ key: '', networkKey: null })).rejects.toThrow('non-empty client key');
    });

    it('answers 503 ChallengeLockBusy while the challenge lock is held, and records nothing', async () => {
      const holder = new Client({ connectionString: testDatabaseUrl() });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(481201001::bigint)');
        const refusal = await passkeys.takeSignInBegin(client('a')).catch((error) => error);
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
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "passkey_ceremony_begin"`)).toEqual([{ n: 0 }]);
    });

    it('passes any other database error on', async () => {
      const broken = new PasskeyService(
        {} as any,
        api.getRepository(PasskeyChallenge),
        {} as any,
        sessions,
        { transaction: async () => Promise.reject(new Error('connection lost')) } as unknown as DataSource,
        {} as any,
        featuresWith({}),
      );
      await expect(broken.takeSignInBegin(client('a'))).rejects.toThrow('connection lost');
    });
  });
});
