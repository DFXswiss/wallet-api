import * as btc from '@scure/btc-signer';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS, REGTEST_PARAMS, bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LnurlLookupService } from '../../src/lnurl/lnurl-lookup.service';
import { LnurlLookupStore } from '../../src/lnurl/lnurl-lookup.store';
import {
  OPEN_CRYPTO_PAY_API_INSERT,
  OPEN_CRYPTO_PAY_API_UPDATE,
  OPEN_CRYPTO_PAY_CHANNEL,
  OPEN_CRYPTO_PAY_SYNC_UPDATE,
  OpenCryptoPay1799552160000,
} from '../../src/migrations/1799552160000-OpenCryptoPay';
import {
  OPEN_CRYPTO_PAY_ID_TABLES,
  OpenCryptoPaySend1799556360000,
} from '../../src/migrations/1799556360000-OpenCryptoPaySend';
import { BITCOIN_METHOD_ID, LIGHTNING_METHOD_ID } from '../../src/open-crypto-pay/open-crypto-pay';
import { OpenCryptoPayService } from '../../src/open-crypto-pay/open-crypto-pay.service';
import { OpenCryptoPayStore } from '../../src/open-crypto-pay/open-crypto-pay.store';
import { SparkStore } from '../../src/spark/spark.store';
import { HANDOVER_EXPIRED_ERROR, OutgoingStore } from '../../src/sync/bitcoin/outgoing-store';
import { LNURL_JOBS, lnurlModule } from '../../src/sync/lnurl/lnurl-module';
import { SyncMetrics } from '../../src/sync/metrics';
import { OPEN_CRYPTO_PAY_JOBS, openCryptoPayModule } from '../../src/sync/open-crypto-pay/open-crypto-pay-module';
import type { SyncContext } from '../../src/sync/sync-app';
import { isolatedConfig, p2wpkh, privateKey, walletCodeAsync } from '../bitcoin-fixtures';
import { PREVIOUS_TRANSACTIONS, spendableUtxo } from '../bitcoin-service.fixtures';
import { LINK, NOW, SATS, dfxInvoice, ocpPayRequest } from '../lnurl/lnurl.fixtures';
import { pollUntil } from '../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { featuresWith } from '../wallet-features.fixtures';
import { PROVIDER_ADDRESS, offer } from './open-crypto-pay.fixtures';

// OpenCryptoPay on a real Postgres database, with the roles of the two services: the endpoints' service, the outbox and
// the jobs of the sync service together, and a provider of the test. Needs SYNC_TEST_DATABASE_URL.

const BLOCKCHAIN = 'Bitcoin';
const PRF = '00000000-0000-4000-8000-0000000000e1';
const PASSWORD = '00000000-0000-4000-8000-0000000000e2';
/** The seeds of the test keys of each account's receive and change address, and the outputs it owns. */
const WALLETS = {
  [PRF]: { receive: 1, change: 2, outputs: ['1', '2'] },
  [PASSWORD]: { receive: 5, change: 6, outputs: ['3', '4'] },
};
const PROVIDER_PAYMENT = 'plp_3Hf72Kd0Za';
const SWITCHES = { lnurl: false, openCryptoPay: true };

async function asRole(role: string): Promise<DataSource> {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  const source = new DataSource({ type: 'postgres', url: url.toString() });
  await source.initialize();
  return source;
}

async function tryAs(source: DataSource, role: string | null, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    if (role) {
      await runner.query(`SET LOCAL ROLE "${role}"`);
    }
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The values that differ only because two accounts made them: ids, times and transactions. */
function comparable(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/[0-9a-f]{64}/g, '<txid>')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<time>'),
  );
}

type Prepared = { prepareId: string; txid: string; psbt: string; inputs: { txid: string; address: string }[] };

describe('OpenCryptoPay payments (Postgres)', () => {
  let owner: DataSource;
  let api: DataSource;
  let service: OpenCryptoPayService;
  let bitcoin: BitcoinSendService;
  let store: OpenCryptoPayStore;
  let outbox: OutgoingStore;
  let listener: Client;
  const sync = syncDatabase();
  const notifications: string[] = [];
  /** The transactions the provider got, and what it answers; each test sets its own. */
  let received: string[];
  let provider: { uri: string; quote: Record<string, unknown>; take: (hex: string) => Response | Promise<Response> };

  const receiveOf = (account: string) => p2wpkh(WALLETS[account].receive, MAINNET_PARAMS);
  const changeOf = (account: string) => p2wpkh(WALLETS[account].change, MAINNET_PARAMS);
  const txidOf = (hex: string) => btc.Transaction.fromRaw(new Uint8Array(Buffer.from(hex, 'hex'))).id;

  beforeAll(async () => {
    owner = await freshSchema();
    api = await asRole(API_ROLE);
    store = new OpenCryptoPayStore(api);
    bitcoin = new BitcoinSendService(
      isolatedConfig({ ENVIRONMENT: 'prd' }),
      new BitcoinSendStore(api),
      featuresWith({ transactionPasskeyConfirmation: false }),
    );
    service = new OpenCryptoPayService(
      store,
      new LnurlLookupStore(api),
      bitcoin,
      LnurlHostList.forEnvironment('prd', undefined),
      { isEffective: (network) => network !== 'BitcoinRegtest', assertServed: () => undefined },
    );
    outbox = new OutgoingStore(sync, BLOCKCHAIN);
    listener = new Client({ connectionString: testDatabaseUrl() });
    await listener.connect();
    listener.on('notification', (message) => notifications.push(message.payload as string));
    await listener.query(`LISTEN ${OPEN_CRYPTO_PAY_CHANNEL}`);
  }, 60_000);

  afterAll(async () => {
    await listener?.end();
    await api?.destroy();
    await sync.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'btc_outgoing_transaction',
      'bitcoin_prepared_payment',
      'spark_send_request',
      'open_crypto_pay_payment',
      'lnurl_lookup',
      'btc_utxo',
      'btc_transaction',
      'btc_address_request',
      'btc_address_owner',
      'btc_watched_address',
      'btc_chain_tip',
      'btc_fee_estimate',
      'wallet_account',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`INSERT INTO wallet_account (id, seed_protection) VALUES ($1, 'prf'), ($2, 'password')`, [
      PRF,
      PASSWORD,
    ]);
    await owner.query(
      `INSERT INTO btc_chain_tip (blockchain, height, hash, node_height, synced_at) VALUES ($1, 200, $2, 200, now())`,
      [BLOCKCHAIN, '00'.repeat(32)],
    );
    await owner.query(
      `INSERT INTO btc_fee_estimate (blockchain, estimates, synced_at)
       VALUES ($1, '{"1": 3, "6": 2, "144": 1}', now())`,
      [BLOCKCHAIN],
    );
    await storeWallet(PRF);
    await storeWallet(PASSWORD);
    notifications.length = 0;
    received = [];
    provider = {
      uri: `bitcoin:${PROVIDER_ADDRESS}?amount=0.00005742`,
      quote: { id: 'plq_1', payment: PROVIDER_PAYMENT, expiration: new Date(Date.now() + 300_000).toISOString() },
      take: (hex) => json({ txId: txidOf(hex) }),
    };
  });

  /** What the sync service synced for an account: its two addresses and its confirmed outputs of 100,000 sats. */
  async function storeWallet(account: string): Promise<void> {
    const network = bitcoinNetwork(BLOCKCHAIN) as NonNullable<ReturnType<typeof bitcoinNetwork>>;
    const addresses = [receiveOf(account), changeOf(account)];
    await owner.query(
      `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
       SELECT $1, address, $2, 'synced', now(), 200 FROM unnest($3::text[]) AS address`,
      [BLOCKCHAIN, account, addresses],
    );
    await owner.query(
      `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
       SELECT $1, $2, address, now() - interval '1 hour' FROM unnest($3::text[]) AS address`,
      [BLOCKCHAIN, account, addresses],
    );
    for (const byte of WALLETS[account].outputs) {
      // The script of a key is the same on every network, so the fixture's previous transaction fits a mainnet address.
      const utxo = spendableUtxo(100_000, byte, p2wpkh(WALLETS[account].receive, REGTEST_PARAMS));
      const raw = PREVIOUS_TRANSACTIONS.get(utxo.txid) as string;
      await owner.query(
        `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, status, synced_at)
         VALUES ($1, $2, $3, 100, $4, 'confirmed', now())`,
        [BLOCKCHAIN, utxo.txid, raw, raw.length / 2],
      );
      await owner.query(
        `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, block_height, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, 100, now())`,
        [
          BLOCKCHAIN,
          utxo.txid,
          utxo.vout,
          receiveOf(account),
          utxo.value,
          Buffer.from(decodeWalletAddress(network, receiveOf(account)).script).toString('hex'),
        ],
      );
    }
  }

  /** Runs one job of the sync service against the provider of the test. */
  async function run(name: string): Promise<void> {
    const context: SyncContext = {
      env: {},
      config: {
        environment: 'prd',
        databaseUrl: testDatabaseUrl(),
        health: { host: '127.0.0.1', port: 0 },
        staleAfterMs: 1,
      },
      db: sync,
      metrics: new SyncMetrics(),
      log: new MemoryLogger(),
      trigger: () => undefined,
    };
    const fetch = async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.includes('/lnurlp/tx/')) {
        const hex = searchParams.get('hex') as string;
        received.push(hex);
        return provider.take(hex);
      }
      if (searchParams.has('amount')) {
        return json({ pr: dfxInvoice() });
      }
      return pathname.includes('/lnurlp/cb/')
        ? json({ expiryDate: provider.quote.expiration, blockchain: 'Bitcoin', uri: provider.uri })
        : json(ocpPayRequest({ quote: provider.quote }));
    };
    const modules = [
      await openCryptoPayModule({ enabled: () => true, fetch })(context),
      // The invoice of the fixtures is valid at NOW.
      await lnurlModule({ switches: () => SWITCHES, fetch, now: () => NOW })(context),
    ];
    const jobs = modules.flatMap((module) => module.jobs);
    await jobs.find((job) => job.name === name)?.run();
  }

  const statusOf = async (account: string, id: string) => (await service.payment(account, id)).status;

  /** A payment of the link whose Bitcoin way is chosen and activated. */
  async function activated(account: string): Promise<string> {
    const { id } = await service.create(account, LINK);
    await run(OPEN_CRYPTO_PAY_JOBS.payments);
    await service.select(account, id, BITCOIN_METHOD_ID);
    await run(OPEN_CRYPTO_PAY_JOBS.payments);
    return id;
  }

  const prepareBody = (account: string) => ({
    addresses: [receiveOf(account), changeOf(account)],
    changeAddress: changeOf(account),
    feeRateSatPerVb: 2,
  });

  function signed(account: string, prepared: Prepared) {
    const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    prepared.inputs.forEach((_, index) => tx.signIdx(privateKey(WALLETS[account].receive), index));
    tx.finalize();
    return { prepareId: prepared.prepareId, transactionHex: Buffer.from(tx.extract()).toString('hex') };
  }

  /** A payment that is signed and stored, not handed over yet. */
  async function submitted(account: string) {
    const id = await activated(account);
    const prepared = await service.prepare(account, id, prepareBody(account));
    await service.submit(account, id, signed(account, prepared));
    return { id, prepared };
  }

  /** An ordinary Bitcoin payment of the account, as `POST /v1/wallet/bitcoin/Bitcoin/prepare` prepares it. */
  const ordinary = (account: string) =>
    bitcoin.prepare(account, BLOCKCHAIN, {
      ...prepareBody(account),
      destination: p2wpkh(9, MAINNET_PARAMS),
      amount: '40000',
    });

  /** The broadcaster of this service: what it takes to send, if anything. */
  async function broadcaster(): Promise<string | undefined> {
    return (await outbox.sendNext(async () => ({ kind: 'broadcast', nextAttemptMs: 600_000 })))?.txid;
  }

  const outgoingOf = (id: string) =>
    owner.query(
      `SELECT "txid", "status", "last_error" AS "error", "attempts", "handover_until" IS NOT NULL AS "handover"
       FROM btc_outgoing_transaction WHERE open_crypto_pay_id = $1 ORDER BY created_at`,
      [id],
    );

  describe('the table and its grants', () => {
    it('lets each side write only its own columns', async () => {
      const [{ id }] = await owner.query(
        `INSERT INTO open_crypto_pay_payment (wallet_account_id, link) VALUES ($1, $2) RETURNING id`,
        [PRF, LINK],
      );
      const own = (columns: readonly string[]) => columns.map((column) => `"${column}" = "${column}"`).join(', ');
      const checks: [string, string, string][] = [
        [API_ROLE, 'SELECT * FROM open_crypto_pay_payment', 'ok'],
        [
          API_ROLE,
          `INSERT INTO open_crypto_pay_payment (${OPEN_CRYPTO_PAY_API_INSERT.join(', ')}) VALUES ('${PRF}', 'x', '{}')`,
          'ok',
        ],
        [API_ROLE, `UPDATE open_crypto_pay_payment SET ${own(OPEN_CRYPTO_PAY_API_UPDATE)} WHERE id = '${id}'`, 'ok'],
        ...['link', 'offer', 'offer_status', 'activation', 'activation_method'].map(
          (column): [string, string, string] => [
            API_ROLE,
            `UPDATE open_crypto_pay_payment SET ${own([column])}`,
            'permission denied',
          ],
        ),
        [API_ROLE, 'DELETE FROM open_crypto_pay_payment', 'permission denied'],
        [API_ROLE, 'UPDATE btc_outgoing_transaction SET handover_sent_at = now()', 'permission denied'],
        [API_ROLE, 'UPDATE btc_outgoing_transaction SET handover_until = NULL', 'permission denied'],
        [SYNC_ROLE, 'SELECT * FROM open_crypto_pay_payment', 'ok'],
        [SYNC_ROLE, `UPDATE open_crypto_pay_payment SET ${own(OPEN_CRYPTO_PAY_SYNC_UPDATE)}`, 'ok'],
        ...['link', 'selected_method', 'lookup_id', 'wallet_account_id'].map((column): [string, string, string] => [
          SYNC_ROLE,
          `UPDATE open_crypto_pay_payment SET ${own([column])}`,
          'permission denied',
        ]),
        [
          SYNC_ROLE,
          `INSERT INTO open_crypto_pay_payment (wallet_account_id, link) VALUES ('${PRF}', 'x')`,
          'permission denied',
        ],
        [SYNC_ROLE, 'DELETE FROM open_crypto_pay_payment', 'ok'],
        [SYNC_ROLE, 'UPDATE btc_outgoing_transaction SET handover_sent_at = handover_sent_at', 'ok'],
        [SYNC_ROLE, 'UPDATE btc_outgoing_transaction SET handover_until = NULL', 'permission denied'],
      ];
      for (const [role, sql, expected] of checks) {
        expect({ role, sql, result: await tryAs(owner, role, sql) }).toEqual({
          role,
          sql,
          result: expected === 'ok' ? 'ok' : expect.stringContaining(expected),
        });
      }
    });

    it('keeps a row whole', async () => {
      const insert = (columns: string, values: string) =>
        `INSERT INTO open_crypto_pay_payment (wallet_account_id, link${columns}) VALUES ('${PRF}', 'x'${values})`;
      const offered = ", 'offered', '{}', now()";
      const offeredColumns = ', offer_status, offer, resolved_at';
      for (const bad of [
        `INSERT INTO open_crypto_pay_payment (wallet_account_id, link) VALUES ('${PRF}', '')`,
        `INSERT INTO open_crypto_pay_payment (wallet_account_id, link) VALUES ('${PRF}', repeat('a', 2049))`,
        insert(', offer_status', ", 'paid'"),
        insert(', resolved_at', ', now()'),
        insert(', offer_status, resolved_at', ", 'offered', now()"),
        insert(', offer_status, resolved_at', ", 'failed', now()"),
        insert(', offer_status, offer', ", 'offered', '{}'"),
        insert(`${offeredColumns}, offer_error`, `${offered}, 'expired'`),
        insert(', selected_method, selected_at', ", 'Bitcoin:BTC', now()"),
        insert(`${offeredColumns}, selected_method`, `${offered}, 'Bitcoin:BTC'`),
        insert(`${offeredColumns}, lookup_id`, `${offered}, gen_random_uuid()`),
        insert(`${offeredColumns}, activation`, `${offered}, '{}'`),
        insert(`${offeredColumns}, activation_method, activated_at`, `${offered}, 'Bitcoin:BTC', now()`),
        insert(
          `${offeredColumns}, activation_method, activated_at, activation, activation_error`,
          `${offered}, 'Bitcoin:BTC', now(), '{}', 'refused'`,
        ),
      ]) {
        expect({ bad, result: await tryAs(owner, null, bad) }).toEqual({
          bad,
          result: expect.stringContaining('violates check constraint'),
        });
      }
      for (const good of [
        insert(', offer_status, offer_error, resolved_at', ", 'failed', 'expired', now()"),
        insert(
          `${offeredColumns}, selected_method, selected_at, activation_method, activated_at, activation`,
          `${offered}, 'Bitcoin:BTC', now(), 'Bitcoin:BTC', now(), '{}'`,
        ),
      ]) {
        expect(await tryAs(owner, null, good)).toBe('ok');
      }
    });
  });

  describe('the store of the endpoints', () => {
    it('writes payments up to the cap of the account, wakes the sync service and answers only the account', async () => {
      const first = (await store.create(PRF, LINK, null, 2)) as string;
      expect(await store.create(PRF, LINK, null, 2)).toBeDefined();
      expect(await store.create(PRF, LINK, null, 2)).toBeUndefined();
      expect(await store.create(PASSWORD, LINK, null, 2)).toBeDefined();
      await pollUntil(() => notifications.length >= 3, 10);
      expect(notifications).toHaveLength(3);
      expect(notifications[0]).toBe(first);
      expect(await store.payment(PRF, first)).toMatchObject({ id: first, link: LINK, offerStatus: 'pending' });
      expect(await store.payment(PASSWORD, first)).toBeUndefined();
    });

    it('keeps the cap when many payments of one account are opened at the same time', async () => {
      const results = await Promise.all(Array.from({ length: 8 }, () => store.create(PRF, LINK, null, 3)));
      expect(results.filter(Boolean)).toHaveLength(3);
    });

    it('records a choice only when the payment is as it was read', async () => {
      const id = (await store.create(PRF, LINK, null, 2)) as string;
      expect(await store.select(PRF, id, null, BITCOIN_METHOD_ID, null)).toBe(false);
      await owner.query(
        `UPDATE open_crypto_pay_payment SET offer_status = 'offered', offer = $2, resolved_at = now() WHERE id = $1`,
        [id, JSON.stringify(offer())],
      );
      expect(await store.select(PASSWORD, id, null, BITCOIN_METHOD_ID, null)).toBe(false);
      const both = await Promise.all([
        store.select(PRF, id, null, BITCOIN_METHOD_ID, null),
        store.select(PRF, id, null, LIGHTNING_METHOD_ID, '00000000-0000-4000-8000-00000000d002'),
      ]);
      expect(both.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('a Bitcoin payment from the scan to the block', () => {
    it('is the same for an account with seedProtection password as for one with prf', async () => {
      const answers: Record<string, unknown[]> = {};
      for (const account of [PRF, PASSWORD]) {
        const created = await service.create(account, LINK);
        const { id } = created;
        const steps: unknown[] = [created];
        const step = async () => steps.push(await service.payment(account, id));
        await run(OPEN_CRYPTO_PAY_JOBS.payments);
        await step();
        steps.push(await service.select(account, id, BITCOIN_METHOD_ID));
        await run(OPEN_CRYPTO_PAY_JOBS.payments);
        await step();
        const prepared = await service.prepare(account, id, prepareBody(account));
        expect(prepared).toMatchObject({ paymentId: id, destination: PROVIDER_ADDRESS, amount: SATS });
        const body = signed(account, prepared);
        steps.push(await service.submit(account, id, body));
        await step();
        // This service never broadcasts it: not before the provider has it, and not after.
        expect(await broadcaster()).toBeUndefined();
        await run(OPEN_CRYPTO_PAY_JOBS.handovers);
        expect(received.splice(0)).toEqual([body.transactionHex]);
        await step();
        await owner.query(`UPDATE btc_outgoing_transaction SET next_attempt_at = now() - interval '1 day'`);
        expect(await broadcaster()).toBeUndefined();
        await run(OPEN_CRYPTO_PAY_JOBS.handovers);
        expect(received).toEqual([]);
        // The chain sync finds it in a block.
        await owner.query(
          `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, block_time, vsize, status, synced_at)
           VALUES ($1, $2, $3, 201, now(), 141, 'confirmed', now())`,
          [BLOCKCHAIN, prepared.txid, body.transactionHex],
        );
        await outbox.followChain(600_000);
        await step();
        steps.push(await service.submit(account, id, { prepareId: prepared.prepareId }));
        answers[account] = steps;
      }
      expect(comparable(answers[PASSWORD])).toEqual(comparable(answers[PRF]));
      expect((answers[PRF] as { status: string }[]).map(({ status }) => status)).toEqual([
        'resolving',
        'offered',
        'selecting',
        'ready',
        'queued',
        'submitted',
        'accepted',
        'confirmed',
        'confirmed',
      ]);
    });
  });

  describe('paying twice', () => {
    it('answers a repeated submit from the stored transaction and hands it over once', async () => {
      const id = await activated(PRF);
      const prepared = await service.prepare(PRF, id, prepareBody(PRF));
      const body = signed(PRF, prepared);
      const answers = await Promise.all([service.submit(PRF, id, body), service.submit(PRF, id, body)]);
      expect(answers.map(({ alreadySubmitted }) => alreadySubmitted).sort()).toEqual([false, true]);
      expect(await outgoingOf(id)).toHaveLength(1);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(received).toHaveLength(1);
    });

    it('refuses another payment of the same link while the outcome is not known, and of the same payment after it', async () => {
      const { id } = await submitted(PRF);
      const refused = { status: 409, code: 'OpenCryptoPayUnresolved' };
      expect(await walletCodeAsync(() => service.renew(PRF, id))).toEqual(refused);
      expect(await walletCodeAsync(() => service.select(PRF, id, LIGHTNING_METHOD_ID))).toEqual(refused);
      expect(await walletCodeAsync(() => service.prepare(PRF, id, prepareBody(PRF)))).toEqual(refused);
      // The same link scanned again: a new quote, also one of another payment of the provider.
      provider.quote = { ...provider.quote, id: 'plq_2', payment: 'plp_other' };
      const again = await activated(PRF);
      expect(await walletCodeAsync(() => service.prepare(PRF, again, prepareBody(PRF)))).toEqual(refused);

      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(await statusOf(PRF, id)).toBe('accepted');
      // Now a new payment of a link that takes several is a purchase of its own, the same payment is not.
      await service.prepare(PRF, again, prepareBody(PRF));
      provider.quote = { ...provider.quote, id: 'plq_3', payment: PROVIDER_PAYMENT };
      const same = await activated(PRF);
      expect(await walletCodeAsync(() => service.prepare(PRF, same, prepareBody(PRF)))).toEqual(refused);
      // Another account pays its own way.
      const other = await activated(PASSWORD);
      expect(await service.prepare(PASSWORD, other, prepareBody(PASSWORD))).toMatchObject({ amount: SATS });
    });

    /** A Spark send of the link, as the device made it from the lookup. */
    async function sparkSend(status: string, invoice = 'lnbc1'): Promise<{ id: string; offer: never }> {
      const lnurl = {
        kind: 'openCryptoPay',
        link: LINK,
        quote: { id: 'plq_9', paymentId: PROVIDER_PAYMENT },
      };
      const [{ id }] = await owner.query(
        `INSERT INTO spark_send_request (wallet_account_id, destination, amount_sats, status, package, amount_sat, fee_sat,
           prepared_at, expires_at, lnurl_lookup_id, lnurl_offer)
         VALUES ($1, $5, $2, $3, '{}', $2, 0, now(), now() + interval '1 hour', gen_random_uuid(), $4)
         RETURNING id`,
        [PRF, SATS, status, JSON.stringify(lnurl), invoice],
      );
      return { id, offer: lnurl as never };
    }

    /** The payment of a Spark send, as the sync service stores it. */
    async function sparkPayment(send: string, status: string): Promise<void> {
      await owner.query(
        `INSERT INTO spark_payment (wallet_account_id, id, direction, method, status, amount_sats, paid_at)
         VALUES ($1, 'spark-payment', 'send', 'lightning', $2, $3, now())
         ON CONFLICT (wallet_account_id, id) DO UPDATE SET status = excluded.status`,
        [PRF, status, SATS],
      );
      await owner.query(`UPDATE spark_send_request SET payment_id = 'spark-payment' WHERE id = $1`, [send]);
    }

    it('refuses the signature of a Lightning payment once the same payment is paid with Bitcoin', async () => {
      const spark = new SparkStore(api);
      const send = await sparkSend('prepared');
      await submitted(PRF);
      expect(await walletCodeAsync(() => spark.signSend(PRF, send.id, {}, false, send.offer))).toEqual({
        status: 409,
        code: 'OpenCryptoPayUnresolved',
      });
      expect(await owner.query('SELECT status, signature FROM spark_send_request')).toEqual([
        { status: 'prepared', signature: null },
      ]);
    });

    it('signs one of two invoices of the same payment, also when both are signed at the same time', async () => {
      const spark = new SparkStore(api);
      const refused = { status: 409, code: 'OpenCryptoPayUnresolved' };
      const sends = [await sparkSend('prepared', 'lnbc1'), await sparkSend('prepared', 'lnbc2')];
      const results = await Promise.allSettled(
        sends.map((send) => spark.signSend(PRF, send.id, {}, false, send.offer)),
      );
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      const signedOnes = await owner.query(`SELECT id FROM spark_send_request WHERE status = 'signed'`);
      expect(signedOnes).toHaveLength(1);
      const winner = sends.find((send) => send.id === signedOnes[0].id) as (typeof sends)[number];
      const loser = sends.find((send) => send !== winner) as (typeof sends)[number];
      expect(await walletCodeAsync(() => spark.signSend(PRF, loser.id, {}, false, loser.offer))).toEqual(refused);
      // A repeat for the signed one is no second payment: it changes nothing, as for every other send.
      expect(await spark.signSend(PRF, winner.id, {}, false, winner.offer)).toBe(false);
      // Nor is a third invoice of the payment taken, until the first one came back.
      const request = {
        destination: 'lnbc3',
        amountSats: SATS,
        clientRequestId: null,
        fiat: null,
        lnurl: { lookupId: '00000000-0000-4000-8000-00000000d002', offer: winner.offer },
      };
      expect(await walletCodeAsync(() => spark.createSend(PRF, request, 5))).toEqual(refused);
      expect(await owner.query('SELECT count(*)::int AS n FROM spark_send_request')).toEqual([{ n: 2 }]);
      await owner.query(`UPDATE spark_send_request SET status = 'published' WHERE id = $1`, [winner.id]);
      await sparkPayment(winner.id, 'failed');
      expect(await spark.signSend(PRF, loser.id, {}, false, loser.offer)).toBe(true);
    });

    it('refuses the Bitcoin payment once a Lightning payment of it is signed or went through', async () => {
      const id = await activated(PRF);
      const prepared = await service.prepare(PRF, id, prepareBody(PRF));
      const { id: send } = await sparkSend('prepared');
      const refuses = async () =>
        expect(await walletCodeAsync(() => service.submit(PRF, id, signed(PRF, prepared)))).toEqual({
          status: 409,
          code: 'OpenCryptoPayUnresolved',
        });
      for (const status of ['unknown', 'published']) {
        await owner.query('UPDATE spark_send_request SET status = $2 WHERE id = $1', [send, status]);
        await refuses();
      }
      await sparkPayment(send, 'pending');
      await refuses();
      await sparkPayment(send, 'completed');
      await refuses();
      expect(await outgoingOf(id)).toEqual([]);
      // The operators took it, but it came back: nothing was paid.
      await sparkPayment(send, 'failed');
      expect(await service.submit(PRF, id, signed(PRF, prepared))).toMatchObject({ status: 'queued' });
    });

    /** Refuses the same payment of the provider both ways, however long ago `age` puts the one that was paid. */
    async function refusedForGood(
      again: string,
      send: { id: string; offer: never },
      age: (interval: string) => Promise<unknown>,
    ): Promise<void> {
      const refused = { status: 409, code: 'OpenCryptoPayUnresolved' };
      const spark = new SparkStore(api);
      for (const interval of ['0 minutes', '61 minutes', '3 days', '400 days']) {
        await age(interval);
        expect(await walletCodeAsync(() => service.prepare(PRF, again, prepareBody(PRF)))).toEqual(refused);
        expect(await walletCodeAsync(() => spark.signSend(PRF, send.id, {}, false, send.offer))).toEqual(refused);
      }
    }

    // The merchant's completion status can keep a paid payment open: the provider then offers it again with a new quote.
    it('never takes a payment of the provider again that was paid with Bitcoin, however long ago', async () => {
      const { id, prepared } = await submitted(PRF);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      const again = await activated(PRF);
      const send = await sparkSend('prepared');
      const age = (interval: string) =>
        owner.query('UPDATE btc_outgoing_transaction SET updated_at = now() - $1::interval', [interval]);
      expect(await statusOf(PRF, id)).toBe('accepted');
      await refusedForGood(again, send, age);
      await inBlock(prepared.txid, 201);
      await outbox.followChain(600_000);
      expect(await statusOf(PRF, id)).toBe('confirmed');
      await refusedForGood(again, send, age);
    });

    it('never takes a payment of the provider again that was paid with Lightning, however long ago', async () => {
      const again = await activated(PRF);
      const paid = await sparkSend('prepared', 'lnbc1');
      const send = await sparkSend('prepared', 'lnbc2');
      await owner.query(`UPDATE spark_send_request SET status = 'published' WHERE id = $1`, [paid.id]);
      await sparkPayment(paid.id, 'completed');
      await refusedForGood(again, send, async (interval) => {
        await owner.query('UPDATE spark_send_request SET updated_at = now() - $1::interval', [interval]);
        await owner.query('UPDATE spark_payment SET updated_at = now() - $1::interval', [interval]);
      });
    });

    /** A payment of the link that is read, and no way of paying chosen yet. */
    async function opened(account = PRF): Promise<string> {
      const { id } = await service.create(account, LINK);
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      return id;
    }

    /** Chooses Lightning for the payment and has the sync service read its lookup, whose id it answers. */
    async function chooseLightning(id: string, account = PRF): Promise<string> {
      const { lightning } = await service.select(account, id, LIGHTNING_METHOD_ID);
      await run(LNURL_JOBS.lookups);
      return lightning.lookupId;
    }

    /** Renews the lookup as the route does and has the sync service read the new one, whose id it answers. */
    async function renewLookup(lookupId: string, account = PRF): Promise<string> {
      const lookups = new LnurlLookupService(
        new LnurlLookupStore(api),
        LnurlHostList.forEnvironment('prd', undefined),
        SWITCHES,
      );
      const { id } = await lookups.renew(account, lookupId);
      expect(id).not.toBe(lookupId);
      await run(LNURL_JOBS.lookups);
      return id;
    }

    /** A prepared Spark send of the lookup, stored by the endpoints with the payment the lookup names. */
    async function sendOfLookup(lookupId: string, account = PRF, invoice = 'lnbc1') {
      const spark = new SparkStore(api);
      const lookup = await spark.lnurlLookup(account, lookupId);
      const offer = { kind: 'openCryptoPay', link: LINK, quote: { id: 'plq_9', paymentId: PROVIDER_PAYMENT } } as never;
      const created = await spark.createSend(
        account,
        {
          destination: invoice,
          amountSats: SATS,
          clientRequestId: null,
          fiat: null,
          lnurl: { lookupId, offer, openCryptoPayId: lookup?.openCryptoPayId },
        },
        20,
      );
      const id = created?.row.id as string;
      await owner.query(
        `UPDATE spark_send_request SET status = 'prepared', package = '{}', amount_sat = $2, fee_sat = 0,
           prepared_at = now(), expires_at = now() + interval '1 hour' WHERE id = $1`,
        [id, SATS],
      );
      return { id, offer };
    }

    // Two payments of one payment of the provider: the send belongs to the one whose lookup it was made from, in either
    // order, and also when Lightning is chosen for the other one after the send was made and before it is signed.
    it.each([
      ['earlier', 0],
      ['later', 1],
    ])('shows a send of a renewed lookup only on its payment, the %s of two', async (_case, index) => {
      const spark = new SparkStore(api);
      const both = [await opened(), await opened()];
      const paid = both[index];
      const other = both[1 - index];
      const lookupId = await chooseLightning(paid);
      // Also a renewal of a renewal.
      const renewed = await renewLookup(await renewLookup(lookupId));
      const send = await sendOfLookup(renewed);
      const otherLookup = await chooseLightning(other);
      const unchosen = await activated(PRF);
      expect(await service.payment(PRF, paid)).toMatchObject({ status: 'ready', lightning: { lookupId } });

      const others = async () => {
        expect(await service.payment(PRF, other)).toMatchObject({
          status: 'ready',
          lightning: { lookupId: otherLookup },
        });
        expect(await service.payment(PRF, unchosen)).toMatchObject({ status: 'ready', lightning: null });
      };
      expect(await spark.signSend(PRF, send.id, {}, false, send.offer)).toBe(true);
      const lightning = { lookupId: renewed };
      expect(await service.payment(PRF, paid)).toMatchObject({ status: 'submitted', lightning });
      await others();
      expect(await walletCodeAsync(() => service.select(PRF, paid, BITCOIN_METHOD_ID))).toEqual({
        status: 409,
        code: 'OpenCryptoPayUnresolved',
      });
      await owner.query(`UPDATE spark_send_request SET status = 'published' WHERE id = $1`, [send.id]);
      await sparkPayment(send.id, 'completed');
      expect(await service.payment(PRF, paid)).toMatchObject({ status: 'confirmed', lightning });
      await others();
      // The other one shows no payment of its own, and still cannot be paid a second time.
      expect(await walletCodeAsync(() => sendOfLookup(otherLookup, PRF, 'lnbc2'))).toEqual({
        status: 409,
        code: 'OpenCryptoPayUnresolved',
      });
      const later = await opened();
      await chooseLightning(later);
      expect(await statusOf(PRF, later)).toBe('ready');
    });

    /** Leaves a row as an instance of the version before the migration writes it during a rollout: it names no payment. */
    const writtenByPrevious = (table: (typeof OPEN_CRYPTO_PAY_ID_TABLES)[number], id: string) =>
      owner.query(`UPDATE "${table}" SET open_crypto_pay_id = NULL WHERE id = $1`, [id]);

    const paymentNamedBy = async (table: (typeof OPEN_CRYPTO_PAY_ID_TABLES)[number], id: string) =>
      (await owner.query(`SELECT open_crypto_pay_id AS payment FROM "${table}" WHERE id = $1`, [id]))[0].payment;

    // Both versions write while a rollout runs; the renewal is always of this one. Two payments of one payment of the
    // provider, so a send that counted for the wrong one, or for both, shows.
    it.each(
      [{ previous: ['choice'] }, { previous: ['send'] }, { previous: ['choice', 'send'] }].flatMap(({ previous }) => [
        { previous, paidOne: 'earlier', index: 0 },
        { previous, paidOne: 'later', index: 1 },
      ]),
    )(
      'shows a send on its payment after a rollout wrote $previous with the previous version, the $paidOne of two',
      async ({ previous, index }) => {
        const spark = new SparkStore(api);
        const both = [await opened(), await opened()];
        const paid = both[index];
        const other = both[1 - index];
        const lookupId = await chooseLightning(paid);
        if (previous.includes('choice')) {
          await writtenByPrevious('lnurl_lookup', lookupId);
        }
        const otherLookup = await chooseLightning(other);
        const renewed = await renewLookup(lookupId);
        expect(await paymentNamedBy('lnurl_lookup', renewed)).toBe(paid);
        const send = await sendOfLookup(renewed);
        if (previous.includes('send')) {
          await writtenByPrevious('spark_send_request', send.id);
        }

        const shows = async (status: string) => {
          expect(await service.payment(PRF, paid)).toMatchObject({ status, lightning: { lookupId: renewed } });
          expect(await service.payment(PRF, other)).toMatchObject({
            status: 'ready',
            lightning: { lookupId: otherLookup },
          });
        };
        expect(await spark.signSend(PRF, send.id, {}, false, send.offer)).toBe(true);
        await shows('submitted');
        await owner.query(`UPDATE spark_send_request SET status = 'published' WHERE id = $1`, [send.id]);
        await sparkPayment(send.id, 'completed');
        await shows('confirmed');
      },
    );

    it('gives a lookup and a send nothing names to no payment, nor to one of another account', async () => {
      const spark = new SparkStore(api);
      const lookups = new LnurlLookupStore(api);
      const id = await opened();
      const lookupId = await chooseLightning(id);
      await writtenByPrevious('lnurl_lookup', lookupId);
      expect(await lookups.paymentOfLookup(PRF, lookupId)).toBe(id);
      expect(await lookups.paymentOfLookup(PASSWORD, lookupId)).toBeUndefined();

      // The previous version renewed the lookup: no row says what it is a renewal of.
      const renewed = await renewLookup(lookupId);
      await writtenByPrevious('lnurl_lookup', renewed);
      const again = await renewLookup(renewed);
      expect(await paymentNamedBy('lnurl_lookup', again)).toBeNull();
      const send = await sendOfLookup(again);
      expect(await spark.signSend(PRF, send.id, {}, false, send.offer)).toBe(true);
      expect(await statusOf(PRF, id)).toBe('ready');
      // The guard does not need the payment: the account pays the provider's payment once.
      expect(await walletCodeAsync(() => sendOfLookup(lookupId, PRF, 'lnbc2'))).toEqual({
        status: 409,
        code: 'OpenCryptoPayUnresolved',
      });

      // A send of another account that names the lookup of this one counts for neither account's payment.
      const foreign = await opened(PASSWORD);
      const foreignSend = await sendOfLookup(await chooseLightning(foreign, PASSWORD), PASSWORD, 'lnbc3');
      await writtenByPrevious('spark_send_request', foreignSend.id);
      await owner.query('UPDATE spark_send_request SET lnurl_lookup_id = $2 WHERE id = $1', [foreignSend.id, lookupId]);
      expect(await spark.signSend(PASSWORD, foreignSend.id, {}, false, foreignSend.offer)).toBe(true);
      expect([await statusOf(PRF, id), await statusOf(PASSWORD, foreign)]).toEqual(['ready', 'ready']);
    });

    it('names the payment of the lookups and sends stored before the migration only where it is certain', async () => {
      const spark = new SparkStore(api);
      // One payment: its lookup, a renewal, and a send of each.
      const single = await opened();
      const direct = await chooseLightning(single);
      const renewed = await renewLookup(direct);
      const sends = [await sendOfLookup(direct, PRF, 'lnbc1'), await sendOfLookup(renewed, PRF, 'lnbc2')];
      // A scan of the same link that belongs to no payment.
      const scanned = await new LnurlLookupStore(api).create(
        PRF,
        { kind: 'lnurlPay', target: LINK, address: null, amountSats: null, seenAmountSats: null },
        20,
      );
      // Another account with two payments, either of which can be the origin of the renewal.
      const twins = [await opened(PASSWORD), await opened(PASSWORD)];
      const [first, second] = [await chooseLightning(twins[0], PASSWORD), await chooseLightning(twins[1], PASSWORD)];
      const unclear = await renewLookup(first, PASSWORD);
      const unclearSend = await sendOfLookup(unclear, PASSWORD, 'lnbc3');

      const runner = owner.createQueryRunner();
      try {
        const migration = new OpenCryptoPaySend1799556360000();
        await runner.startTransaction();
        await migration.down(runner);
        await migration.up(runner);
        await runner.commitTransaction();
      } finally {
        await runner.release();
      }

      const named = async (table: string) =>
        Object.fromEntries(
          (await owner.query(`SELECT id, open_crypto_pay_id AS payment FROM "${table}"`)).map(
            (row: { id: string; payment: string | null }) => [row.id, row.payment],
          ),
        );
      expect(await named('lnurl_lookup')).toEqual({
        [direct]: single,
        [renewed]: single,
        [scanned?.id as string]: null,
        [first]: twins[0],
        [second]: twins[1],
        [unclear]: null,
      });
      expect(await named('spark_send_request')).toEqual({
        [sends[0].id]: single,
        [sends[1].id]: single,
        [unclearSend.id]: null,
      });
      expect(await spark.signSend(PRF, sends[1].id, {}, false, sends[1].offer)).toBe(true);
      expect(await service.payment(PRF, single)).toMatchObject({
        status: 'submitted',
        lightning: { lookupId: renewed },
      });
      expect(await spark.signSend(PASSWORD, unclearSend.id, {}, false, unclearSend.offer)).toBe(true);
      expect(await Promise.all(twins.map((id) => statusOf(PASSWORD, id)))).toEqual(['ready', 'ready']);
    });

    it('lets nobody change the payment a lookup or a send names', async () => {
      const id = await opened();
      await sendOfLookup(await chooseLightning(id));
      for (const table of OPEN_CRYPTO_PAY_ID_TABLES) {
        for (const role of [API_ROLE, SYNC_ROLE]) {
          expect(await tryAs(owner, role, `UPDATE "${table}" SET open_crypto_pay_id = NULL`)).toContain(
            'permission denied',
          );
        }
      }
    });

    /** A payment whose Lightning send is prepared, and for which Bitcoin was chosen then. */
    async function switched() {
      const { id } = await service.create(PRF, LINK);
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      const { lightning } = await service.select(PRF, id, LIGHTNING_METHOD_ID);
      const send = await sparkSend('prepared');
      await owner.query('UPDATE spark_send_request SET lnurl_lookup_id = $2 WHERE id = $1', [
        send.id,
        lightning.lookupId,
      ]);
      expect(await service.select(PRF, id, BITCOIN_METHOD_ID)).toMatchObject({ status: 'selecting', lightning: null });
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'ready', lightning: null });
      return { id, send, lookupId: lightning.lookupId };
    }

    it('follows the earlier Lightning send signed after Bitcoin was chosen, and refuses the Bitcoin payment', async () => {
      const spark = new SparkStore(api);
      const { id, send, lookupId } = await switched();
      const prepared = await service.prepare(PRF, id, prepareBody(PRF));
      expect(await spark.signSend(PRF, send.id, {}, false, send.offer)).toBe(true);
      const paid = { selectedMethodId: BITCOIN_METHOD_ID, lightning: { lookupId } };
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'submitted', ...paid });
      const refused = { status: 409, code: 'OpenCryptoPayUnresolved' };
      for (const call of [
        () => service.submit(PRF, id, signed(PRF, prepared)),
        () => bitcoin.check(PRF, BLOCKCHAIN, prepared.prepareId),
        () => service.prepare(PRF, id, prepareBody(PRF)),
        () => service.select(PRF, id, LIGHTNING_METHOD_ID),
        () => service.renew(PRF, id),
      ]) {
        expect(await walletCodeAsync(call)).toEqual(refused);
      }
      expect(await outgoingOf(id)).toEqual([]);
      await owner.query(`UPDATE spark_send_request SET status = 'published' WHERE id = $1`, [send.id]);
      await sparkPayment(send.id, 'completed');
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'confirmed', ...paid });
    });

    it('refuses the earlier Lightning send once the Bitcoin payment is submitted, and keeps its lookup', async () => {
      const spark = new SparkStore(api);
      const { id, send, lookupId } = await switched();
      expect(await service.select(PRF, id, LIGHTNING_METHOD_ID)).toMatchObject({ lightning: { lookupId } });
      await service.select(PRF, id, BITCOIN_METHOD_ID);
      const prepared = await service.prepare(PRF, id, prepareBody(PRF));
      await service.submit(PRF, id, signed(PRF, prepared));
      expect(await walletCodeAsync(() => spark.signSend(PRF, send.id, {}, false, send.offer))).toEqual({
        status: 409,
        code: 'OpenCryptoPayUnresolved',
      });
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'submitted', lightning: null });
    });

    it('shows a Lightning payment paid only once its stored payment went through', async () => {
      const { id } = await service.create(PRF, LINK);
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      const { lightning } = await service.select(PRF, id, LIGHTNING_METHOD_ID);
      const { id: send } = await sparkSend('prepared');
      await owner.query('UPDATE spark_send_request SET lnurl_lookup_id = $2 WHERE id = $1', [send, lightning.lookupId]);
      expect(await statusOf(PRF, id)).toBe('ready');
      await owner.query(`UPDATE spark_send_request SET status = 'published' WHERE id = $1`, [send]);
      expect(await statusOf(PRF, id)).toBe('submitted');
      for (const [payment, status] of [
        ['pending', 'submitted'],
        ['failed', 'ready'],
        ['completed', 'confirmed'],
      ]) {
        await sparkPayment(send, payment);
        expect([payment, await statusOf(PRF, id)]).toEqual([payment, status]);
      }
    });
  });

  it('shows that the lookup got another amount than the user saw, until a renewal', async () => {
    const { id } = await service.create(PRF, LINK);
    await run(OPEN_CRYPTO_PAY_JOBS.payments);
    const { lightning } = await service.select(PRF, id, LIGHTNING_METHOD_ID);
    expect(await statusOf(PRF, id)).toBe('ready');
    await owner.query(
      `UPDATE lnurl_lookup SET status = 'failed', error_code = 'amountChanged', resolved_at = now() WHERE id = $1`,
      [lightning.lookupId],
    );
    expect(await service.payment(PRF, id)).toMatchObject({ status: 'failed', errorCode: 'amountChanged' });
    expect(await service.renew(PRF, id)).toMatchObject({ status: 'resolving' });
  });

  describe('a Lightning payment of a link that takes several payments', () => {
    /** A payment for which Lightning is chosen, and the provider's quote when the lookup reads the link. */
    async function chosen(quote: Record<string, unknown>) {
      const { id } = await service.create(PRF, LINK);
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      const { lightning } = await service.select(PRF, id, LIGHTNING_METHOD_ID);
      provider.quote = { ...provider.quote, ...quote };
      await run(LNURL_JOBS.lookups);
      return { id, lookupId: lightning.lookupId };
    }

    const lookupOf = async (id: string) =>
      (await owner.query('SELECT status, error_code AS error, offer FROM lnurl_lookup WHERE id = $1', [id]))[0];

    it('gets no invoice of the next payment of the same amount, only after a renewal', async () => {
      const { id, lookupId } = await chosen({ id: 'plq_2', payment: 'plp_other' });
      const noInvoice = expect.not.objectContaining({ invoice: expect.anything() });
      const ended = { status: 'failed', error: 'expired', offer: noInvoice };
      expect(await lookupOf(lookupId)).toEqual(ended);
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'expired', errorCode: 'expired' });
      expect(await walletCodeAsync(() => service.select(PRF, id, BITCOIN_METHOD_ID))).toEqual({
        status: 410,
        code: 'OpenCryptoPayExpired',
      });
      // Nor does a renewal of the lookup alone get one.
      const lookups = new LnurlLookupService(
        new LnurlLookupStore(api),
        LnurlHostList.forEnvironment('prd', undefined),
        SWITCHES,
      );
      const again = await lookups.renew(PRF, lookupId);
      await run(LNURL_JOBS.lookups);
      expect(await lookupOf(again.id)).toEqual(ended);

      const renewed = await service.renew(PRF, id);
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      const { lightning } = await service.select(PRF, renewed.id, LIGHTNING_METHOD_ID);
      await run(LNURL_JOBS.lookups);
      expect(await lookupOf(lightning.lookupId)).toMatchObject({
        status: 'invoice',
        offer: { quote: { paymentId: 'plp_other' }, invoice: { amountSats: SATS } },
      });
    });

    it('is paid with a new quote of the same payment', async () => {
      const { id, lookupId } = await chosen({ id: 'plq_2' });
      expect(await lookupOf(lookupId)).toMatchObject({
        status: 'invoice',
        offer: { quote: { id: 'plq_2', paymentId: PROVIDER_PAYMENT }, invoice: { amountSats: SATS } },
      });
      expect(await statusOf(PRF, id)).toBe('ready');
    });
  });

  describe('an expired quote and a wrong amount', () => {
    const expire = (id: string) =>
      owner.query(
        `UPDATE open_crypto_pay_payment SET offer = jsonb_set(offer, '{expiresAt}', to_jsonb($2::text)) WHERE id = $1`,
        [id, new Date(Date.now() - 1_000).toISOString()],
      );

    it('stores nothing after the quote ran out, and a renewal gets a new one', async () => {
      const id = await activated(PRF);
      const prepared = await service.prepare(PRF, id, prepareBody(PRF));
      // It ends when it may no longer be handed over, 15 seconds before the quote, and can be sent until then.
      const end = new Date(Date.parse(provider.quote.expiration as string) - 15_000);
      expect(prepared.expiresAt).toBe(end.toISOString());
      expect(
        await owner.query('SELECT expires_at, handover_until FROM bitcoin_prepared_payment WHERE id = $1', [
          prepared.prepareId,
        ]),
      ).toEqual([{ expires_at: end, handover_until: end }]);
      expect(await bitcoin.check(PRF, BLOCKCHAIN, prepared.prepareId)).toMatchObject({ live: true });
      await expire(id);
      const expired = { status: 410, code: 'OpenCryptoPayExpired' };
      expect(await walletCodeAsync(() => service.submit(PRF, id, signed(PRF, prepared)))).toEqual(expired);
      expect(await walletCodeAsync(() => service.prepare(PRF, id, prepareBody(PRF)))).toEqual(expired);
      expect(await outgoingOf(id)).toEqual([]);
      expect(await statusOf(PRF, id)).toBe('expired');
      const renewed = await service.renew(PRF, id);
      await run(OPEN_CRYPTO_PAY_JOBS.payments);
      expect(await service.payment(PRF, renewed.id)).toMatchObject({ status: 'offered', amountChanged: false });
    });

    it('never hands a transaction over after its quote, and frees the coins of one the provider never had', async () => {
      const { id, prepared } = await submitted(PRF);
      await owner.query(`UPDATE btc_outgoing_transaction SET handover_until = now() - interval '1 second'`);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(received).toEqual([]);
      expect(await broadcaster()).toBeUndefined();
      await outbox.followChain(600_000);
      expect(await outgoingOf(id)).toMatchObject([{ status: 'rejected', error: HANDOVER_EXPIRED_ERROR }]);
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'rejected', errorCode: 'expired' });
      const next = await ordinary(PRF);
      expect(next.inputs[0].txid).toBe(prepared.inputs[0].txid);
    });

    it('offers nothing to sign when the provider names another amount than the user saw', async () => {
      provider.uri = `bitcoin:${PROVIDER_ADDRESS}?amount=0.00005743`;
      const id = await activated(PRF);
      expect(await service.payment(PRF, id)).toMatchObject({
        status: 'failed',
        errorCode: 'amountMismatch',
        bitcoin: null,
      });
      expect(await walletCodeAsync(() => service.prepare(PRF, id, prepareBody(PRF)))).toEqual({
        status: 409,
        code: 'OpenCryptoPayNotReady',
      });
    });
  });

  describe('an answer that never comes', () => {
    /** Submitted and handed over, but the answer of the provider was lost. */
    async function lost() {
      provider.take = () => Promise.reject(new TypeError('fetch failed'));
      const payment = await submitted(PRF);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      return payment;
    }

    const past = (interval: string) =>
      owner.query(
        `UPDATE btc_outgoing_transaction SET handover_sent_at = now() - $1::interval WHERE handover_until IS NOT NULL`,
        [interval],
      );

    it('keeps the coins reserved, broadcasts nothing itself and hands the same transaction over again', async () => {
      const { id, prepared } = await lost();
      expect(await service.payment(PRF, id)).toMatchObject({
        status: 'submitted',
        bitcoin: { txid: prepared.txid, outcomeUnknown: true, recoverableAt: expect.any(String) },
      });
      expect(await walletCodeAsync(() => ordinary(PRF))).toEqual({ status: 409, code: 'PaymentUnresolved' });
      expect(await broadcaster()).toBeUndefined();

      provider.take = (hex) => json({ txId: txidOf(hex) });
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(received).toHaveLength(1);
      await owner.query(`UPDATE btc_outgoing_transaction SET next_attempt_at = now()`);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(received).toHaveLength(2);
      expect(received[1]).toBe(received[0]);
      expect(await statusOf(PRF, id)).toBe('accepted');
    });

    it('keeps the coins reserved after a first refusal it does not know', async () => {
      provider.take = () => json({ message: 'Transaction could not be processed' }, 400);
      const { id } = await submitted(PRF);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'submitted', bitcoin: { outcomeUnknown: true } });
      const account = await bitcoin.unresolved(PRF, BLOCKCHAIN);
      expect(account).toMatchObject({ status: 'queued', openCryptoPayId: id });
    });

    it('does not take a later refusal as proof that nothing was sent', async () => {
      const { id } = await lost();
      provider.take = () => json({ message: 'Invalid transaction hex' }, 400);
      await owner.query(`UPDATE btc_outgoing_transaction SET next_attempt_at = now()`);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(received).toHaveLength(2);
      expect(await statusOf(PRF, id)).toBe('submitted');
      // Neither the end of the quote nor the chain sync ends it.
      await owner.query(`UPDATE btc_outgoing_transaction SET handover_until = now() - interval '1 second'`);
      await outbox.followChain(600_000);
      expect(await statusOf(PRF, id)).toBe('submitted');
    });

    it('is found when the transaction reached the mempool after all', async () => {
      const { id, prepared } = await lost();
      await past('2 hours');
      await owner.query(
        `INSERT INTO btc_transaction (blockchain, txid, raw_hex, vsize, status, synced_at)
         VALUES ($1, $2, $3, 141, 'mempool', now())`,
        [BLOCKCHAIN, prepared.txid, received[0]],
      );
      await outbox.followChain(600_000);
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'accepted', bitcoin: { recoverableAt: null } });
      const recovery = { changeAddress: changeOf(PRF), feeRateSatPerVb: 2 };
      expect(await walletCodeAsync(() => service.prepareRecovery(PRF, id, recovery))).toEqual({
        status: 409,
        code: 'OpenCryptoPayNotRecoverable',
      });
    });

    it('lets the user take back an accepted payment the chain does not have only after 14 days', async () => {
      const { id } = await submitted(PRF);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      const recovery = { changeAddress: changeOf(PRF), feeRateSatPerVb: 2 };
      await past('13 days 23 hours');
      const { status, bitcoin: view } = await service.payment(PRF, id);
      expect(status).toBe('accepted');
      expect(Date.parse(view?.recoverableAt as string)).toBeGreaterThan(Date.now() + 50 * 60_000);
      expect(await walletCodeAsync(() => service.prepareRecovery(PRF, id, recovery))).toEqual({
        status: 409,
        code: 'OpenCryptoPayNotRecoverable',
      });
      await past('14 days 1 minute');
      expect(await service.prepareRecovery(PRF, id, recovery)).toMatchObject({ originalTransaction: received[0] });
    });

    it('frees the coins of a first hand-over refused for its fee, which the provider never broadcast', async () => {
      const message = 'Failed to handle hex payment plp_1: Fee 1.5 lower than min fee 2';
      provider.take = () => json({ message }, 400);
      const { id, prepared } = await submitted(PRF);
      await run(OPEN_CRYPTO_PAY_JOBS.handovers);
      expect(await service.payment(PRF, id)).toMatchObject({ status: 'rejected', errorCode: 'refused' });
      expect((await ordinary(PRF)).inputs[0].txid).toBe(prepared.inputs[0].txid);
    });

    it('lets the user take the coins back after an hour, with a transaction this service broadcasts', async () => {
      const { id, prepared } = await lost();
      const recovery = { changeAddress: changeOf(PRF), feeRateSatPerVb: 2 };
      expect(await walletCodeAsync(() => service.prepareRecovery(PRF, id, recovery))).toEqual({
        status: 409,
        code: 'OpenCryptoPayNotRecoverable',
      });
      await past('61 minutes');
      // Other coins may be spent again, those of the payment stay reserved.
      expect((await ordinary(PRF)).inputs[0].txid).not.toBe(prepared.inputs[0].txid);

      const back = await service.prepareRecovery(PRF, id, recovery);
      expect(back.inputs.map(({ txid }) => txid)).toEqual(prepared.inputs.map(({ txid }) => txid));
      expect(await bitcoin.check(PRF, BLOCKCHAIN, back.prepareId)).toMatchObject({
        live: true,
        replacesTxid: prepared.txid,
      });
      expect(back).toMatchObject({ originalTransaction: received[0], originalFee: prepared.fee });
      expect(txidOf(back.originalTransaction)).toBe(prepared.txid);
      expect(await service.submitRecovery(PRF, id, signed(PRF, back))).toMatchObject({
        paymentId: id,
        txid: back.txid,
        status: 'queued',
      });
      expect(await outgoingOf(id)).toMatchObject([
        { txid: prepared.txid, handover: true },
        { txid: back.txid, handover: false },
      ]);
      // Only the transaction that takes the coins back is broadcast here.
      expect(await broadcaster()).toBe(back.txid);
      expect(await broadcaster()).toBeUndefined();
      // Out, and refused only for its fee since: the coins can be taken back again at a higher fee, until the node has it.
      const refusedFor = (error: string | null) =>
        owner.query(`UPDATE btc_outgoing_transaction SET last_error = $1 WHERE txid = $2`, [error, back.txid]);
      const recoverableAt = async () => (await service.payment(PRF, id)).bitcoin?.recoverableAt;
      expect(await recoverableAt()).toBeNull();
      await refusedFor('mempool min fee not met, 220 < 1100');
      expect(await recoverableAt()).toEqual(expect.any(String));
      const next = await service.prepareRecovery(PRF, id, { ...recovery, feeRateSatPerVb: 20 });
      expect(next.inputs).toEqual(back.inputs);
      expect(next.fee).toBeGreaterThan(back.fee);
      expect(await bitcoin.check(PRF, BLOCKCHAIN, next.prepareId)).toMatchObject({ live: true });
      await refusedFor(null);
      expect(await walletCodeAsync(() => bitcoin.check(PRF, BLOCKCHAIN, next.prepareId))).toEqual({
        status: 409,
        code: 'OpenCryptoPayNotRecoverable',
      });
      await owner.query(
        `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, block_time, vsize, status, synced_at)
         VALUES ($1, $2, '00', 201, now(), 110, 'confirmed', now())`,
        [BLOCKCHAIN, back.txid],
      );
      await outbox.followChain(600_000);
      expect(await statusOf(PRF, id)).toBe('recovered');
      // The purchase is open again.
      const again = await activated(PRF);
      expect(await statusOf(PRF, again)).toBe('ready');
    });
  });

  it('leaves the Bitcoin rows in place when a payment is removed, and never broadcasts them', async () => {
    const { id } = await submitted(PRF);
    await owner.query('DELETE FROM open_crypto_pay_payment WHERE id = $1', [id]);
    expect(await owner.query(`SELECT open_crypto_pay_id AS id, status FROM btc_outgoing_transaction`)).toEqual([
      { id: null, status: 'queued' },
    ]);
    expect(await broadcaster()).toBeUndefined();
  });

  /** Reverts the migration, and with `again` runs it once more, in one transaction as the migration runner does. */
  async function revert(again = false): Promise<void> {
    const runner = owner.createQueryRunner();
    const migration = new OpenCryptoPay1799552160000();
    await runner.startTransaction();
    try {
      await migration.down(runner);
      if (again) {
        await migration.up(runner);
      }
      await runner.commitTransaction();
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  const REFUSED = 'could broadcast 1 payment(s) of the provider again';

  it('does not migrate down once a payment was handed to the provider, whatever its status, and changes nothing then', async () => {
    const { id, prepared } = await submitted(PRF);
    const stored = async () => [
      await owner.query('SELECT * FROM btc_outgoing_transaction'),
      await owner.query('SELECT * FROM bitcoin_prepared_payment'),
      await owner.query('SELECT * FROM open_crypto_pay_payment'),
    ];
    // Also while it still waits for its first hand-over.
    await expect(revert()).rejects.toThrow(REFUSED);
    await owner.query('UPDATE btc_outgoing_transaction SET handover_sent_at = now()');
    for (const status of ['queued', 'broadcast', 'confirmed', 'replaced', 'rejected']) {
      await owner.query('UPDATE btc_outgoing_transaction SET status = $1', [status]);
      const before = await stored();
      await expect(revert()).rejects.toThrow(REFUSED);
      expect(await stored()).toEqual(before);
    }
    // The coins stay reserved, and the user can still take them back.
    await owner.query(
      `UPDATE btc_outgoing_transaction SET status = 'queued', handover_sent_at = now() - interval '61 minutes'`,
    );
    expect((await ordinary(PRF)).inputs[0].txid).not.toBe(prepared.inputs[0].txid);
    const recovery = { changeAddress: changeOf(PRF), feeRateSatPerVb: 2 };
    const back = await service.prepareRecovery(PRF, id, recovery);
    expect(back.inputs.map(({ txid }) => txid)).toEqual(prepared.inputs.map(({ txid }) => txid));
  });

  /** One run of the real broadcaster: the outbox follows the chain, then sends what is due. */
  async function broadcastCycle(): Promise<string | undefined> {
    await outbox.followChain(600_000);
    return broadcaster();
  }

  const inBlock = (txid: string, height: number) =>
    owner.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, block_time, vsize, status, synced_at)
       VALUES ($1, $2, '00', $3, now(), 141, 'confirmed', now())`,
      [BLOCKCHAIN, txid, height],
    );
  /** The block of the transaction is no longer part of the chain, and no mempool has the transaction. */
  const reorganized = (txid: string) => owner.query('DELETE FROM btc_transaction WHERE txid = $1', [txid]);

  it('never broadcasts a confirmed payment after a reorganization, also when a rollback was tried before', async () => {
    const { id, prepared } = await submitted(PRF);
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    await inBlock(prepared.txid, 201);
    expect(await broadcastCycle()).toBeUndefined();
    expect(await statusOf(PRF, id)).toBe('confirmed');
    await expect(revert()).rejects.toThrow(REFUSED);

    await reorganized(prepared.txid);
    expect(await broadcastCycle()).toBeUndefined();
    // Due for every other transaction: only `handover_until` keeps this one from being sent.
    expect(await outgoingOf(id)).toMatchObject([{ status: 'broadcast', handover: true }]);
    expect(await broadcastCycle()).toBeUndefined();
  });

  it('never broadcasts a recovered payment after a reorganization of its recovery, and refuses the rollback', async () => {
    provider.take = () => Promise.reject(new TypeError('fetch failed'));
    const { id, prepared } = await submitted(PRF);
    await run(OPEN_CRYPTO_PAY_JOBS.handovers);
    await owner.query(`UPDATE btc_outgoing_transaction SET handover_sent_at = now() - interval '61 minutes'`);
    const back = await service.prepareRecovery(PRF, id, { changeAddress: changeOf(PRF), feeRateSatPerVb: 2 });
    await service.submitRecovery(PRF, id, signed(PRF, back));
    await inBlock(back.txid, 201);
    expect(await broadcastCycle()).toBeUndefined();
    expect(await statusOf(PRF, id)).toBe('recovered');
    await expect(revert()).rejects.toThrow(REFUSED);

    await reorganized(back.txid);
    // The recovery is sent again, the payment is not.
    expect(await broadcastCycle()).toBe(back.txid);
    expect(await broadcastCycle()).toBeUndefined();
    expect(await outgoingOf(id)).toMatchObject([
      { txid: prepared.txid, status: 'broadcast', handover: true },
      { txid: back.txid, status: 'broadcast', handover: false },
    ]);
  });

  it('migrates down and up again when the provider never had a transaction, and leaves nothing for the broadcaster', async () => {
    const { prepared } = await submitted(PRF);
    await owner.query(`UPDATE btc_outgoing_transaction SET handover_until = now() - interval '1 second'`);
    await outbox.followChain(600_000);
    provider.quote = { ...provider.quote, id: 'plq_2', payment: 'plp_other' };
    const open = await service.prepare(PASSWORD, await activated(PASSWORD), prepareBody(PASSWORD));
    await revert(true);
    expect(await broadcastCycle()).toBeUndefined();
    expect(await owner.query('SELECT txid, status FROM btc_outgoing_transaction')).toEqual([
      { txid: prepared.txid, status: 'rejected' },
    ]);
    // A prepared one ended: it can never be submitted as an ordinary payment.
    expect(
      await owner.query('SELECT expires_at <= now() AS ended FROM bitcoin_prepared_payment WHERE id = $1', [
        open.prepareId,
      ]),
    ).toEqual([{ ended: true }]);
    expect(await broadcaster()).toBeUndefined();
    expect(await owner.query(`SELECT count(*)::int AS n FROM open_crypto_pay_payment`)).toEqual([{ n: 0 }]);
  });
});
