import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';
import { bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { MAX_PREVIOUS_TRANSACTION_BYTES, parseRawTransaction } from '../../src/bitcoin/raw-transaction';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { TestAuthenticator } from '../architecture/test-authenticator';
import {
  CHANGE,
  DESTINATION,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  previousTransaction,
  signedHex,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { storeRelayFee } from '../support/relay-fee';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

/**
 * Feature bitcoinSpeedUp over HTTP on Postgres, for an account whose seed is protected by the PRF of its passkey and
 * for one whose passkey has no PRF and whose seed a personal password protects (CONTRIBUTING.md, "Password accounts are
 * equal to PRF accounts"): both routes prepare and submit for both alike. A speed-up stores no secret and needs no key
 * on this service: the device signs the answer with the keys of its wallet, unlocked by the PRF or by the password.
 * AppModule with a software passkey, all wallet families on, and the switches of the test. No broadcaster runs, so a
 * submitted payment stays queued.
 */

const REGTEST = 'BitcoinRegtest';
const BITCOIN = `/v1/wallet/bitcoin/${REGTEST}`;
const ORIGIN = 'http://localhost:3000';

type Answer = { status: number; body: any };

describe('speeding up a transaction of a prf and of a password account (Postgres, HTTP)', () => {
  let owner: DataSource;
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    owner = await freshSchema();
    Object.assign(process.env, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      WALLET_SESSION_SECRET: 'speed-up-accounts-test-session-secret-32',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
    });
    const { AppModule } = await import('../../src/app.module');
    const { configureWalletApp } = await import('../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      // The test sets the switches itself (CONTRIBUTING.md, "Switch changes"): the speed-up on, the confirmation of a
      // transaction off (tested in transaction-confirmation.spec.ts).
      .overrideProvider(WalletFeatures)
      .useValue(featuresWith({ bitcoinSpeedUp: true, transactionPasskeyConfirmation: false }))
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

  const network = bitcoinNetwork(REGTEST) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
  const script = (address: string) => Buffer.from(decodeWalletAddress(network, address).script).toString('hex');

  /** A stored transaction paying `value` to RECEIVE and its output, as the sync service writes them. */
  async function storeOutput(value: number, byte: string, confirmed: boolean): Promise<string> {
    const utxo = spendableUtxo(value, byte, RECEIVE, confirmed);
    const raw = PREVIOUS_TRANSACTIONS.get(utxo.txid) as string;
    await owner.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, fee, status, synced_at,
         unconfirmed_parents)
       VALUES ($1, $2, $3, $4, 200, 100, $5, now(), false)`,
      [REGTEST, utxo.txid, raw, confirmed ? 100 : null, confirmed ? 'confirmed' : 'mempool'],
    );
    await owner.query(
      `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, block_height, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())`,
      [REGTEST, utxo.txid, utxo.vout, RECEIVE, utxo.value, script(RECEIVE), confirmed ? 100 : null],
    );
    return utxo.txid;
  }

  /**
   * A registered account with seed protection `prf` or `password` (a passkey without PRF), its session, and one
   * confirmed output at RECEIVE.
   */
  async function wallet(seedProtection: 'prf' | 'password'): Promise<string> {
    for (const table of [
      'btc_address_transaction',
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'btc_utxo',
      'btc_transaction',
      'btc_address_request',
      'btc_address_owner',
      'btc_watched_address',
      'btc_chain_tip',
      'btc_fee_estimate',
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
    await owner.query(
      `INSERT INTO btc_chain_tip (blockchain, height, hash, node_height, synced_at) VALUES ($1, 200, $2, 200, now())`,
      [REGTEST, '00'.repeat(32)],
    );
    // The rate of a speed-up is bounded by the stored estimates (`custom` of `GET fees`).
    await owner.query(
      `INSERT INTO "btc_fee_estimate" ("blockchain", "estimates", "synced_at") VALUES ($1, $2, now())`,
      [REGTEST, JSON.stringify({ '1': 3, '6': 2, '144': 1 })],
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
    await storeOutput(100_000, '1', true);
    return finish.body.token;
  }

  /** Signs the prepared transaction as the device does and submits it. */
  const submit = (token: string, prepared: { prepareId: string; psbt: string; inputs: { address: string }[] }) =>
    call('POST', `${BITCOIN}/submit`, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) }, token);

  /** The node accepted the outbox row `txid` (what the broadcaster writes). */
  const broadcast = (txid: string) =>
    owner.query(`UPDATE btc_outgoing_transaction SET status = 'broadcast', attempts = 1 WHERE txid = $1`, [txid]);

  it.each(['prf', 'password'] as const)(
    'speeds up an outgoing payment of a %s account by replace-by-fee',
    async (kind) => {
      const token = await wallet(kind);
      const payment = await call(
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
      expect(payment.status).toBe(201);
      expect((await submit(token, payment.body)).status).toBe(202);
      await broadcast(payment.body.txid);

      // At 10.3 the fee in whole sats is above the rate (asserted below): the rate to show is rounded down, the own
      // rate up.
      const rounded = await call(
        'POST',
        `${BITCOIN}/outgoing/${payment.body.txid}/speed-up`,
        { feeRateSatPerVb: 10.3 },
        token,
      );
      expect(rounded.status).toBe(201);
      const { fee, vsize, feeRate, packageFeeRate } = rounded.body;
      expect(fee * 10).toBeGreaterThan(103 * vsize);
      expect([packageFeeRate, feeRate]).toEqual([10.3, 10.4]);

      const speedUp = await call(
        'POST',
        `${BITCOIN}/outgoing/${payment.body.txid}/speed-up`,
        { feeRateSatPerVb: 10 },
        token,
      );
      expect(speedUp).toMatchObject({
        status: 201,
        body: { kind: 'speedUp', replacesTxid: payment.body.txid, destination: DESTINATION, amount: 40_000 },
      });
      expect(await submit(token, speedUp.body)).toMatchObject({
        status: 202,
        body: { txid: speedUp.body.txid, alreadySubmitted: false },
      });
      const [row] = await owner.query(
        `SELECT replaces_txid AS "replacesTxid", replacement_kind AS "kind" FROM btc_outgoing_transaction WHERE txid = $1`,
        [speedUp.body.txid],
      );
      expect(row).toEqual({ replacesTxid: payment.body.txid, kind: 'speedUp' });
    },
  );

  // A prepared payment has no time limit (docs/payment-lifecycle.md): only a real cause ends it, and the route `check`
  // names the cause before the device signs.
  it.each(['prf', 'password'] as const)(
    'sends a payment and a speed-up of a %s account however long their review was open, until a real cause ends them',
    async (kind) => {
      const token = await wallet(kind);
      const prepare = async () => {
        const answer = await call(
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
        expect(answer).toMatchObject({ status: 201, body: { expiresAt: '9999-12-31T23:59:59.999Z' } });
        return answer.body;
      };
      const check = (prepareId: string) => call('POST', `${BITCOIN}/prepare/${prepareId}/check`, undefined, token);
      const leftOpen = async () => {
        await owner.query(`UPDATE bitcoin_prepared_payment SET created_at = created_at - interval '90 days'`);
        await app.get(BitcoinSendStore).sweepEnded();
      };
      const refused = (reason: string) => ({ status: 410, body: { code: 'PrepareExpired', reason, retryable: false } });

      const spent = await prepare();
      await leftOpen();
      expect(await check(spent.prepareId)).toEqual({ status: 204, body: undefined });
      // Its coin is spent elsewhere (another wallet of the same seed), or the node's lowest fee rate rises above its own:
      // the answer names the cause, nothing is queued, and the payment stays ended once the cause is gone.
      await owner.query(`UPDATE btc_utxo SET spent_by_txid = $1`, ['ee'.repeat(32)]);
      expect(await submit(token, spent)).toMatchObject(refused('inputsSpent'));
      await owner.query(`UPDATE btc_utxo SET spent_by_txid = NULL`);
      const tooLow = await prepare();
      // A rate that was read more than a minute ago refuses nothing.
      await storeRelayFee(owner, 5, `clock_timestamp() - interval '61 seconds'`);
      expect(await check(tooLow.prepareId)).toMatchObject({ status: 204 });
      await storeRelayFee(owner, 5);
      expect(await check(tooLow.prepareId)).toMatchObject(refused('feeTooLow'));
      await storeRelayFee(owner, 1);
      for (const [ended, reason] of [
        [spent, 'inputsSpent'],
        [tooLow, 'feeTooLow'],
      ] as const) {
        expect(await check(ended.prepareId)).toMatchObject(refused(reason));
        expect(await submit(token, ended)).toMatchObject(refused(reason));
      }
      const payment = await prepare();
      expect(await check(payment.prepareId)).toMatchObject({ status: 204 });

      // Another device prepares: the open review ends as superseded, and only the newer payment is queued.
      const newer = await prepare();
      expect(await check(payment.prepareId)).toMatchObject(refused('superseded'));
      expect(await submit(token, payment)).toMatchObject(refused('superseded'));
      await leftOpen();
      expect(await submit(token, newer)).toMatchObject({ status: 202, body: { alreadySubmitted: false } });
      // The answer was lost: the repeat answers its row, also much later.
      await leftOpen();
      expect(await submit(token, newer)).toMatchObject({ status: 202, body: { alreadySubmitted: true } });
      expect(await check(newer.prepareId)).toMatchObject({ status: 409, body: { code: 'PrepareAlreadySubmitted' } });

      await broadcast(newer.txid);
      const speedUp = await call('POST', `${BITCOIN}/outgoing/${newer.txid}/speed-up`, { feeRateSatPerVb: 10 }, token);
      expect(speedUp.status).toBe(201);
      await leftOpen();
      expect(await check(speedUp.body.prepareId)).toMatchObject({ status: 204 });
      expect(await submit(token, speedUp.body)).toMatchObject({ status: 202, body: { alreadySubmitted: false } });
    },
  );

  /** A broadcast payment of an account of `kind` and its submitted, broadcast speed-up. */
  async function spedUpPayment(kind: 'prf' | 'password') {
    const token = await wallet(kind);
    const payment = await call(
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
    expect((await submit(token, payment.body)).status).toBe(202);
    await broadcast(payment.body.txid);
    const speedUp = await call(
      'POST',
      `${BITCOIN}/outgoing/${payment.body.txid}/speed-up`,
      { feeRateSatPerVb: 10 },
      token,
    );
    expect((await submit(token, speedUp.body)).status).toBe(202);
    await broadcast(speedUp.body.txid);
    return { token, payment: payment.body, speedUp: speedUp.body };
  }

  /** Runs `work` with bitcoinSpeedUp on, or off (as the configuration file of an environment may set it). */
  async function withSpeedUp<T>(on: boolean, work: () => Promise<T>): Promise<T> {
    if (on) return work();
    const off = jest
      .spyOn(app.get(WalletFeatures), 'isEnabled')
      .mockImplementation((feature) => feature !== 'bitcoinSpeedUp' && feature !== 'transactionPasskeyConfirmation');
    try {
      return await work();
    } finally {
      off.mockRestore();
    }
  }

  // The body of 409 PaymentSpedUp carries `replacedBy`, the txid the client needs, in both positions of the switch:
  // without bitcoinSpeedUp the outgoing row has no `currentTxid`, and `replacedBy` is the only way to the live version.
  describe.each([
    ['on', true],
    ['off', false],
  ] as const)('the body of 409 PaymentSpedUp with bitcoinSpeedUp %s', (_position, on) => {
    it.each(['prf', 'password'] as const)(
      'names the live version to cancel instead when a %s account cancels the payment its speed-up replaces',
      async (kind) => {
        const { token, payment, speedUp } = await spedUpPayment(kind);
        const answer = await withSpeedUp(on, () =>
          call('POST', `${BITCOIN}/outgoing/${payment.txid}/cancel`, {}, token),
        );
        expect(answer).toEqual({
          status: 409,
          body: {
            statusCode: 409,
            code: 'PaymentSpedUp',
            message: 'PaymentSpedUp',
            userMessage: 'Another version of this payment takes its place.',
            retryable: false,
            replacedBy: speedUp.txid,
          },
        });
      },
    );

    it.each(['prf', 'password'] as const)(
      'names the speed-up in a block when a %s account submits the payment it replaced',
      async (kind) => {
        const { token, payment, speedUp } = await spedUpPayment(kind);
        // The speed-up is in a block and the payment replaced, as the sync service writes them.
        await owner.query(
          `UPDATE btc_outgoing_transaction SET status = 'confirmed', block_height = 201 WHERE txid = $1`,
          [speedUp.txid],
        );
        await owner.query(`UPDATE btc_outgoing_transaction SET status = 'replaced' WHERE txid = $1`, [payment.txid]);
        const answer = await withSpeedUp(on, () => submit(token, payment));
        expect(answer).toEqual({
          status: 409,
          body: {
            statusCode: 409,
            code: 'PaymentSpedUp',
            message: 'PaymentSpedUp',
            userMessage: 'Another version of this payment takes its place.',
            retryable: false,
            replacedBy: speedUp.txid,
          },
        });
      },
    );
  });

  // The flows that run whatever bitcoinSpeedUp says (the cancellation of the feature bitcoinCancel and the account
  // answer; the switches are in src/config/environments/<env>.ts): the cancellation's prepare and submit never read
  // the stored mempool spends of a payment, and the account answer reads
  // them and the parents of the history only while the switch is on.
  describe('the statements of the cancel flow and of the account answer', () => {
    /** The SQL statements the service runs while `work` runs (every query of a connection of the app). */
    async function statementsOf(work: () => Promise<unknown>): Promise<string[]> {
      const spy = jest.spyOn(PostgresQueryRunner.prototype, 'query');
      try {
        await work();
        return spy.mock.calls.map(([sql]) => String(sql));
      } finally {
        spy.mockRestore();
      }
    }
    // The read of the stored spends of a payment's live version (spentOnwardSql of bitcoin-send.store.ts); the chain's
    // own read of unspent outputs (`spent_by_txid IS NULL`) is not it.
    const SPENDS = '"btc_utxo" su';
    const ANCESTORS = '"unconfirmed_parents" AS "unconfirmedParents"';
    const reads = (statements: string[], fragment: string) => statements.filter((sql) => sql.includes(fragment));

    /** An unconfirmed incoming transaction at RECEIVE in the history of the account. */
    async function incomingInHistory(): Promise<void> {
      const txid = await storeOutput(30_000, '7', false);
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
           "block_time")
         VALUES ($1, $2, $3, 30000, 0, NULL, NULL)`,
        [REGTEST, RECEIVE, txid],
      );
    }

    /** A broadcast payment of a prf account; answers its session and txid. */
    async function broadcastPayment(): Promise<{ token: string; txid: string }> {
      const token = await wallet('prf');
      const payment = await call(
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
      expect((await submit(token, payment.body)).status).toBe(202);
      await broadcast(payment.body.txid);
      return { token, txid: payment.body.txid };
    }

    /** Prepares and submits the cancellation of `txid`, recording the statements of each. */
    async function cancel(token: string, txid: string): Promise<{ prepare: string[]; submit: string[] }> {
      let prepared: Answer | undefined;
      const prepare = await statementsOf(async () => {
        prepared = await call('POST', `${BITCOIN}/outgoing/${txid}/cancel`, {}, token);
      });
      expect(prepared?.status).toBe(201);
      let submitted: Answer | undefined;
      const submitStatements = await statementsOf(async () => {
        submitted = await submit(token, (prepared as Answer).body);
      });
      expect(submitted?.status).toBe(202);
      return { prepare, submit: submitStatements };
    }

    const account = (token: string) =>
      statementsOf(async () => {
        expect((await call('POST', `${BITCOIN}/account`, { addresses: [RECEIVE, CHANGE] }, token)).status).toBe(200);
      });

    it('reads no stored spend in a cancellation while bitcoinSpeedUp is on, and reads it for the account answer', async () => {
      const { token, txid } = await broadcastPayment();
      // An unconfirmed incoming transaction in the history: the account answer reads its parents for the speed-up.
      await incomingInHistory();
      const answer = await account(token);
      expect(reads(answer, SPENDS)).toHaveLength(1);
      expect(reads(answer, ANCESTORS).length).toBeGreaterThan(0);
      const { prepare, submit: submitted } = await cancel(token, txid);
      expect(prepare.length).toBeGreaterThan(0);
      expect(submitted.length).toBeGreaterThan(0);
      expect([...reads(prepare, SPENDS), ...reads(submitted, SPENDS)]).toEqual([]);
    });

    it('reads no stored spend or parent of the history while bitcoinSpeedUp is off', async () => {
      const { token, txid } = await broadcastPayment();
      await incomingInHistory();
      const features = app.get(WalletFeatures);
      const off = jest
        .spyOn(features, 'isEnabled')
        .mockImplementation((feature) => feature !== 'bitcoinSpeedUp' && feature !== 'transactionPasskeyConfirmation');
      try {
        const answer = await account(token);
        expect(answer.length).toBeGreaterThan(0);
        expect([...reads(answer, SPENDS), ...reads(answer, ANCESTORS)]).toEqual([]);
        const { prepare, submit: submitted } = await cancel(token, txid);
        expect([...reads(prepare, SPENDS), ...reads(submitted, SPENDS)]).toEqual([]);
      } finally {
        off.mockRestore();
      }
    });
  });

  it.each(['prf', 'password'] as const)(
    'speeds up an incoming transaction of a %s account by a child that pays for it',
    async (kind) => {
      const token = await wallet(kind);
      const parent = await storeOutput(30_000, '7', false);
      const child = await call(
        'POST',
        `${BITCOIN}/incoming/${parent}/speed-up`,
        { addresses: [RECEIVE], feeRateSatPerVb: 10 },
        token,
      );
      expect(child).toMatchObject({
        status: 201,
        body: { kind: 'childPaysForParent', parentTxid: parent, destination: RECEIVE, currentFee: 100 },
      });
      expect(await submit(token, child.body)).toMatchObject({
        status: 202,
        body: { txid: child.body.txid, alreadySubmitted: false },
      });
      const [row] = await owner.query(
        `SELECT parent_txid AS "parentTxid" FROM btc_outgoing_transaction WHERE txid = $1`,
        [child.body.txid],
      );
      expect(row).toEqual({ parentTxid: parent });
    },
  );

  // The route reads the parent's state, then the walk of its ancestors, in one READ COMMITTED transaction: a block the
  // chain sync commits between the two reads leaves the parent out of the walk.
  it('answers ParentConfirmed when the chain sync stores the parent in a block between the two reads', async () => {
    const token = await wallet('prf');
    const parent = await storeOutput(30_000, '7', false);
    const walk = SpendTransaction.prototype.mempoolAncestors;
    const spy = jest.spyOn(SpendTransaction.prototype, 'mempoolAncestors').mockImplementationOnce(async function (
      this: SpendTransaction,
      ...args: Parameters<SpendTransaction['mempoolAncestors']>
    ) {
      // Committed on another connection, as the chain sync writes it.
      await owner.query(
        `UPDATE btc_transaction SET status = 'confirmed', block_height = 101 WHERE blockchain = $1 AND txid = $2`,
        [REGTEST, parent],
      );
      return walk.apply(this, args);
    });
    try {
      const answer = await call(
        'POST',
        `${BITCOIN}/incoming/${parent}/speed-up`,
        { addresses: [RECEIVE], feeRateSatPerVb: 10 },
        token,
      );
      expect(answer).toMatchObject({ status: 409, body: { code: 'ParentConfirmed' } });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await owner.query(`SELECT 1 FROM bitcoin_prepared_payment WHERE parent_txid = $1`, [parent])).toEqual([]);
  });

  // A transaction answers its state only to an account that sent it or that it pays, also once it is out of date.
  it('answers an out-of-date payment as its sender’s payment, and to another account as an unknown txid', async () => {
    const { token, payment } = await spedUpPayment('prf');
    await owner.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, fee, status, synced_at,
         unconfirmed_parents)
       VALUES ($1, $2, $3, NULL, 141, 282, 'mempool', now(), false)`,
      [REGTEST, payment.txid, signedHex(payment)],
    );
    const child = () =>
      call(
        'POST',
        `${BITCOIN}/incoming/${payment.txid}/speed-up`,
        { addresses: [RECEIVE], feeRateSatPerVb: 10 },
        token,
      );
    expect(await child()).toMatchObject({ status: 409, body: { code: 'ParentIsOutgoingPayment' } });
    // The same out-of-date payment as one of another account of this service: it pays none of `addresses`.
    const other = '00000000-0000-4000-8000-0000000000d2';
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [other]);
    await owner.query(`UPDATE btc_outgoing_transaction SET wallet_account_id = $1`, [other]);
    expect(await child()).toMatchObject({ status: 404, body: { code: 'ParentNotFound' } });
  });

  it('answers the rates a miner takes the parent at now and the child at, over an unconfirmed grandparent', async () => {
    const token = await wallet('prf');
    const parent = await storeOutput(30_000, '7', false);
    // The parent's input becomes an unconfirmed grandparent that pays much: a miner takes it alone and the parent at
    // 0.5, where the sums of fees over sizes would be higher.
    const [grandparent] = parseRawTransaction(
      Buffer.from(PREVIOUS_TRANSACTIONS.get(parent) as string, 'hex'),
      MAX_PREVIOUS_TRANSACTION_BYTES,
    ).inputs.map((input) => input.txid);
    await owner.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, fee, status, synced_at,
         unconfirmed_parents)
       VALUES ($1, $2, $3, NULL, 100, 5000, 'mempool', now(), false)`,
      [REGTEST, grandparent, previousTransaction(1_000, '8', RECEIVE).toString('hex')],
    );
    const child = await call(
      'POST',
      `${BITCOIN}/incoming/${parent}/speed-up`,
      { addresses: [RECEIVE], feeRateSatPerVb: 10 },
      token,
    );
    expect(child).toMatchObject({
      status: 201,
      body: {
        kind: 'childPaysForParent',
        currentFee: 5_100,
        currentFeeRate: 0.5,
        fee: 1_100 + 1_900,
        feeRate: 10,
        packageFee: { fee: 1_900, ancestorCount: 2, ancestorVsize: 200 },
      },
    });
    // At 0.5 the parent already pays the rate as a miner takes it; at 0.6 it does not.
    for (const [rate, status] of [
      [0.5, 422],
      [0.6, 201],
    ]) {
      const answer = await call(
        'POST',
        `${BITCOIN}/incoming/${parent}/speed-up`,
        { addresses: [RECEIVE], feeRateSatPerVb: rate },
        token,
      );
      expect([rate, answer.status, answer.status === 422 ? answer.body.code : answer.body.feeRate]).toEqual([
        rate,
        status,
        status === 422 ? 'ParentFeeSufficient' : 0.6,
      ]);
    }
  });
});
