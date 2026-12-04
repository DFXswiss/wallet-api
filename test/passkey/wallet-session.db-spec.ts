import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import {
  END_ACCOUNT_SESSIONS_SQL,
  SessionService,
  WALLET_SESSION_TTL_SECONDS,
} from '../../src/auth/session.service';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000007a1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000007a2';
const SECRET = 'wallet-session-db-spec-secret-with-32-chars';

/**
 * Wallet sessions on Postgres (M-07): every token has a `wallet_session` row, `POST /v1/wallet/logout` ends exactly the
 * session of its token in database time, and the guard refuses a token whose row is ended, expired, missing or of
 * another account. Needs SYNC_TEST_DATABASE_URL (`npm run test:sync`), a database the test wipes.
 */
describe('wallet sessions on Postgres', () => {
  let source: DataSource;
  let sessions: SessionService;
  let accounts: SessionAccountService;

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
  const rows = async () =>
    (await source.query(
      `SELECT "wallet_account_id" AS "account", "revoked_at" IS NOT NULL AS "ended",
              round(extract(epoch FROM "expires_at" - "issued_at")) AS "ttl"
       FROM "wallet_session" ORDER BY "issued_at", "id"`,
    )) as { account: string; ended: boolean; ttl: string }[];

  it('stores a session row per token, named by its jti, expiring after the token lifetime', async () => {
    const token = await open();
    const claims = await sessions.verify(token);
    const [row] = await source.query('SELECT "id", "wallet_account_id" FROM "wallet_session"');
    expect(row).toEqual({ id: claims.jti, wallet_account_id: ACCOUNT });
    expect(await rows()).toEqual([{ account: ACCOUNT, ended: false, ttl: String(WALLET_SESSION_TTL_SECONDS) }]);
    await expect(accounts.requireAccountId(token)).resolves.toBe(ACCOUNT);
  });

  it('signs out: the token is refused afterwards, another session of the account stays open', async () => {
    const signedOut = await open();
    const other = await open();
    await accounts.endSession(signedOut);
    expect(await status(accounts.requireAccountId(signedOut))).toBe('401 SessionInvalid');
    await expect(accounts.requireAccountId(other)).resolves.toBe(ACCOUNT);
    expect((await rows()).map((row) => row.ended)).toEqual([true, false]);
  });

  it('refuses a second sign-out of the same token', async () => {
    const token = await open();
    await accounts.endSession(token);
    expect(await status(accounts.endSession(token))).toBe('401 SessionInvalid');
  });

  it('cannot end the session of another account, even with its session id', async () => {
    const victim = await open(OTHER_ACCOUNT);
    const { jti } = await sessions.verify(victim);
    // A validly signed token of ACCOUNT that names the other account's session row.
    const forged = sessions.sign(ACCOUNT, jti);
    expect(await status(accounts.requireAccountId(forged))).toBe('401 SessionInvalid');
    expect(await status(accounts.endSession(forged))).toBe('401 SessionInvalid');
    await expect(accounts.requireAccountId(victim)).resolves.toBe(OTHER_ACCOUNT);
  });

  it('refuses a token whose row expired by the database clock, and sweeps it at the next sign-in', async () => {
    const token = await open();
    await source.query(`UPDATE "wallet_session" SET "expires_at" = now() - interval '1 second'`);
    expect(await status(accounts.requireAccountId(token))).toBe('401 SessionInvalid');
    expect(await status(accounts.endSession(token))).toBe('401 SessionInvalid');
    await open(OTHER_ACCOUNT);
    await open();
    expect((await rows()).map((row) => row.account)).toEqual([OTHER_ACCOUNT, ACCOUNT]);
  });

  it('refuses a token without a stored session', async () => {
    const token = sessions.sign(ACCOUNT, '00000000-0000-4000-8000-0000000007ff');
    expect(await status(accounts.requireAccountId(token))).toBe('401 SessionInvalid');
  });

  it('ends every session of the account on a passkey revocation, and only those, by the database clock', async () => {
    const first = await open();
    const second = await open();
    const other = await open(OTHER_ACCOUNT);
    // The statement finishRevocation runs in its transaction.
    await source.transaction((manager) => manager.query(END_ACCOUNT_SESSIONS_SQL, [ACCOUNT]));
    expect(await status(accounts.requireAccountId(first))).toBe('401 SessionInvalid');
    expect(await status(accounts.requireAccountId(second))).toBe('401 SessionInvalid');
    await expect(accounts.requireAccountId(other)).resolves.toBe(OTHER_ACCOUNT);
    // A sign-in after the revocation opens a new, live session.
    await expect(accounts.requireAccountId(await open())).resolves.toBe(ACCOUNT);
  });

  it('drops the sessions of a deleted account', async () => {
    await open();
    await source.query('DELETE FROM "wallet_account" WHERE "id" = $1', [ACCOUNT]);
    expect(await rows()).toEqual([]);
  });

  it('grants the table to the endpoints only', async () => {
    const [rights] = await source.query(`SELECT
      has_table_privilege('wallet_api', 'wallet_session', 'UPDATE') AS "api",
      has_table_privilege('wallet_sync', 'wallet_session', 'SELECT') AS "sync"`);
    expect(rights).toEqual({ api: true, sync: false });
  });
});
