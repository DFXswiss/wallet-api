import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { TestAuthenticator } from '../architecture/test-authenticator';
import {
  CHANGE,
  DESTINATION,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  signedHex,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

/**
 * Feature transactionPasskeyConfirmation, a retry after an unknown outcome over HTTP on Postgres: AppModule with a
 * software passkey and the module's real check, with three overrides: all wallet families on, the feature switches of
 * the test, and BitcoinSendService built here by a factory from the module's own config, store, switches and
 * TransactionConfirmations, only to shorten its wait for the broadcaster. That the module itself injects the check is
 * tested in confirmation-wiring.db-spec.ts. The retry reads no outgoing row of its payment, then the earlier attempt
 * queues the payment and uses the confirmation up, and only then the retry's check runs. The retry must answer the
 * queued payment, not 400 TransactionConfirmationInvalid.
 */

const REGTEST = 'BitcoinRegtest';
const BITCOIN = `/v1/wallet/bitcoin/${REGTEST}`;
const ORIGIN = 'http://localhost:3000';

type Answer = { status: number; body: any };

describe('a retry of a confirmed payment while its earlier attempt queues it (Postgres)', () => {
  let owner: DataSource;
  let app: INestApplication;
  let baseUrl: string;
  let confirmations: TransactionConfirmations;

  beforeAll(async () => {
    owner = await freshSchema();
    Object.assign(process.env, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      WALLET_SESSION_SECRET: 'confirmation-retry-test-session-secret-32',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
    });
    const { AppModule } = await import('../../src/app.module');
    const { configureWalletApp } = await import('../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      // The test sets the switch itself (CONTRIBUTING.md, "Switch changes"). `customFeeRate` off: the test seeds no
      // fee estimate, and with it on `prepare` answers 503 `FeeEstimatesStale`.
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

  /**
   * A registered account (seed protection `prf`, or `password` for a passkey without PRF) with one synced 100,000-sat
   * output, its session and its passkey.
   */
  async function wallet(
    seedProtection: 'prf' | 'password' = 'prf',
  ): Promise<{ token: string; passkey: TestAuthenticator }> {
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
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const begin = await call('POST', '/v1/wallet/register/begin', {});
    const finish = await call('POST', '/v1/wallet/register/finish', {
      challengeId: begin.body.challengeId,
      response: passkey.register(begin.body.challenge),
      ...(seedProtection === 'password' ? { seedProtection } : {}),
    });
    expect(finish.status).toBe(200);
    const account = finish.body.accountId;
    const [{ protection }] = await owner.query(
      `SELECT "seed_protection" AS "protection" FROM "wallet_account" WHERE "id" = $1`,
      [account],
    );
    expect(protection).toBe(seedProtection);
    const network = bitcoinNetwork(REGTEST) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
    await owner.query(
      `INSERT INTO btc_chain_tip (blockchain, height, hash, node_height, synced_at) VALUES ($1, 200, $2, 200, now())`,
      [REGTEST, '00'.repeat(32)],
    );
    // RECEIVE and CHANGE synced after the account asked for them, as the sync service writes them.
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
    return { token: finish.body.token, passkey };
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

  // CONTRIBUTING.md, "Password accounts are equal to PRF accounts": a password account (`seedProtection: password`,
  // a passkey without PRF) confirms a payment with its passkey alone, as a PRF account does; no password, no PRF output.
  it.each(['prf', 'password'] as const)('confirms a payment of a %s account with the passkey alone', async (kind) => {
    const { token, passkey } = await wallet(kind);
    const prepared = await prepare(token);
    const begin = await call('POST', `${BITCOIN}/prepare/${prepared.body.prepareId}/confirm/begin`, undefined, token);
    expect(begin.status).toBe(200);
    const confirmation = { challengeId: begin.body.challengeId, response: passkey.authenticate(begin.body.challenge) };
    // The assertion carries no PRF results: the ceremony evaluates no PRF for either kind.
    const extensions = (confirmation.response as { clientExtensionResults?: object }).clientExtensionResults ?? {};
    expect(extensions).not.toHaveProperty('prf');
    const body = { prepareId: prepared.body.prepareId, transactionHex: signedHex(prepared.body), confirmation };
    expect(await call('POST', `${BITCOIN}/submit`, body, token)).toMatchObject({
      status: 202,
      body: { txid: prepared.body.txid, alreadySubmitted: false },
    });
  });

  it('answers the payment the earlier attempt queued instead of refusing the used confirmation', async () => {
    const { token, passkey } = await wallet();
    const prepared = await prepare(token);
    const begin = await call('POST', `${BITCOIN}/prepare/${prepared.body.prepareId}/confirm/begin`, undefined, token);
    expect(begin.status).toBe(200);
    const body = {
      prepareId: prepared.body.prepareId,
      transactionHex: signedHex(prepared.body),
      confirmation: { challengeId: begin.body.challengeId, response: passkey.authenticate(begin.body.challenge) },
    };

    // The retry's check runs only after the earlier attempt has queued the payment and used the confirmation up; the
    // retry read the outgoing row before that, when there was none.
    const check = confirmations.check.bind(confirmations);
    let earlier: Answer | undefined;
    const spy = jest.spyOn(confirmations, 'check').mockImplementationOnce(async (...args) => {
      earlier = await call('POST', `${BITCOIN}/submit`, body, token);
      return check(...args);
    });
    try {
      const retry = await call('POST', `${BITCOIN}/submit`, body, token);
      expect(earlier).toMatchObject({ status: 202, body: { status: 'queued', alreadySubmitted: false } });
      expect(retry).toMatchObject({
        status: 202,
        body: {
          txid: prepared.body.txid,
          prepareId: prepared.body.prepareId,
          status: 'queued',
          alreadySubmitted: true,
        },
      });
    } finally {
      spy.mockRestore();
    }
    const [{ count }] = await owner.query(`SELECT count(*)::int AS "count" FROM btc_outgoing_transaction`);
    expect(count).toBe(1);
    // The confirmation was used once, by the attempt that queued the payment.
    const [{ left }] = await owner.query(
      `SELECT count(*)::int AS "left" FROM passkey_challenge WHERE purpose = 'confirm'`,
    );
    expect(left).toBe(0);
  });

  it('still refuses a used confirmation when no attempt queued the payment', async () => {
    const { token, passkey } = await wallet();
    const prepared = await prepare(token);
    const begin = await call('POST', `${BITCOIN}/prepare/${prepared.body.prepareId}/confirm/begin`, undefined, token);
    await owner.query(`DELETE FROM passkey_challenge WHERE purpose = 'confirm'`);
    const body = {
      prepareId: prepared.body.prepareId,
      transactionHex: signedHex(prepared.body),
      confirmation: { challengeId: begin.body.challengeId, response: passkey.authenticate(begin.body.challenge) },
    };
    expect(await call('POST', `${BITCOIN}/submit`, body, token)).toMatchObject({
      status: 400,
      body: { code: 'TransactionConfirmationInvalid' },
    });
    expect(await call('POST', `${BITCOIN}/submit`, { ...body, confirmation: undefined }, token)).toMatchObject({
      status: 403,
      body: { code: 'TransactionConfirmationRequired' },
    });
    const [{ count }] = await owner.query(`SELECT count(*)::int AS "count" FROM btc_outgoing_transaction`);
    expect(count).toBe(0);
  });
});
