import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { END_ACCOUNT_SESSIONS_SQL, SessionService } from '../../src/auth/session.service';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { SessionReloadSecret1799140000000 } from '../../src/migrations/1799140000000-SessionReloadSecret';
import { RELOAD_SECRET_BYTES, SessionReloadService } from '../../src/session-reload/session-reload.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000007b1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000007b2';
const SECRET = 'session-reload-db-spec-secret-with-32-chars';

/**
 * The reload secret of a wallet session on Postgres (feature `sessionReloadSecret`): one secret per live session, the
 * same on every call, refused once the session is ended or expired, and erased by sign-out, a passkey revocation, and
 * the account's next call after an expiry. Needs SYNC_TEST_DATABASE_URL (`npm run test:sync`), a database the test
 * wipes.
 */
describe('reload secrets on Postgres', () => {
  let source: DataSource;
  let sessions: SessionService;
  let accounts: SessionAccountService;
  let reload: SessionReloadService;

  beforeAll(async () => {
    await (await freshSchema()).destroy();
    source = new DataSource({
      type: 'postgres',
      url: testDatabaseUrl(),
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
    sessions = new SessionService(new JwtService(), new ConfigService({ WALLET_SESSION_SECRET: SECRET }));
    accounts = new SessionAccountService(sessions, source.getRepository(WalletAccount), source);
    reload = new SessionReloadService(sessions, source);
  }, 60_000);

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query('DELETE FROM "wallet_account"');
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)', [ACCOUNT, OTHER_ACCOUNT]);
  });

  const open = (account = ACCOUNT) => sessions.issue(account, source.manager);
  const status = (promise: Promise<unknown>) =>
    promise.then(
      () => 'ok',
      (error: { getStatus?: () => number; getResponse?: () => { code?: string } }) =>
        `${error.getStatus?.()} ${error.getResponse?.().code}`,
    );
  const stored = async (token: string) => {
    const { jti } = await sessions.verify(token);
    const [row] = (await source.query('SELECT "reload_secret" FROM "wallet_session" WHERE "id" = $1', [jti])) as {
      reload_secret: Buffer | null;
    }[];
    return row.reload_secret;
  };

  it('has no secret before the first call, then one of 32 bytes that stays the same', async () => {
    const token = await open();
    expect(await stored(token)).toBeNull();
    const first = await reload.secret(token);
    expect(Buffer.from(first.secret, 'base64url')).toHaveLength(RELOAD_SECRET_BYTES);
    expect(await reload.secret(token)).toEqual(first);
    expect((await stored(token))?.toString('base64url')).toBe(first.secret);
  });

  it('gives every session its own secret', async () => {
    const first = await reload.secret(await open());
    const second = await reload.secret(await open());
    const other = await reload.secret(await open(OTHER_ACCOUNT));
    expect(new Set([first.secret, second.secret, other.secret]).size).toBe(3);
  });

  it('refuses after sign-out and erases the secret; another session keeps its own', async () => {
    const signedOut = await open();
    const other = await open();
    await reload.secret(signedOut);
    const kept = await reload.secret(other);
    await accounts.endSession(signedOut);
    expect(await stored(signedOut)).toBeNull();
    expect(await status(reload.secret(signedOut))).toBe('401 SessionInvalid');
    expect(await stored(signedOut)).toBeNull();
    expect(await reload.secret(other)).toEqual(kept);
  });

  it('refuses after a passkey revocation and erases the secrets of every session of the account', async () => {
    const first = await open();
    const second = await open();
    const other = await open(OTHER_ACCOUNT);
    await reload.secret(first);
    await reload.secret(second);
    const kept = await reload.secret(other);
    await source.transaction((manager) => manager.query(END_ACCOUNT_SESSIONS_SQL, [ACCOUNT]));
    expect(await stored(first)).toBeNull();
    expect(await stored(second)).toBeNull();
    expect(await status(reload.secret(first))).toBe('401 SessionInvalid');
    expect(await reload.secret(other)).toEqual(kept);
  });

  it('refuses an expired session, and the account next call erases its secret', async () => {
    const expired = await open();
    await reload.secret(expired);
    const { jti } = await sessions.verify(expired);
    await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [jti]);
    expect(await status(reload.secret(expired))).toBe('401 SessionInvalid');
    // The refused call already erased it: the account's own call runs the erasure in the same statement.
    expect(await stored(expired)).toBeNull();

    // A live session's call erases them too. The live session is opened first: a sign-in deletes expired rows.
    const otherExpired = await open();
    const live = await open();
    await reload.secret(otherExpired);
    const { jti: otherJti } = await sessions.verify(otherExpired);
    await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
      otherJti,
    ]);
    expect(await stored(otherExpired)).not.toBeNull();
    await reload.secret(live);
    expect(await stored(otherExpired)).toBeNull();
    expect(await stored(live)).not.toBeNull();
  });

  it('does not erase the expired secrets of another account', async () => {
    const foreign = await open(OTHER_ACCOUNT);
    await reload.secret(foreign);
    const { jti } = await sessions.verify(foreign);
    await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [jti]);
    await reload.secret(await open());
    expect(await stored(foreign)).not.toBeNull();
  });

  it('cannot read the secret of another account, even with its session id', async () => {
    const victim = await open(OTHER_ACCOUNT);
    await reload.secret(victim);
    const { jti } = await sessions.verify(victim);
    const forged = sessions.sign(ACCOUNT, jti);
    expect(await status(reload.secret(forged))).toBe('401 SessionInvalid');
  });

  it('refuses a token without a stored session', async () => {
    const token = sessions.sign(ACCOUNT, '00000000-0000-4000-8000-0000000007ff');
    expect(await status(reload.secret(token))).toBe('401 SessionInvalid');
  });

  it('keeps only 32-byte secrets in the column', async () => {
    const token = await open();
    const { jti } = await sessions.verify(token);
    await expect(
      source.query('UPDATE "wallet_session" SET "reload_secret" = $2 WHERE "id" = $1', [jti, Buffer.alloc(31)]),
    ).rejects.toThrow(/CHK_wallet_session_reload_secret/);
  });

  it('migrates down and up again', async () => {
    const runner = source.createQueryRunner();
    try {
      const migration = new SessionReloadSecret1799140000000();
      await migration.down(runner);
      expect(await runner.hasColumn('wallet_session', 'reload_secret')).toBe(false);
      await migration.up(runner);
      expect(await runner.hasColumn('wallet_session', 'reload_secret')).toBe(true);
    } finally {
      await runner.release();
    }
  });
});
