import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SessionService } from '../../src/auth/session.service';
import { bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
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
 * confirmation", "E-mail accounts"), the switches of the test, all wallet families on, and BitcoinSendService built by a
 * factory from the module's own config, store, switches and TransactionConfirmations, only to shorten its wait for the
 * broadcaster. An e-mail account begins with `kind: 'password'` and answers with the Ed25519 signature of its
 * confirmation key over its challenge (`{ challengeId, signature }`); a passkey account cannot use that form.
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
      // The broadcaster does not run here: submit waits 300 ms for it instead of 5 s.
      .overrideProvider(BitcoinSendService)
      .useFactory({
        factory: (
          config: ConfigService,
          store: BitcoinSendStore,
          features: WalletFeatures,
          check: TransactionConfirmations,
        ) => new BitcoinSendService(config, store, { waitMs: 300, pollMs: 20 }, features, undefined, check),
        inject: [ConfigService, BitcoinSendStore, WalletFeatures, TransactionConfirmations],
      })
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
