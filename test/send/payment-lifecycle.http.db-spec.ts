import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { bitcoinNetwork, decodeWalletAddress, REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { CHECK_LOCK_TIMEOUT_MS, PREPARE_RETENTION_MS } from '../../src/bitcoin/bitcoin-limits';
import { LOCK_ACCOUNT_REQUESTS } from '../../src/bitcoin/chain/address-request';
import { WalletFamilies } from '../../src/config/wallet-families';
import { SyncDatabase } from '../../src/sync/database';
import { BroadcastOutcome, OutgoingStore } from '../../src/sync/bitcoin/outgoing-store';
import { TestAuthenticator } from '../architecture/test-authenticator';
import { p2wpkh } from '../bitcoin-fixtures';
import {
  CHANGE,
  DESTINATION,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  signedHex,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';

/**
 * The life cycle of a passkey wallet payment over HTTP, end to end: the whole service (AppModule, the production
 * request pipeline) on a real Postgres database, passkeys of a software authenticator, the device's signature, and
 * the outbox store of the sync service in place of the broadcaster (it is driven step by step, so each outcome of the
 * node is chosen by the test). The rows the sync service would have synced (tip, the wallet's addresses, its outputs)
 * are the starting state; every outcome is what the service answers.
 */

const REGTEST = 'BitcoinRegtest';
const BITCOIN = `/v1/wallet/bitcoin/${REGTEST}`;
const ORIGIN = 'http://localhost:3000';

type Answer = { status: number; body: any; retryAfter: string | null };

describe('payment life cycle over HTTP (Postgres)', () => {
  let owner: DataSource;
  let app: INestApplication;
  let baseUrl: string;
  let sync: SyncDatabase;
  let outbox: OutgoingStore;
  let passkey: TestAuthenticator;
  let token: string;
  let accountId: string;

  beforeAll(async () => {
    owner = await freshSchema();
    Object.assign(process.env, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      WALLET_SESSION_SECRET: 'payment-lifecycle-test-session-secret-32',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
    });
    // Imported only now: the configuration module reads the variables above when the module is loaded.
    const { AppModule } = await import('../../src/app.module');
    const { configureWalletApp } = await import('../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      // Built without switches: every feature of sending is off, whatever the environment ships.
      .overrideProvider(BitcoinSendService)
      .useFactory({
        factory: (config: ConfigService, store: BitcoinSendStore) => new BitcoinSendService(config, store),
        inject: [ConfigService, BitcoinSendStore],
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    sync = syncDatabase();
    outbox = new OutgoingStore(sync, REGTEST);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await sync?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_transaction',
      'btc_address_transaction',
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
    passkey = new TestAuthenticator('localhost', ORIGIN);
    ({ token, accountId } = await register(passkey));
    await storeSyncedWallet(accountId, ['1', '2']);
  });

  async function call(method: string, path: string, json?: unknown, session = token): Promise<Answer> {
    const headers: Record<string, string> = {};
    if (session) {
      headers.authorization = `Bearer ${session}`;
    }
    if (json !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : undefined,
      retryAfter: response.headers.get('retry-after'),
    };
  }

  async function register(authenticator: TestAuthenticator): Promise<{ token: string; accountId: string }> {
    const begin = await call('POST', '/v1/wallet/register/begin', {}, '');
    const finish = await call(
      'POST',
      '/v1/wallet/register/finish',
      { challengeId: begin.body.challengeId, response: authenticator.register(begin.body.challenge) },
      '',
    );
    expect(finish.status).toBe(200);
    return { token: finish.body.token, accountId: finish.body.accountId };
  }

  /** A new login with the same passkey: a new session of the same wallet account, no client state. */
  async function login(authenticator: TestAuthenticator): Promise<string> {
    const begin = await call('POST', '/v1/wallet/authenticate/begin', {}, '');
    const finish = await call(
      'POST',
      '/v1/wallet/authenticate/finish',
      { challengeId: begin.body.challengeId, response: authenticator.authenticate(begin.body.challenge) },
      '',
    );
    expect(finish.status).toBe(200);
    return finish.body.token;
  }

  /**
   * The starting state the sync service would have written for the account: a fresh tip, RECEIVE and CHANGE synced
   * after the account asked for them, and one confirmed 100,000-sat output of RECEIVE per byte in `bytes`.
   */
  async function storeSyncedWallet(account: string, bytes: string[]): Promise<void> {
    const network = bitcoinNetwork(REGTEST) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
    await owner.query(
      `INSERT INTO btc_chain_tip (blockchain, height, hash, node_height, synced_at) VALUES ($1, 200, $2, 200, now())`,
      [REGTEST, '00'.repeat(32)],
    );
    await owner.query(
      `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
       SELECT $1, address, $2, 'synced', now(), 200 FROM unnest($3::text[]) AS address`,
      [REGTEST, account, [RECEIVE, CHANGE]],
    );
    await owner.query(
      `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
       SELECT $1, $2, address, now() - interval '1 hour' FROM unnest($3::text[]) AS address`,
      [REGTEST, account, [RECEIVE, CHANGE]],
    );
    await owner.query(
      `INSERT INTO btc_address_owner (blockchain, address, wallet_account_id)
       SELECT $1, address, $2 FROM unnest($3::text[]) AS address`,
      [REGTEST, account, [RECEIVE, CHANGE]],
    );
    for (const byte of bytes) {
      const utxo = spendableUtxo(100_000, byte);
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
  }

  const prepareBody = (amount = '40000') => ({
    addresses: [RECEIVE, CHANGE],
    changeAddress: CHANGE,
    destination: DESTINATION,
    amount,
    feeRateSatPerVb: 2,
  });

  async function prepare(session = token, amount = '40000'): Promise<any> {
    const answer = await call('POST', `${BITCOIN}/prepare`, prepareBody(amount), session);
    expect(answer.status).toBe(201);
    return answer.body;
  }

  /** The broadcaster's next attempt, with the node's answer chosen by the test. */
  async function broadcast(outcome: BroadcastOutcome): Promise<void> {
    await expect(outbox.sendNext(async () => outcome)).resolves.toBeDefined();
  }

  async function account(session = token): Promise<any> {
    const answer = await call('POST', `${BITCOIN}/account`, { addresses: [RECEIVE, CHANGE] }, session);
    expect(answer.status).toBe(200);
    return answer.body;
  }

  it('pays once for a signed payment submitted twice, and refuses a second payment while the first is queued', async () => {
    const first = await prepare();
    const signed = { prepareId: first.prepareId, transactionHex: signedHex(first) };
    const submitted = await call('POST', `${BITCOIN}/submit`, signed);
    expect(submitted).toMatchObject({ status: 202, body: { status: 'queued', alreadySubmitted: false } });
    // The same signed payment again (a lost answer, a double click): no second row, no second broadcast.
    const again = await call('POST', `${BITCOIN}/submit`, signed);
    expect(again).toMatchObject({ status: 202, body: { status: 'queued', alreadySubmitted: true } });
    const [{ count }] = await owner.query(`SELECT count(*)::int AS "count" FROM btc_outgoing_transaction`);
    expect(count).toBe(1);

    // A second payment while the first is queued: refused with its code, the user's message, and the payment.
    const refused = await call('POST', `${BITCOIN}/prepare`, prepareBody('10000'));
    expect(refused).toEqual({
      status: 409,
      retryAfter: '5',
      body: {
        statusCode: 409,
        code: 'PaymentUnresolved',
        message: 'PaymentUnresolved',
        userMessage:
          'Another payment from your account is still being sent. Please wait until it is sent or has failed.',
        retryable: true,
        prepareId: first.prepareId,
      },
    });

    // A payment prepared before the first was submitted cannot be submitted while the first is queued either.
    await owner.query(`UPDATE btc_outgoing_transaction SET status = 'broadcast'`);
    const early = await prepare(token, '10000');
    await owner.query(`UPDATE btc_outgoing_transaction SET status = 'queued'`);
    const blocked = await call('POST', `${BITCOIN}/submit`, {
      prepareId: early.prepareId,
      transactionHex: signedHex(early),
    });
    expect(blocked).toMatchObject({ status: 409, body: { code: 'PaymentUnresolved', prepareId: first.prepareId } });

    // The node takes the first one: it is resolved, and a further payment is a legitimate second payment.
    await broadcast({ kind: 'broadcast', nextAttemptMs: 600_000 });
    expect((await account()).unresolvedPayment).toBeNull();
    await expect(
      call('POST', `${BITCOIN}/submit`, { prepareId: early.prepareId, transactionHex: signedHex(early) }),
    ).resolves.toMatchObject({ status: 202, body: { status: 'queued', alreadySubmitted: false } });
  });

  it('answers the outcome by the prepare id alone after a reload and a new login, without the signed payment', async () => {
    const payment = await prepare();
    await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });

    // A new login with the same passkey: the client kept nothing, the service has everything.
    const relogin = await login(passkey);
    const state = await account(relogin);
    expect(state.unresolvedPayment).toMatchObject({
      prepareId: payment.prepareId,
      txid: payment.txid,
      status: 'queued',
      amount: 40_000,
      destination: DESTINATION,
    });
    await expect(call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId }, relogin)).resolves.toMatchObject({
      status: 202,
      body: { txid: payment.txid, status: 'queued', alreadySubmitted: true },
    });

    // The outcome is unknown to the node so far (a timeout): still queued, still unresolved.
    await broadcast({ kind: 'retry', error: 'timeout', nextAttemptMs: 0 });
    expect((await account(relogin)).unresolvedPayment).toMatchObject({ prepareId: payment.prepareId, attempts: 1 });
    // The sync service resolves it from the node's next answer.
    await broadcast({ kind: 'broadcast', nextAttemptMs: 600_000 });
    await expect(call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId }, relogin)).resolves.toMatchObject({
      status: 200,
      body: { status: 'broadcast', alreadySubmitted: true },
    });

    // Whatever its end marker says, and long after the retention of ended unsubmitted prepares, the submitted payment is still answered.
    await owner.query(`UPDATE bitcoin_prepared_payment SET expires_at = now() - make_interval(secs => $1)`, [
      (PREPARE_RETENTION_MS + 60_000) / 1000,
    ]);
    await app.get(BitcoinSendStore).sweepEnded();
    await expect(call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId }, relogin)).resolves.toMatchObject({
      status: 200,
      body: { status: 'broadcast', alreadySubmitted: true },
    });
  });

  it('ends a payment the node refuses or never takes in a final state that frees the wallet', async () => {
    const payment = await prepare();
    await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });
    await broadcast({ kind: 'rejected', error: 'bad-txns-inputs-missingorspent' });
    expect(await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId })).toMatchObject({
      status: 422,
      body: {
        code: 'BroadcastRejected',
        retryable: false,
        message: 'BroadcastRejected',
        userMessage: 'The Bitcoin network refused this payment. Nothing left your wallet. Please start a new payment.',
      },
    });
    const next = await prepare();
    expect(next.inputs[0].txid).toBe(payment.inputs[0].txid);
    await call('POST', `${BITCOIN}/submit`, { prepareId: next.prepareId, transactionHex: signedHex(next) });
    await broadcast({ kind: 'failed', error: 'not accepted by the node within 24 hours' });
    expect(await call('POST', `${BITCOIN}/submit`, { prepareId: next.prepareId })).toMatchObject({
      status: 502,
      body: { code: 'BroadcastFailed', retryable: false },
    });
    expect((await account()).unresolvedPayment).toBeNull();
    await prepare();
  });

  it('lets a new payment take the coins of one the node refuses for its fee, which then ends as a conflict', async () => {
    const payment = await prepare(token, '150000');
    await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });
    await broadcast({ kind: 'broadcast', nextAttemptMs: 0 });
    expect(await call('POST', `${BITCOIN}/prepare`, prepareBody('150000'))).toMatchObject({
      status: 422,
      body: { code: 'InsufficientFunds' },
    });
    // The node dropped it and takes it back only for a higher fee: still `broadcast`, its coins listed and free again.
    await broadcast({ kind: 'retry', error: 'mempool min fee not met, 400 < 900', nextAttemptMs: 0 });
    expect((await account()).utxos).toHaveLength(2);
    const next = await prepare(token, '140000');
    expect(next.inputs.map((input: { txid: string }) => input.txid).sort()).toEqual(
      payment.inputs.map((input: { txid: string }) => input.txid).sort(),
    );
    expect(await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId })).toMatchObject({
      status: 200,
      body: { status: 'broadcast', alreadySubmitted: true },
    });
    await expect(
      call('POST', `${BITCOIN}/submit`, { prepareId: next.prepareId, transactionHex: signedHex(next) }),
    ).resolves.toMatchObject({ status: 202, body: { status: 'queued' } });
    expect((await account()).utxos).toEqual([]);
    // The node takes the new one and refuses the old one as a conflict, whichever is sent first.
    for (let sent = 0; sent < 2; sent++) {
      await outbox.sendNext(async (row) =>
        row.txid === next.txid
          ? { kind: 'broadcast', nextAttemptMs: 600_000 }
          : { kind: 'rejected', error: 'txn-mempool-conflict' },
      );
    }
    const rows = await owner.query(`SELECT txid, status FROM btc_outgoing_transaction ORDER BY created_at`);
    expect(rows).toEqual([
      { txid: payment.txid, status: 'rejected' },
      { txid: next.txid, status: 'broadcast' },
    ]);
  });

  it('answers the same payment prepared again as the one that is out, and queues it only once', async () => {
    const payment = await prepare(token, 'max');
    await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });
    await broadcast({ kind: 'broadcast', nextAttemptMs: 0 });
    await broadcast({ kind: 'retry', error: 'mempool min fee not met, 400 < 900', nextAttemptMs: 0 });
    // No change output, so the same coins, destination and fee are the same transaction.
    expect(await call('POST', `${BITCOIN}/prepare`, prepareBody('max'))).toMatchObject({
      status: 409,
      body: { code: 'PaymentUnresolved', prepareId: payment.prepareId, reason: 'alreadySent', retryable: false },
      retryAfter: null,
    });
    // One that was prepared all the same is live, and its submit answers the payment that is out.
    const [{ id }] = await owner.query(
      `INSERT INTO bitcoin_prepared_payment (wallet_account_id, blockchain, txid, psbt, inputs, outputs, amount, fee,
         fee_rate, expires_at)
       SELECT wallet_account_id, blockchain, txid, psbt, inputs, outputs, amount, fee, fee_rate, expires_at
       FROM bitcoin_prepared_payment WHERE id = $1 RETURNING id`,
      [payment.prepareId],
    );
    expect(await call('POST', `${BITCOIN}/prepare/${id}/check`)).toMatchObject({
      status: 409,
      body: { code: 'PrepareAlreadySubmitted' },
    });
    expect(
      await call('POST', `${BITCOIN}/submit`, { prepareId: id, transactionHex: signedHex(payment) }),
    ).toMatchObject({ status: 200, body: { txid: payment.txid, status: 'broadcast', alreadySubmitted: true } });
    const [{ count }] = await owner.query(`SELECT count(*)::int AS "count" FROM btc_outgoing_transaction`);
    expect(count).toBe(1);
    // With a higher fee it is another transaction, which conflicts with it.
    expect(await call('POST', `${BITCOIN}/prepare`, { ...prepareBody('max'), feeRateSatPerVb: 9 })).toMatchObject({
      status: 201,
    });
  });

  it('keeps the answer "not sent" true: a signed submit that arrives after it cannot send the payment', async () => {
    const payment = await prepare();
    // The signed submit's answer is lost, or the request is still on its way; the client asks by the id alone.
    expect(await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId })).toMatchObject({
      status: 409,
      body: { code: 'PaymentNotSubmitted', retryable: false },
    });
    // The signed submit arrives late: refused, nothing queued.
    expect(
      await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId, transactionHex: signedHex(payment) }),
    ).toMatchObject({ status: 410, body: { code: 'PrepareExpired', reason: 'released', retryable: false } });
    const [{ count }] = await owner.query(`SELECT count(*)::int AS "count" FROM btc_outgoing_transaction`);
    expect(count).toBe(0);
    // The payment's inputs are free again for the next payment.
    const next = await prepare();
    expect(next.inputs[0].txid).toBe(payment.inputs[0].txid);
  });

  it('queues only one of two prepared payments of two accounts that share a coin', async () => {
    // An address nobody has spent from yet, asked for by both accounts (one seed, two accounts): neither prepared
    // payment reserves the coin against the other account, and the submit decides under the spend lock.
    const second = await register(new TestAuthenticator('localhost', ORIGIN));
    await owner.query(`DELETE FROM btc_address_owner`);
    await owner.query(
      `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
       SELECT $1, $2, address, now() - interval '1 hour' FROM unnest($3::text[]) AS address`,
      [REGTEST, second.accountId, [RECEIVE, CHANGE]],
    );
    const mine = await prepare(token, '150000');
    const theirs = await prepare(second.token, '140000');
    const coins = (payment: { inputs: { txid: string }[] }) => payment.inputs.map((input) => input.txid).sort();
    expect(coins(theirs)).toEqual(coins(mine));
    const submits = await Promise.all([
      call('POST', `${BITCOIN}/submit`, { prepareId: mine.prepareId, transactionHex: signedHex(mine) }),
      call(
        'POST',
        `${BITCOIN}/submit`,
        { prepareId: theirs.prepareId, transactionHex: signedHex(theirs) },
        second.token,
      ),
    ]);
    expect(submits.map((answer) => answer.status).sort()).toEqual([202, 410]);
    expect(submits.find((answer) => answer.status === 410)?.body).toMatchObject({
      code: 'PrepareExpired',
      reason: 'inputsSpent',
    });
    await expect(owner.query(`SELECT count(*)::int AS "n" FROM btc_outgoing_transaction`)).resolves.toEqual([{ n: 1 }]);
  });

  it('answers an ended payment 202 queued, then 200 broadcast, while its transaction goes out through another one', async () => {
    const payment = await prepare();
    // The same transaction prepared once more; the first review is superseded.
    const [{ id }] = await owner.query(
      `INSERT INTO bitcoin_prepared_payment
       SELECT (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid()))).* FROM bitcoin_prepared_payment p
       WHERE p.id = $1 RETURNING id`,
      [payment.prepareId],
    );
    await owner.query(
      `UPDATE bitcoin_prepared_payment SET expires_at = now(), end_reason = 'superseded' WHERE id = $1`,
      [payment.prepareId],
    );
    const transactionHex = signedHex(payment);
    expect(await call('POST', `${BITCOIN}/submit`, { prepareId: id, transactionHex })).toMatchObject({ status: 202 });
    for (const [status, answer] of [
      [202, 'queued'],
      [200, 'broadcast'],
    ] as const) {
      for (const body of [{ prepareId: payment.prepareId, transactionHex }, { prepareId: payment.prepareId }]) {
        expect(await call('POST', `${BITCOIN}/submit`, body)).toMatchObject({
          status,
          body: { txid: payment.txid, prepareId: payment.prepareId, status: answer, alreadySubmitted: true },
        });
      }
      expect(await call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`)).toMatchObject({
        status: 409,
        body: { code: 'PrepareAlreadySubmitted' },
      });
      if (answer === 'queued') {
        await broadcast({ kind: 'broadcast', nextAttemptMs: 600_000 });
      }
    }
    await expect(owner.query(`SELECT count(*)::int AS "n" FROM btc_outgoing_transaction`)).resolves.toEqual([{ n: 1 }]);

    // The submitted one is sped up and the speed-up is in a block: the ended one answers that outcome, for good.
    const spedUp = 'ff'.repeat(32);
    await owner.query(`UPDATE btc_outgoing_transaction SET status = 'replaced'`);
    await owner.query(
      `INSERT INTO btc_outgoing_transaction (blockchain, txid, wallet_account_id, raw_hex, inputs, amount, fee,
         destination, status, replaces_txid, replacement_kind)
       SELECT blockchain, $1, wallet_account_id, raw_hex, inputs, amount, fee, destination, 'confirmed', txid, 'speedUp'
       FROM btc_outgoing_transaction`,
      [spedUp],
    );
    for (const swept of [false, true]) {
      if (swept) {
        await owner.query(
          `UPDATE bitcoin_prepared_payment SET expires_at = now() - make_interval(secs => $1) WHERE id = $2`,
          [(PREPARE_RETENTION_MS + 60_000) / 1000, payment.prepareId],
        );
        await app.get(BitcoinSendStore).sweepEnded();
      }
      for (const body of [{ prepareId: payment.prepareId, transactionHex }, { prepareId: payment.prepareId }]) {
        expect(await call('POST', `${BITCOIN}/submit`, body)).toMatchObject({
          status: 409,
          body: { code: 'PaymentSpedUp', replacedBy: spedUp },
        });
      }
      expect(await call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`)).toMatchObject({
        status: 409,
        body: { code: 'PrepareAlreadySubmitted' },
      });
    }
  });

  it('refuses a payment whose address is no longer watched until it is synced again, and asks for that', async () => {
    const payment = await prepare();
    const signed = { prepareId: payment.prepareId, transactionHex: signedHex(payment) };
    // The watch and the request expired while the review was open, and the outputs went with them.
    const coin = [REGTEST, payment.inputs[0].txid];
    const outputs = await owner.query(`DELETE FROM btc_utxo RETURNING *`).then(([rows]) => rows);
    expect(outputs).toHaveLength(2);
    await owner.query(`DELETE FROM btc_address_request`);
    await owner.query(`DELETE FROM btc_watched_address`);
    const pending = { status: 409, retryAfter: '5', body: { code: 'AccountSyncPending', retryable: true } };
    expect(await call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`)).toMatchObject(pending);
    // The check asked the sync service for the address; that alone proves nothing yet.
    await expect(owner.query(`SELECT address, status FROM btc_watched_address`)).resolves.toEqual([
      { address: RECEIVE, status: 'pending' },
    ]);
    expect(await call('POST', `${BITCOIN}/submit`, signed)).toMatchObject(pending);
    await expect(owner.query(`SELECT count(*)::int AS "n" FROM btc_outgoing_transaction`)).resolves.toEqual([{ n: 0 }]);

    // Synced with the coin: the same payment is sent. Without it, it was spent elsewhere, and that answer ends the payment
    // (the test below).
    await owner.query(`UPDATE btc_watched_address SET status = 'synced', synced_at = clock_timestamp()`);
    for (const output of outputs) {
      await owner.query(`INSERT INTO btc_utxo SELECT * FROM jsonb_populate_record(NULL::btc_utxo, $1::jsonb)`, [
        JSON.stringify(output),
      ]);
    }
    await expect(
      owner.query(`SELECT count(*)::int AS "n" FROM btc_utxo WHERE blockchain = $1 AND txid = $2`, coin),
    ).resolves.toEqual([{ n: 1 }]);
    expect(await call('POST', `${BITCOIN}/submit`, signed)).toMatchObject({
      status: 202,
      body: { status: 'queued', alreadySubmitted: false },
    });
  });

  it('ends a signed payment it refuses with 410, so that no later submit sends it beside the one made instead', async () => {
    const payment = await prepare();
    const signed = { prepareId: payment.prepareId, transactionHex: signedHex(payment) };
    await owner.query(`UPDATE btc_utxo SET spent_by_txid = $1 WHERE txid = $2`, [
      'ee'.repeat(32),
      payment.inputs[0].txid,
    ]);
    const refused = { status: 410, body: { code: 'PrepareExpired', reason: 'inputsSpent', retryable: false } };
    expect(await call('POST', `${BITCOIN}/submit`, signed)).toMatchObject(refused);
    // The end is committed with the refusal, and stays once the coin is back.
    await expect(
      owner.query(
        `SELECT end_reason, expires_at <= clock_timestamp() AS "ended" FROM bitcoin_prepared_payment WHERE id = $1`,
        [payment.prepareId],
      ),
    ).resolves.toEqual([{ end_reason: 'inputsSpent', ended: true }]);
    await owner.query(`UPDATE btc_utxo SET spent_by_txid = NULL`);
    for (const ask of [
      () => call('POST', `${BITCOIN}/submit`, signed),
      () => call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId }),
      () => call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`),
    ]) {
      expect(await ask()).toMatchObject(refused);
    }
    await expect(owner.query(`SELECT count(*)::int AS "n" FROM btc_outgoing_transaction`)).resolves.toEqual([{ n: 0 }]);
  });

  it('refuses an address that is not synced the same while the lock of the requests is taken, and asks later', async () => {
    const payment = await prepare();
    await owner.query(`DELETE FROM btc_address_request`);
    await owner.query(`DELETE FROM btc_watched_address`);
    const pending = { status: 409, retryAfter: '5', body: { code: 'AccountSyncPending', retryable: true } };
    const signed = { prepareId: payment.prepareId, transactionHex: signedHex(payment) };
    const watched = () => owner.query(`SELECT address, status FROM btc_watched_address`);
    const holder = owner.createQueryRunner();
    await holder.startTransaction();
    try {
      await holder.query(LOCK_ACCOUNT_REQUESTS, [REGTEST, accountId]);
      // Without its own wait each call would wait for the holder, which is released only below.
      expect(await call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`)).toMatchObject(pending);
      expect(await call('POST', `${BITCOIN}/submit`, signed)).toMatchObject(pending);
      expect(await watched()).toEqual([]);
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
    expect(await call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`)).toMatchObject(pending);
    expect(await watched()).toEqual([{ address: RECEIVE, status: 'pending' }]);
  });

  it('answers a check that must repeat a 410 under locks that stay taken 503, with a short wait', async () => {
    const payment = await prepare();
    await owner.query(`UPDATE btc_utxo SET spent_by_txid = $1`, ['ee'.repeat(32)]);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered: () => void = () => undefined;
    const taken = new Promise<void>((resolve) => (entered = resolve));
    const holder = app.get(BitcoinSendStore).underSpendLock(REGTEST, null, async () => {
      entered();
      await held;
    });
    try {
      await taken;
      const locks = jest.spyOn(app.get(BitcoinSendStore), 'underSpendLock');
      expect(await call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`)).toMatchObject({
        status: 503,
        retryAfter: '5',
        body: { code: 'SpendLockBusy' },
      });
      // The wait handed to the locks, not the time that passed: no test judges a time (REVIEW.md, "Response times").
      expect(locks.mock.calls).toEqual([[REGTEST, accountId, expect.any(Function), CHECK_LOCK_TIMEOUT_MS]]);
      locks.mockRestore();
    } finally {
      release();
      await holder;
    }
    expect(await call('POST', `${BITCOIN}/prepare/${payment.prepareId}/check`)).toMatchObject({
      status: 410,
      body: { reason: 'inputsSpent' },
    });
  });

  it('answers an ended unsubmitted prepare as ended, then unknown, and says that nothing was sent', async () => {
    const payment = await prepare();
    expect(await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId })).toMatchObject({
      status: 409,
      body: {
        code: 'PaymentNotSubmitted',
        retryable: false,
        message: 'PaymentNotSubmitted',
        userMessage: 'This payment was not sent. Nothing left your wallet.',
      },
    });
    await owner.query(`UPDATE bitcoin_prepared_payment SET expires_at = now() - interval '1 second'`);
    for (const body of [
      { prepareId: payment.prepareId },
      { prepareId: payment.prepareId, transactionHex: signedHex(payment) },
    ]) {
      expect(await call('POST', `${BITCOIN}/submit`, body)).toMatchObject({
        status: 410,
        body: { code: 'PrepareExpired', retryable: false },
      });
    }
    await owner.query(`UPDATE bitcoin_prepared_payment SET expires_at = now() - make_interval(secs => $1)`, [
      (PREPARE_RETENTION_MS + 1_000) / 1000,
    ]);
    await app.get(BitcoinSendStore).sweepEnded();
    expect(await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId })).toMatchObject({
      status: 404,
      body: { code: 'PrepareNotFound', retryable: false },
    });
  });

  it('keeps sending a queued payment when its passkey is revoked or another passkey signs in', async () => {
    const payment = await prepare();
    await call('POST', `${BITCOIN}/submit`, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });

    // Another passkey signs in (a wallet of its own): nothing of the first wallet's payment changes or blocks it.
    const other = new TestAuthenticator('localhost', ORIGIN);
    const second = await register(other);
    await storeSyncedOtherWallet(second.accountId);
    const otherState = await call(
      'POST',
      `${BITCOIN}/account`,
      { addresses: [p2wpkh(11, REGTEST_PARAMS)] },
      second.token,
    );
    expect(otherState).toMatchObject({ status: 200, body: { unresolvedPayment: null } });

    // The payment's passkey is revoked while the payment is queued: the revocation is not refused. It is the
    // account's last passkey, so the block carries the confirmation, which the feature lastPasskeyConfirmation asks for
    // while it is on (the revocation passes in both positions).
    const begin = await call('POST', '/v1/wallet/revoke/begin', {});
    expect(begin.status).toBe(200);
    const revoked = await call('POST', '/v1/wallet/revoke/finish', {
      challengeId: begin.body.challengeId,
      response: passkey.authenticate(begin.body.challenge),
      confirmLast: true,
    });
    expect(revoked.status).toBe(200);
    // Revoking the account's passkey ends its sessions; the payment does not depend on them.
    const ended = await call('POST', `${BITCOIN}/account`, { addresses: [RECEIVE, CHANGE] });
    expect(ended.status).toBe(401);
    // The signed payment is with the service and needs no key: the sync service sends it after the revocation.
    await broadcast({ kind: 'broadcast', nextAttemptMs: 600_000 });
    const [row] = await owner.query(
      `SELECT "status", "attempts", "prepare_id" AS "prepareId", "wallet_account_id" AS "walletAccountId"
       FROM btc_outgoing_transaction`,
    );
    expect(row).toEqual({ status: 'broadcast', attempts: 1, prepareId: payment.prepareId, walletAccountId: accountId });
    // The other wallet never saw the payment.
    expect(
      (await call('POST', `${BITCOIN}/account`, { addresses: [p2wpkh(11, REGTEST_PARAMS)] }, second.token)).body
        .outgoing,
    ).toEqual([]);
  });

  /** The other wallet's address, synced after its request. */
  async function storeSyncedOtherWallet(account: string): Promise<void> {
    const address = p2wpkh(11, REGTEST_PARAMS);
    await owner.query(
      `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
       VALUES ($1, $2, $3, 'synced', now(), 200)`,
      [REGTEST, address, account],
    );
    await owner.query(
      `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
       VALUES ($1, $2, $3, now() - interval '1 hour')`,
      [REGTEST, account, address],
    );
  }
});
