import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { emailConfirmationMessage } from '../../src/email-login/email-confirmation';
import { TestAuthenticator } from '../architecture/test-authenticator';
import { confirmPublicKey, confirmSignature, emailLoginConfig, proof } from '../email-login/fixtures';
import { b64, kdf } from '../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

/**
 * Feature transactionPasskeyConfirmation for a Spark send over HTTP on Postgres, with real challenges and nothing of
 * the check replaced (README.md, "Transaction confirmation", "Spark sends"): AppModule with the switches of the test,
 * all wallet families on, the module's own TransactionConfirmations, PasskeyService and EmailConfirmations. A prf
 * account and a password account (a passkey without PRF) answer the challenge of `POST send/:id/confirm/begin` with a
 * passkey assertion, an e-mail account with the signature of its confirmation key; `POST send/:id/confirm` checks it,
 * uses it up and marks the send confirmed in one transaction, and a failed update of the send rolls the use back.
 * Needs SYNC_TEST_DATABASE_URL.
 */

const ORIGIN = 'http://localhost:3000';
const SPARK = '/v1/wallet/spark';

type Answer = { status: number; body: any };
type Kind = 'prf' | 'password' | 'email';
type Account = { token: string; accountId: string; answer: (challenge: string) => Record<string, unknown> };

describe('the confirmation of a Spark send with a real challenge (Postgres)', () => {
  let owner: DataSource;
  let app: INestApplication;
  let baseUrl: string;
  let confirmations: TransactionConfirmations;

  beforeAll(async () => {
    owner = await freshSchema();
    Object.assign(process.env, {
      ...emailLoginConfig(),
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
    });
    const { AppModule } = await import('../../src/app.module');
    const { configureWalletApp } = await import('../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      // The test sets the switches itself (CONTRIBUTING.md, "Switch changes"): every feature on, among them
      // transactionPasskeyConfirmation and emailPasswordLogin.
      .overrideProvider(WalletFeatures)
      .useValue(featuresWith({ transactionPasskeyConfirmation: true }))
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    confirmations = app.get(TransactionConfirmations);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  async function call(method: string, path: string, json?: unknown, session?: string): Promise<Answer> {
    const headers: Record<string, string> = {};
    if (session) headers.authorization = `Bearer ${session}`;
    if (json !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }

  async function reset(): Promise<void> {
    for (const table of [
      'spark_send_request',
      'passkey_challenge',
      'passkey_credential',
      'email_login',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
  }

  /** A fresh account of `kind` with its session and the answer of its device to a challenge. */
  async function account(kind: Kind): Promise<Account> {
    await reset();
    if (kind === 'email') {
      const registered = await call('POST', '/v1/wallet/email/register', {
        email: 'alice@example.com',
        kdf: kdf({ salt: b64(16, 21) }),
        loginProof: proof(1),
        confirmPublicKey: confirmPublicKey(1),
      });
      expect(registered.status).toBe(200);
      return {
        ...(registered.body as { token: string; accountId: string }),
        answer: (challenge) => ({
          signature: confirmSignature(emailConfirmationMessage(Buffer.from(challenge, 'base64url')), 1),
        }),
      };
    }
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const begin = await call('POST', '/v1/wallet/register/begin', {});
    const finish = await call('POST', '/v1/wallet/register/finish', {
      challengeId: begin.body.challengeId,
      response: passkey.register(begin.body.challenge),
      ...(kind === 'password' ? { seedProtection: 'password' } : {}),
    });
    expect(finish.status).toBe(200);
    const [{ protection }] = await owner.query(
      `SELECT "seed_protection" AS "protection" FROM "wallet_account" WHERE "id" = $1`,
      [finish.body.accountId],
    );
    expect(protection).toBe(kind);
    return {
      token: finish.body.token,
      accountId: finish.body.accountId,
      answer: (challenge) => ({ response: passkey.authenticate(challenge) }),
    };
  }

  /** A send of the account prepared by the sync service: 1,000 sat, fee 3 sat, its package, unexpired. */
  async function preparedSend(accountId: string): Promise<string> {
    const [{ id }] = await owner.query(
      `INSERT INTO spark_send_request
         (wallet_account_id, destination, status, package, amount_sat, fee_sat, prepared_at, expires_at)
       VALUES ($1, 'lnbcrt10u1confirmation', 'prepared', '{}', 1000, 3, now(), now() + interval '10 minutes')
       RETURNING id`,
      [accountId],
    );
    return id as string;
  }

  const begin = (token: string, id: string) => call('POST', `${SPARK}/send/${id}/confirm/begin`, undefined, token);
  const confirm = (token: string, id: string, confirmation: unknown) =>
    call('POST', `${SPARK}/send/${id}/confirm`, { confirmation }, token);
  const confirmedAt = async (id: string) =>
    (await owner.query(`SELECT "passkey_confirmed_at" AS "at" FROM spark_send_request WHERE id = $1`, [id]))[0].at;
  const challenges = async () =>
    (
      await owner.query(
        `SELECT count(*)::int AS "n" FROM passkey_challenge WHERE purpose IN ('confirm', 'password-confirm')`,
      )
    )[0].n as number;

  /** The begin of a confirmation of the send `id` and the device's answer to its challenge. */
  async function answered(kind: Kind, wallet: Account, id: string): Promise<Record<string, unknown>> {
    const begun = await begin(wallet.token, id);
    expect(begun).toMatchObject({
      status: 200,
      body: { kind: kind === 'email' ? 'password' : 'passkey', sendId: id },
    });
    expect(typeof begun.body.challengeId).toBe('string');
    expect(typeof begun.body.challenge).toBe('string');
    return { challengeId: begun.body.challengeId, ...wallet.answer(begun.body.challenge) };
  }

  it.each(['prf', 'password', 'email'] as const)(
    'confirms a Spark send of a %s account with the answer to a real challenge, once',
    async (kind) => {
      const wallet = await account(kind);
      const id = await preparedSend(wallet.accountId);
      const confirmation = await answered(kind, wallet, id);
      expect(await challenges()).toBe(1);

      const confirmed = await confirm(wallet.token, id, confirmation);
      expect(confirmed).toMatchObject({ status: 201, body: { id, status: 'prepared' } });
      expect(await confirmedAt(id)).toBeInstanceOf(Date);
      // Used up in the same transaction: the challenge is gone.
      expect(await challenges()).toBe(0);
      const [row] = await owner.query(
        `SELECT "confirmed_amount_sat"::int AS "amount", "confirmed_fee_sat"::int AS "fee" FROM spark_send_request WHERE id = $1`,
        [id],
      );
      expect(row).toEqual({ amount: 1000, fee: 3 });
      // A repeat answers the send as it is and checks nothing again.
      expect(await confirm(wallet.token, id, confirmation)).toMatchObject({ status: 201, body: { id } });
    },
  );

  it.each(['prf', 'password', 'email'] as const)(
    'refuses a %s account without its confirmation, or with an answer to another challenge',
    async (kind) => {
      const wallet = await account(kind);
      const id = await preparedSend(wallet.accountId);
      expect(await confirm(wallet.token, id, undefined)).toMatchObject({
        status: 403,
        body: { code: 'TransactionConfirmationRequired' },
      });
      const confirmation = await answered(kind, wallet, id);
      const other = await answered(kind, wallet, id);
      expect(await confirm(wallet.token, id, { ...confirmation, challengeId: other.challengeId })).toMatchObject({
        status: 400,
        body: { code: 'TransactionConfirmationInvalid' },
      });
      expect(await confirmedAt(id)).toBeNull();
    },
  );

  it.each(['prf', 'password', 'email'] as const)(
    'rolls the use of the confirmation of a %s account back when the update of the send fails',
    async (kind) => {
      const wallet = await account(kind);
      const id = await preparedSend(wallet.accountId);
      const confirmation = await answered(kind, wallet, id);

      // The sync service prepares the send again with another fee after the check and before the update: the update
      // finds no send with the confirmed amount and fee, and its transaction rolls the use of the challenge back.
      const check = confirmations.check.bind(confirmations);
      const spy = jest.spyOn(confirmations, 'check').mockImplementationOnce(async (...args) => {
        const checked = await check(...args);
        await owner.query(`UPDATE spark_send_request SET fee_sat = 4 WHERE id = $1`, [id]);
        return checked;
      });
      try {
        expect(await confirm(wallet.token, id, confirmation)).toMatchObject({
          status: 400,
          body: { code: 'TransactionConfirmationInvalid' },
        });
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
      expect(await confirmedAt(id)).toBeNull();
      // The challenge was not used up: with the send back as confirmed, the same answer confirms it.
      expect(await challenges()).toBe(1);
      await owner.query(`UPDATE spark_send_request SET fee_sat = 3 WHERE id = $1`, [id]);
      expect(await confirm(wallet.token, id, confirmation)).toMatchObject({ status: 201, body: { id } });
      expect(await confirmedAt(id)).toBeInstanceOf(Date);
      expect(await challenges()).toBe(0);
    },
  );
});
