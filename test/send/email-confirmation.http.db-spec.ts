import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SessionService } from '../../src/auth/session.service';
import { bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { walletError } from '../../src/common/wallet-error';
import { EMAIL_SESSION_FAILURES_PER_SESSION } from '../../src/email-login/email-login-limiter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { emailConfirmationMessage } from '../../src/email-login/email-confirmation';
import { confirmationDigest } from '../../src/passkey/transaction-confirmation';
import { TestAuthenticator } from '../architecture/test-authenticator';
import {
  CHANGE,
  DESTINATION,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  signedHex,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { emailLoginConfig, confirmPublicKey, confirmSignature, proof } from '../email-login/fixtures';
import { b64, kdf } from '../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

/**
 * Feature transactionPasskeyConfirmation for an e-mail account (feature emailPasswordLogin) over HTTP on Postgres:
 * AppModule with the e-mail login's EmailConfirmations as the PASSWORD_CONFIRMATIONS provider (README.md, "Transaction
 * confirmation", "E-mail accounts"), the switches of the test, and all wallet families on. No broadcaster runs, so a
 * submitted payment stays queued. An e-mail account begins with `kind: 'password'` and answers with the Ed25519
 * signature of its confirmation key over its challenge (`{ challengeId, signature }`); a passkey account cannot use that
 * form.
 */

const REGTEST = 'BitcoinRegtest';
const BITCOIN = `/v1/wallet/bitcoin/${REGTEST}`;
const ORIGIN = 'http://localhost:3000';

type Answer = { status: number; body: any };

/** What the device of an e-mail account signs for a challenge (base64url), with the confirmation key of `fill`. */
const signChallenge = (challenge: string, fill = 1) =>
  confirmSignature(emailConfirmationMessage(Buffer.from(challenge, 'base64url')), fill);

describe('the payment confirmation of an e-mail account (Postgres)', () => {
  let owner: DataSource;
  let app: INestApplication;
  let baseUrl: string;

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
      // The test sets the switches itself (CONTRIBUTING.md, "Switch changes"); every feature on, among them
      // emailPasswordLogin and passwordWallet. `customFeeRate` off: the test seeds no fee estimate.
      .overrideProvider(WalletFeatures)
      .useValue(featuresWith({ transactionPasskeyConfirmation: true, customFeeRate: false }))
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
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

  /** Empties the tables of the test, then funds `account` with one synced 100,000-sat output. */
  async function fund(account: string): Promise<void> {
    const network = bitcoinNetwork(REGTEST) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
    await owner.query(
      `INSERT INTO btc_chain_tip (blockchain, height, hash, node_height, synced_at) VALUES ($1, 200, $2, 200, now())`,
      [REGTEST, '00'.repeat(32)],
    );
    for (const sql of [
      `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
       SELECT $1, address, $2, 'synced', now(), 200 FROM unnest($3::text[]) AS address`,
      `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
       SELECT $1, $2, address, now() - interval '1 hour' FROM unnest($3::text[]) AS address`,
      `INSERT INTO btc_address_owner (blockchain, address, wallet_account_id)
       SELECT $1, address, $2 FROM unnest($3::text[]) AS address`,
    ]) {
      await owner.query(sql, [REGTEST, account, [RECEIVE, CHANGE]]);
    }
    const utxo = spendableUtxo(100_000, '1');
    const raw = PREVIOUS_TRANSACTIONS.get(utxo.txid) as string;
    await owner.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, status, synced_at)
       VALUES ($1, $2, $3, 100, $4, 'confirmed', now())`,
      [REGTEST, utxo.txid, raw, raw.length / 2],
    );
    await owner.query(
      `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, block_height, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, 100, now())`,
      [
        REGTEST,
        utxo.txid,
        utxo.vout,
        RECEIVE,
        utxo.value,
        Buffer.from(decodeWalletAddress(network, RECEIVE).script).toString('hex'),
      ],
    );
  }

  async function reset(): Promise<void> {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_transaction',
      'btc_address_request',
      'btc_address_owner',
      'btc_watched_address',
      'btc_chain_tip',
      'passkey_challenge',
      'passkey_credential',
      'email_login',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
  }

  /** A payment of 40,000 sat prepared by the session `token`. */
  async function prepare(token: string): Promise<Answer> {
    const prepared = await call(
      'POST',
      `${BITCOIN}/prepare`,
      {
        addresses: [RECEIVE, CHANGE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: 2,
      },
      token,
    );
    expect(prepared.status).toBe(201);
    return prepared;
  }

  const begin = (token: string, prepareId: string) =>
    call('POST', `${BITCOIN}/prepare/${prepareId}/confirm/begin`, undefined, token);
  const submit = (token: string, prepared: Answer, confirmation: unknown) =>
    call(
      'POST',
      `${BITCOIN}/submit`,
      { prepareId: prepared.body.prepareId, transactionHex: signedHex(prepared.body), confirmation },
      token,
    );
  const queued = async () =>
    (await owner.query(`SELECT count(*)::int AS "n" FROM btc_outgoing_transaction`))[0].n as number;
  const invalid = { status: 400, body: { code: 'TransactionConfirmationInvalid' } };

  /** A fresh e-mail account with one synced output and its session. */
  async function emailAccount(): Promise<{ token: string; accountId: string }> {
    await reset();
    const registered = await call('POST', '/v1/wallet/email/register', {
      email: 'alice@example.com',
      kdf: kdf({ salt: b64(16, 21) }),
      loginProof: proof(1),
      confirmPublicKey: confirmPublicKey(1),
    });
    expect(registered.status).toBe(200);
    await fund(registered.body.accountId);
    return registered.body as { token: string; accountId: string };
  }

  /** The begin of a confirmation of `prepared`: its challenge id and challenge. */
  async function begun(token: string, prepared: Answer): Promise<{ challengeId: string; challenge: string }> {
    const answer = await begin(token, prepared.body.prepareId);
    expect(answer).toMatchObject({ status: 200, body: { kind: 'password' } });
    return answer.body as { challengeId: string; challenge: string };
  }

  it(`holds the session after ${EMAIL_SESSION_FAILURES_PER_SESSION} wrong signatures with 429 EmailLoginRateLimited`, async () => {
    const { token } = await emailAccount();
    const first = await prepare(token);
    const own = await begun(token, first);
    // One wrong signature fewer than the limit: each refused, and a right one still queues the payment.
    for (let n = 1; n < EMAIL_SESSION_FAILURES_PER_SESSION; n++) {
      expect(
        await submit(token, first, { challengeId: own.challengeId, signature: signChallenge(own.challenge, 2) }),
      ).toMatchObject(invalid);
    }
    expect(
      await submit(token, first, { challengeId: own.challengeId, signature: signChallenge(own.challenge) }),
    ).toMatchObject({ status: 202, body: { alreadySubmitted: false } });
    // The payment is out of the way (refused by the node), so the account prepares the next one.
    await owner.query(`UPDATE btc_outgoing_transaction SET status = 'rejected'`);
    const second = await prepare(token);
    const next = await begun(token, second);
    // The last allowed failure, then the session is held: also the right signature answers 429, through the catalog
    // mapping of the route unchanged, and nothing is queued.
    expect(
      await submit(token, second, { challengeId: next.challengeId, signature: signChallenge(next.challenge, 2) }),
    ).toMatchObject(invalid);
    const held = await submit(token, second, {
      challengeId: next.challengeId,
      signature: signChallenge(next.challenge),
    });
    expect(held).toMatchObject({
      status: 429,
      body: {
        code: 'EmailLoginRateLimited',
        userMessage: 'Too many attempts. Please try again in a few minutes.',
        retryable: true,
      },
    });
    expect(held.body.retryAfter).toBeGreaterThan(0);
    expect(await queued()).toBe(1);
  });

  it('refuses a confirm or step-up challenge of the account and session with the payment digest, signed right', async () => {
    const { token, accountId } = await emailAccount();
    const prepared = await prepare(token);
    const own = await begun(token, prepared);
    const [{ sessionKey }] = await owner.query(
      `SELECT "session_key" AS "sessionKey" FROM passkey_challenge WHERE id = $1`,
      [own.challengeId],
    );
    const digest = confirmationDigest({
      blockchain: REGTEST,
      prepareId: prepared.body.prepareId,
      txid: prepared.body.txid,
    });
    for (const purpose of ['confirm', 'step-up']) {
      const id = randomUUID();
      const challenge = Buffer.concat([randomBytes(32), digest]).toString('base64url');
      await owner.query(
        `INSERT INTO passkey_challenge (id, wallet_account_id, challenge, purpose, session_key, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '5 minutes')`,
        [id, accountId, challenge, purpose, sessionKey],
      );
      expect(await submit(token, prepared, { challengeId: id, signature: signChallenge(challenge) })).toMatchObject(
        invalid,
      );
    }
    expect(await queued()).toBe(0);
    await expect(
      owner.query(`SELECT purpose FROM passkey_challenge WHERE purpose IN ('confirm', 'step-up') ORDER BY purpose`),
    ).resolves.toEqual([{ purpose: 'confirm' }, { purpose: 'step-up' }]);
  });

  it('checks at the begin of the confirmation, and on its own route, whether the payment can still be sent', async () => {
    const { token } = await emailAccount();
    const prepared = await prepare(token);
    const check = () => call('POST', `${BITCOIN}/prepare/${prepared.body.prepareId}/check`, undefined, token);
    // The review was open for three months: that is no reason.
    await owner.query(`UPDATE bitcoin_prepared_payment SET created_at = now() - interval '90 days'`);
    expect(await check()).toEqual({ status: 204, body: undefined });
    // The coin was spent by another wallet meanwhile: no confirmation begins, and that answer ends the payment.
    await owner.query(`UPDATE btc_utxo SET spent_by_txid = $1`, ['ee'.repeat(32)]);
    const spent = { status: 410, body: { code: 'PrepareExpired', reason: 'inputsSpent', retryable: false } };
    expect(await begin(token, prepared.body.prepareId)).toMatchObject(spent);
    await owner.query(`UPDATE btc_utxo SET spent_by_txid = NULL`);
    expect(await check()).toMatchObject(spent);
    expect(await begin(token, prepared.body.prepareId)).toMatchObject(spent);
    const next = await prepare(token);
    const own = await begun(token, next);
    expect(
      await submit(token, next, { challengeId: own.challengeId, signature: signChallenge(own.challenge) }),
    ).toMatchObject({ status: 202, body: { alreadySubmitted: false } });
    expect(await queued()).toBe(1);
  });

  it('answers 409 ConfirmationKeyMissing at begin for an e-mail account without a stored key', async () => {
    const { token } = await emailAccount();
    await owner.query(`UPDATE email_login SET confirm_public_key = NULL, confirm_key_version = NULL`);
    const prepared = await prepare(token);
    expect(await begin(token, prepared.body.prepareId)).toMatchObject({
      status: 409,
      body: {
        code: 'ConfirmationKeyMissing',
        userMessage: 'Please sign in again to confirm payments.',
        retryable: false,
      },
    });
  });

  it('keeps the challenge when the payment is refused in the queue transaction after the challenge was used there', async () => {
    const { token } = await emailAccount();
    const prepared = await prepare(token);
    const own = await begun(token, prepared);
    const confirmation = { challengeId: own.challengeId, signature: signChallenge(own.challenge) };
    // The queue fails right after the provider used the challenge up on the runner of the same transaction.
    const queue = jest
      .spyOn(SpendTransaction.prototype, 'queue')
      .mockRejectedValueOnce(walletError(409, 'PaymentUnresolved'));
    try {
      expect(await submit(token, prepared, confirmation)).toMatchObject({
        status: 409,
        body: { code: 'PaymentUnresolved' },
      });
      expect(queue).toHaveBeenCalledTimes(1);
    } finally {
      queue.mockRestore();
    }
    expect(await queued()).toBe(0);
    // The use rolled back with the transaction: the challenge is still there and confirms the payment.
    await expect(
      owner.query(`SELECT id FROM passkey_challenge WHERE id = $1`, [own.challengeId]),
    ).resolves.toHaveLength(1);
    expect(await submit(token, prepared, confirmation)).toMatchObject({
      status: 202,
      body: { txid: prepared.body.txid, alreadySubmitted: false },
    });
    expect(await queued()).toBe(1);
  });

  it('queues the payment of an e-mail account only with its key over its own challenge, once', async () => {
    await reset();
    const registered = await call('POST', '/v1/wallet/email/register', {
      email: 'alice@example.com',
      kdf: kdf({ salt: b64(16, 21) }),
      loginProof: proof(1),
      confirmPublicKey: confirmPublicKey(1),
    });
    expect(registered.status).toBe(200);
    const { token, accountId } = registered.body as { token: string; accountId: string };
    await fund(accountId);
    const prepared = await prepare(token);

    const begun = await begin(token, prepared.body.prepareId);
    expect(begun).toMatchObject({
      status: 200,
      body: {
        kind: 'password',
        prepareId: prepared.body.prepareId,
        txid: prepared.body.txid,
        keyParameters: { algorithm: 'Ed25519' },
      },
    });
    const { challengeId, challenge } = begun.body as { challengeId: string; challenge: string };
    // The provider's challenge carries the digest of exactly this payment.
    expect(Buffer.from(challenge, 'base64url').subarray(32)).toEqual(
      confirmationDigest({ blockchain: REGTEST, prepareId: prepared.body.prepareId, txid: prepared.body.txid }),
    );
    const [{ sessionKey }] = await owner.query(
      `SELECT "session_key" AS "sessionKey" FROM passkey_challenge WHERE id = $1 AND purpose = 'password-confirm'`,
      [challengeId],
    );

    // A wrong key.
    expect(await submit(token, prepared, { challengeId, signature: signChallenge(challenge, 2) })).toMatchObject(
      invalid,
    );
    // A passkey-shaped answer.
    const passkeyShaped = { challengeId, response: new TestAuthenticator('localhost', ORIGIN).authenticate(challenge) };
    expect(await submit(token, prepared, passkeyShaped)).toMatchObject(invalid);
    // The right signature from another session of the same account.
    const sessions = app.get(SessionService, { strict: false });
    const otherToken = await sessions.issue(accountId, app.get(DataSource).manager);
    expect(await submit(otherToken, prepared, { challengeId, signature: signChallenge(challenge) })).toMatchObject(
      invalid,
    );
    // A challenge of this account and session for another payment, signed with the right key.
    const otherChallenge = Buffer.concat([
      randomBytes(32),
      confirmationDigest({ blockchain: REGTEST, prepareId: randomUUID(), txid: 'ab'.repeat(32) }),
    ]).toString('base64url');
    const otherId = randomUUID();
    await owner.query(
      `INSERT INTO passkey_challenge (id, wallet_account_id, challenge, purpose, session_key, expires_at)
       VALUES ($1, $2, $3, 'password-confirm', $4, now() + interval '5 minutes')`,
      [otherId, accountId, otherChallenge, sessionKey],
    );
    expect(
      await submit(token, prepared, { challengeId: otherId, signature: signChallenge(otherChallenge) }),
    ).toMatchObject(invalid);
    // An expired and a used (gone) challenge of this payment, signed with the right key.
    const expired = (await begin(token, prepared.body.prepareId)).body as { challengeId: string; challenge: string };
    await owner.query(`UPDATE passkey_challenge SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      expired.challengeId,
    ]);
    expect(
      await submit(token, prepared, { challengeId: expired.challengeId, signature: signChallenge(expired.challenge) }),
    ).toMatchObject(invalid);
    const used = (await begin(token, prepared.body.prepareId)).body as { challengeId: string; challenge: string };
    await owner.query(`DELETE FROM passkey_challenge WHERE id = $1`, [used.challengeId]);
    expect(
      await submit(token, prepared, { challengeId: used.challengeId, signature: signChallenge(used.challenge) }),
    ).toMatchObject(invalid);
    // Without a confirmation.
    expect(await submit(token, prepared, undefined)).toMatchObject({
      status: 403,
      body: { code: 'TransactionConfirmationRequired' },
    });
    expect(await queued()).toBe(0);

    // The right signature over its own challenge in its own session: queued, and the challenge is used up with it.
    expect(await submit(token, prepared, { challengeId, signature: signChallenge(challenge) })).toMatchObject({
      status: 202,
      body: { txid: prepared.body.txid, alreadySubmitted: false },
    });
    expect(await queued()).toBe(1);
    await expect(owner.query(`SELECT id FROM passkey_challenge WHERE id = $1`, [challengeId])).resolves.toEqual([]);
  });

  it('refuses the e-mail form for a passkey account', async () => {
    await reset();
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const registerBegin = await call('POST', '/v1/wallet/register/begin', {});
    const finish = await call('POST', '/v1/wallet/register/finish', {
      challengeId: registerBegin.body.challengeId,
      response: passkey.register(registerBegin.body.challenge),
    });
    expect(finish.status).toBe(200);
    const token = finish.body.token as string;
    await fund(finish.body.accountId);
    const prepared = await prepare(token);
    const begun = await begin(token, prepared.body.prepareId);
    expect(begun).toMatchObject({ status: 200, body: { kind: 'passkey' } });
    // A signature in the e-mail form over its challenge: refused, nothing queued.
    const signature = signChallenge(begun.body.challenge);
    expect(await submit(token, prepared, { challengeId: begun.body.challengeId, signature })).toMatchObject(invalid);
    expect(await queued()).toBe(0);
    // Its passkey's assertion queues it.
    const confirmation = { challengeId: begun.body.challengeId, response: passkey.authenticate(begun.body.challenge) };
    expect(await submit(token, prepared, confirmation)).toMatchObject({ status: 202 });
  });
});
