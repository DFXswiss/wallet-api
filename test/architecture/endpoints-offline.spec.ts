import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS, bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { FINAL_SEQUENCE, buildUnsignedPayment } from '../../src/bitcoin/psbt-builder';
import { WalletFamilies } from '../../src/config/wallet-families';
import { p2wpkh } from '../bitcoin-fixtures';
import {
  CHANGE,
  DESTINATION,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  signedHex,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { KNOWN_ENDPOINT_VIOLATIONS } from './known-violations';
import { NetworkGuard } from './network-guard';

/**
 * Architecture rule, docs/architecture-rule.md, rule 2: every endpoint of wallet-api reads and writes only the
 * database of wallet-api. No endpoint reaches an external service or another program while it answers a request:
 * no HTTP, no RPC, no websocket, no forwarding.
 *
 * This test starts the whole service (AppModule, the production request pipeline, a real Postgres database) with every
 * outbound connection and name lookup blocked, except the database. Every upstream variable is set to a host that is
 * never reachable, every wallet family is switched on, and each endpoint gets a request that passes its own checks,
 * so the endpoint runs up to the point where today's code would go out. An attempt fails the endpoint's case and
 * names the host it tried to reach, unless the case is one of today's violations in known-violations.ts; a listed case
 * that no longer goes out fails as well, so the list shrinks with every migration step.
 *
 * A second check keeps the list complete: every route the service registers must have a case below, and every case
 * must name a registered route. A new endpoint therefore cannot skip this test.
 *
 * Needs ARCHITECTURE_TEST_DATABASE_URL: a Postgres database that this test wipes and migrates. It is never
 * DATABASE_URL, so a local run cannot wipe a development database by accident.
 */

const ACCOUNT_ID = '00000000-0000-4000-8000-0000000000a1';

// Spark rows the cases below act on, stored directly in the database before the cases run.
const SPARK_IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const SPARK_ANSWERED_REQUEST = '00000000-0000-4000-8000-0000000005a1';
const SPARK_REFUSED_REQUEST = '00000000-0000-4000-8000-0000000005a2';
const SPARK_RECEIVE = '00000000-0000-4000-8000-0000000005b1';
const SPARK_SEND = '00000000-0000-4000-8000-0000000005c1';

const UPSTREAMS = {
  ESPLORA_BASE_URLS: JSON.stringify({ Bitcoin: 'https://esplora.example', BitcoinTestnet4: 'https://esplora.example' }),
  ESPLORA_REGTEST_URL: 'http://regtest-esplora.example:3000',
  EVM_RPC_URLS: JSON.stringify({ '1': 'https://evm-rpc.example' }),
  WALLET_PRICE_URL: 'https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf',
  WALLET_PRICE_HOSTS: 'prices.example',
  WALLET_PRICE_HISTORY_URL:
    'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}',
};

type Case = {
  /** The registered route, as Express names it: `METHOD /v1/...` with its parameters. */
  route: string;
  /** What this case calls, for the failure message. */
  label: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  session?: boolean;
  json?: unknown;
  text?: string;
};

type Context = { submitBody: () => unknown };

function cases(context: Context): Case[] {
  const bitcoin = '/v1/wallet/bitcoin/BitcoinRegtest';
  const bitcoinRoute = '/v1/wallet/bitcoin/:blockchain';
  return [
    { route: 'GET /v1/wallet/health', label: 'health', method: 'GET', path: '/v1/wallet/health' },
    { route: 'GET /v1/wallet/config', label: 'wallet families', method: 'GET', path: '/v1/wallet/config' },
    { route: 'GET /v1/wallet/chains', label: 'chain list', method: 'GET', path: '/v1/wallet/chains' },
    { route: 'GET /v1/wallet/lists/:id', label: 'blocklist', method: 'GET', path: '/v1/wallet/lists/blocklist' },

    // Passkey ceremonies: the requests pass the routing and the relying party check and are refused by the
    // verification; begin stores a challenge.
    {
      route: 'POST /v1/wallet/register/begin',
      label: 'register begin',
      method: 'POST',
      path: '/v1/wallet/register/begin',
      json: {},
    },
    {
      route: 'POST /v1/wallet/register/finish',
      label: 'register finish',
      method: 'POST',
      path: '/v1/wallet/register/finish',
      json: { challengeId: ACCOUNT_ID, response: {} },
    },
    {
      route: 'POST /v1/wallet/authenticate/begin',
      label: 'authenticate begin',
      method: 'POST',
      path: '/v1/wallet/authenticate/begin',
      json: {},
    },
    {
      route: 'POST /v1/wallet/authenticate/finish',
      label: 'authenticate finish',
      method: 'POST',
      path: '/v1/wallet/authenticate/finish',
      json: { challengeId: ACCOUNT_ID, response: {} },
    },
    {
      route: 'POST /v1/wallet/revoke/begin',
      label: 'revoke begin',
      method: 'POST',
      path: '/v1/wallet/revoke/begin',
      session: true,
      json: {},
    },
    {
      route: 'POST /v1/wallet/revoke/finish',
      label: 'revoke finish',
      method: 'POST',
      path: '/v1/wallet/revoke/finish',
      session: true,
      json: { challengeId: ACCOUNT_ID, response: {} },
    },
    {
      route: 'GET /v1/wallet/credentials',
      label: 'credential list',
      method: 'GET',
      path: '/v1/wallet/credentials',
      session: true,
    },

    {
      route: 'PUT /v1/wallet/addresses',
      label: 'store a bitcoin address',
      method: 'PUT',
      path: '/v1/wallet/addresses',
      session: true,
      json: { chain: 'bitcoin', address: p2wpkh(1, MAINNET_PARAMS) },
    },
    {
      route: 'GET /v1/wallet/addresses',
      label: 'address list',
      method: 'GET',
      path: '/v1/wallet/addresses',
      session: true,
    },
    {
      route: 'POST /v1/wallet/diagnostics',
      label: 'diagnostics',
      method: 'POST',
      path: '/v1/wallet/diagnostics',
      json: { event: 'architecture-test' },
    },

    // Esplora forwarding, BitcoinRegtest included.
    {
      route: 'GET /v1/wallet/esplora/:blockchain/*',
      label: 'Esplora forwarding, Bitcoin',
      method: 'GET',
      path: '/v1/wallet/esplora/Bitcoin/blocks/tip/height',
    },
    {
      route: 'GET /v1/wallet/esplora/:blockchain/*',
      label: 'Esplora forwarding, BitcoinRegtest',
      method: 'GET',
      path: '/v1/wallet/esplora/BitcoinRegtest/blocks/tip/height',
    },
    {
      route: 'POST /v1/wallet/esplora/:blockchain/tx',
      label: 'Esplora transaction forwarding',
      method: 'POST',
      path: '/v1/wallet/esplora/BitcoinRegtest/tx',
      text: '00',
    },
    {
      route: 'POST /v1/wallet/evm/:chainId/rpc',
      label: 'EVM JSON-RPC forwarding',
      method: 'POST',
      path: '/v1/wallet/evm/1/rpc',
      json: { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
    },

    // Bitcoin wallet routes.
    {
      route: `POST ${bitcoinRoute}/account`,
      label: 'account view (balance, UTXOs, history)',
      method: 'POST',
      path: `${bitcoin}/account`,
      session: true,
      json: { addresses: [RECEIVE, CHANGE] },
    },
    {
      route: `GET ${bitcoinRoute}/fees`,
      label: 'fee rates',
      method: 'GET',
      path: `${bitcoin}/fees`,
      session: true,
    },
    {
      route: `POST ${bitcoinRoute}/prepare`,
      label: 'prepare a payment',
      method: 'POST',
      path: `${bitcoin}/prepare`,
      session: true,
      json: {
        addresses: [RECEIVE, CHANGE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: 2,
      },
    },
    {
      route: `POST ${bitcoinRoute}/submit`,
      label: 'submit a signed payment (send)',
      method: 'POST',
      path: `${bitcoin}/submit`,
      session: true,
      json: context.submitBody(),
    },
    {
      route: `POST ${bitcoinRoute}/balance-history`,
      label: 'balance history',
      method: 'POST',
      path: `${bitcoin}/balance-history`,
      session: true,
      json: { addresses: [RECEIVE, CHANGE], currency: 'chf', period: '1w' },
    },

    // Prices.
    { route: 'GET /v1/wallet/prices', label: 'prices', method: 'GET', path: '/v1/wallet/prices' },
    {
      route: 'GET /v1/wallet/prices/btc/history',
      label: 'price history',
      method: 'GET',
      path: '/v1/wallet/prices/btc/history?currency=chf&period=1w',
    },

    // Lightning and LNURL (spark family).
    {
      route: 'GET /v1/wallet/lnurl',
      label: 'LNURL lookup',
      method: 'GET',
      path: `/v1/wallet/lnurl?url=${encodeURIComponent('https://lnurl.example/lnurlp/alice')}`,
    },
    {
      route: 'GET /v1/wallet/lightning-address/:address',
      label: 'Lightning address lookup',
      method: 'GET',
      path: '/v1/wallet/lightning-address/alice@lightning.example',
    },

    // Spark (spark family): the device's session, its sign requests, and the requests the sync service carries out.
    {
      route: 'PUT /v1/wallet/spark/session',
      label: 'Spark session start',
      method: 'PUT',
      path: '/v1/wallet/spark/session',
      session: true,
      json: { identityPublicKey: SPARK_IDENTITY },
    },
    {
      route: 'DELETE /v1/wallet/spark/session',
      label: 'Spark session end',
      method: 'DELETE',
      path: '/v1/wallet/spark/session',
      session: true,
    },
    {
      route: 'GET /v1/wallet/spark/state',
      label: 'Spark state',
      method: 'GET',
      path: '/v1/wallet/spark/state',
      session: true,
    },
    {
      route: 'GET /v1/wallet/spark/sign-requests',
      label: 'Spark sign requests',
      method: 'GET',
      path: '/v1/wallet/spark/sign-requests',
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/sign-requests/:id/answer',
      label: 'Spark sign request answer',
      method: 'POST',
      path: `/v1/wallet/spark/sign-requests/${SPARK_ANSWERED_REQUEST}/answer`,
      session: true,
      json: { answer: { signature: '00' } },
    },
    {
      route: 'POST /v1/wallet/spark/sign-requests/:id/refusal',
      label: 'Spark sign request refusal',
      method: 'POST',
      path: `/v1/wallet/spark/sign-requests/${SPARK_REFUSED_REQUEST}/refusal`,
      session: true,
      json: { code: 'policy' },
    },
    {
      route: 'GET /v1/wallet/spark/payments',
      label: 'Spark payments',
      method: 'GET',
      path: '/v1/wallet/spark/payments',
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/receive',
      label: 'Spark receive request',
      method: 'POST',
      path: '/v1/wallet/spark/receive',
      session: true,
      json: { method: 'bolt11', amountSats: 1000 },
    },
    {
      route: 'GET /v1/wallet/spark/receive/:id',
      label: 'Spark receive status',
      method: 'GET',
      path: `/v1/wallet/spark/receive/${SPARK_RECEIVE}`,
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send',
      label: 'Spark send request',
      method: 'POST',
      path: '/v1/wallet/spark/send',
      session: true,
      json: { destination: 'alice@lightning.example', amountSats: 1000 },
    },
    {
      route: 'GET /v1/wallet/spark/send/:id',
      label: 'Spark send status',
      method: 'GET',
      path: `/v1/wallet/spark/send/${SPARK_SEND}`,
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send/:id/signature',
      label: 'Spark send signature',
      method: 'POST',
      path: `/v1/wallet/spark/send/${SPARK_SEND}/signature`,
      session: true,
      json: { signature: { type: 'transfer', signed: {} } },
    },

    // ENS (evm family).
    {
      route: 'GET /v1/wallet/ens/address',
      label: 'ENS name to address',
      method: 'GET',
      path: '/v1/wallet/ens/address?name=wallet.eth',
    },
    {
      route: 'GET /v1/wallet/ens/name',
      label: 'ENS address to name',
      method: 'GET',
      path: `/v1/wallet/ens/name?address=0x${'ab'.repeat(20)}`,
    },
  ];
}

/** The API docs are served by the service itself from memory; they are not wallet endpoints and need no case. */
const DOCUMENTATION_ROUTES = /^GET \/v1\/wallet\/docs(?:-json|-yaml|\/.*)?$/;

describe('architecture rule: every wallet-api endpoint answers from its own database only', () => {
  const databaseUrl = process.env.ARCHITECTURE_TEST_DATABASE_URL;
  const databaseHost = databaseUrl ? new URL(databaseUrl).hostname : undefined;
  const guard = new NetworkGuard(new Set(databaseHost ? [databaseHost] : []));
  let app: INestApplication;
  let baseUrl: string;
  let token: string;
  let submitBody: unknown;

  beforeAll(async () => {
    if (!databaseUrl) {
      throw new Error('ARCHITECTURE_TEST_DATABASE_URL must name a Postgres database that this test may wipe');
    }
    Object.assign(process.env, UPSTREAMS, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: databaseUrl,
      WALLET_SESSION_SECRET: process.env.WALLET_SESSION_SECRET ?? 'architecture-test-session-secret-32-chars',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: 'http://localhost:3000',
    });
    guard.install();

    const migrations = (await import('../../src/data-source')).default;
    await migrations.initialize();
    await migrations.dropDatabase();
    await migrations.runMigrations();
    await migrations.destroy();

    // Imported only now: the configuration module reads the variables above when the module is loaded.
    const { AppModule } = await import('../../src/app.module');
    const { configureWalletApp } = await import('../../src/app-setup');
    const { SessionService } = await import('../../src/auth/session.service');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', process.env.PASSKEY_ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');

    const dataSource = app.get(DataSource);
    await dataSource.query('INSERT INTO wallet_account (id) VALUES ($1)', [ACCOUNT_ID]);
    token = app.get(SessionService).issue(ACCOUNT_ID);
    submitBody = await storeSignedPayment(dataSource);
    await storeSparkRows(dataSource);
    guard.take();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    guard.uninstall();
  });

  it('has a case for every registered route and no case for a route that does not exist', () => {
    const registered = registeredRoutes(app).filter((route) => !DOCUMENTATION_ROUTES.test(route));
    const covered = new Set(cases({ submitBody: () => submitBody }).map((entry) => entry.route));
    expect({
      routesWithoutCase: registered.filter((route) => !covered.has(route)),
      casesWithoutRoute: [...covered].filter((route) => !registered.includes(route)),
    }).toEqual({ routesWithoutCase: [], casesWithoutRoute: [] });
  });

  // One test per case, so the report lists every endpoint that still reaches out.
  const names = cases({ submitBody: () => undefined }).map((entry) => `${entry.route} (${entry.label})`);
  it.each(names)('%s reaches nothing outside the database', async (name) => {
    const entry = cases({ submitBody: () => submitBody }).find(
      (item) => `${item.route} (${item.label})` === name,
    ) as Case;
    guard.take();
    const status = await call(entry);
    // Work the request started without awaiting it counts as well.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const attempts = guard.take();
    const known = Object.hasOwn(KNOWN_ENDPOINT_VIOLATIONS, name);
    if (attempts.length > 0 && !known) {
      const targets = [...new Set(attempts.map((attempt) => `${attempt.kind} ${attempt.target}`))].join(', ');
      throw new Error(
        `${entry.method} ${entry.path} answered ${status} after trying to reach ${targets}. ` +
          'An endpoint of wallet-api reads and writes only its own database (docs/architecture-rule.md).',
      );
    }
    if (attempts.length === 0 && known) {
      throw new Error(
        `${name} no longer reaches outside the database. Remove it from KNOWN_ENDPOINT_VIOLATIONS ` +
          '(test/architecture/known-violations.ts).',
      );
    }
  });

  it('lists only known violations of existing cases', () => {
    const names = new Set(cases({ submitBody: () => submitBody }).map((entry) => `${entry.route} (${entry.label})`));
    expect(Object.keys(KNOWN_ENDPOINT_VIOLATIONS).filter((name) => !names.has(name))).toEqual([]);
  });

  async function call(entry: Case): Promise<number> {
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (entry.session) {
      headers.authorization = `Bearer ${token}`;
    }
    if (entry.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(entry.json);
    } else if (entry.text !== undefined) {
      headers['content-type'] = 'text/plain';
      body = entry.text;
    }
    const response = await fetch(`${baseUrl}${entry.path}`, { method: entry.method, headers, body });
    await response.arrayBuffer();
    return response.status;
  }
});

function registeredRoutes(app: INestApplication): string[] {
  const router = (app.getHttpAdapter().getInstance() as { _router: { stack: any[] } })._router;
  const routes = new Set<string>();
  for (const layer of router.stack) {
    if (!layer.route) {
      continue;
    }
    for (const method of Object.keys(layer.route.methods)) {
      if (method !== '_all') {
        routes.add(`${method.toUpperCase()} ${layer.route.path}`);
      }
    }
  }
  return [...routes].sort();
}

/**
 * Stores what the Spark cases act on: the account's Spark address, a live session, two pending sign requests, a
 * receive request, and a send whose package the sync service has prepared.
 */
async function storeSparkRows(dataSource: DataSource): Promise<void> {
  await dataSource.query(`INSERT INTO passkey_address (wallet_account_id, chain, address) VALUES ($1, 'spark', $2)`, [
    ACCOUNT_ID,
    VALID_SPARK_ADDRESS,
  ]);
  await dataSource.query(`INSERT INTO spark_session (wallet_account_id, identity_public_key) VALUES ($1, $2)`, [
    ACCOUNT_ID,
    SPARK_IDENTITY,
  ]);
  for (const id of [SPARK_ANSWERED_REQUEST, SPARK_REFUSED_REQUEST]) {
    await dataSource.query(
      `INSERT INTO spark_sign_request (id, wallet_account_id, job, signer, method, request, expires_at)
       VALUES ($1, $2, 'claim', 'spark', 'prepareClaim', '{}', now() + interval '1 hour')`,
      [id, ACCOUNT_ID],
    );
  }
  await dataSource.query(
    `INSERT INTO spark_receive_request (id, wallet_account_id, method, amount_sats) VALUES ($1, $2, 'bolt11', 1000)`,
    [SPARK_RECEIVE, ACCOUNT_ID],
  );
  await dataSource.query(
    `INSERT INTO spark_send_request (id, wallet_account_id, destination, status, package, prepared_at, expires_at)
     VALUES ($1, $2, 'alice@lightning.example', 'prepared', '{}', now(), now() + interval '1 hour')`,
    [SPARK_SEND, ACCOUNT_ID],
  );
}

/**
 * Stores a prepared payment directly in the database and returns the submit body of its signed transaction, so the
 * submit case reaches the point where the payment is sent.
 */
async function storeSignedPayment(dataSource: DataSource): Promise<unknown> {
  const network = bitcoinNetwork('BitcoinRegtest');
  if (!network) {
    throw new Error('BitcoinRegtest is not a known network');
  }
  const utxo = spendableUtxo(100_000, 'e');
  const script = (address: string) => decodeWalletAddress(network, address).script;
  const unsigned = buildUnsignedPayment(
    [
      {
        txid: utxo.txid,
        vout: utxo.vout,
        value: utxo.value,
        script: script(RECEIVE),
        previousTransaction: Buffer.from(PREVIOUS_TRANSACTIONS.get(utxo.txid) as string, 'hex'),
      },
    ],
    [
      { value: 40_000, script: script(DESTINATION) },
      { value: 59_000, script: script(CHANGE) },
    ],
    FINAL_SEQUENCE,
  );
  const inputs = [{ txid: utxo.txid, vout: utxo.vout, value: utxo.value, address: RECEIVE }];
  const [row] = await dataSource.query(
    `INSERT INTO bitcoin_prepared_payment
       (wallet_account_id, blockchain, txid, psbt, inputs, outputs, amount, fee, fee_rate, expires_at)
     VALUES ($1, 'BitcoinRegtest', $2, $3, $4, $5, 40000, 1000, 2, now() + interval '1 hour')
     RETURNING id`,
    [
      ACCOUNT_ID,
      unsigned.txid,
      unsigned.storedPsbt,
      JSON.stringify(inputs),
      JSON.stringify([
        { address: DESTINATION, value: 40_000, kind: 'destination' },
        { address: CHANGE, value: 59_000, kind: 'change' },
      ]),
    ],
  );
  return { prepareId: row.id, transactionHex: signedHex({ psbt: unsigned.psbt, inputs }) };
}
