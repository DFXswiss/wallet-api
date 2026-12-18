// agent-resources: cpus=8 memory=16GiB disk=100GiB
// Live run against the local Spark network (three operators, an SSP, two Lightning nodes): this branch's sync
// service code (SparkWallets, proxy signers, sign context, claim leaves) with the REAL device package
// (SparkDeviceSession of @dfx.swiss/wallet, fbd0fce7) as the signer of the wallet under test, and a helper wallet
// with the SDK's local signer as the payer. Play money, nothing leaves the machine.
//
// Not the product's wiring, and said so in the report: the endpoints are called in-process (SparkService and
// SparkStore of this branch, no HTTP, one account); the SDK configuration is the local network's
// (spark-config.json through parseSparkConfig), which this branch cannot be configured for; a send is stored
// through the store because this branch's endpoint accepts mainnet destinations only.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

const require = createRequire('/root/gate/');
const { Pool } = require('pg');
const { DataSource } = require('typeorm');
const dist = (path) => require(`/root/gate/dist/${path}`);
const { WALLET_MIGRATIONS } = dist('database/migrations');
const { SparkStore } = dist('spark/spark.store');
const { SparkService } = dist('spark/spark.service');
const { SyncDatabase } = dist('sync/database');
const { SignBridge, SignRequestStore } = dist('sync/spark/sign-bridge');
const { SparkSyncStore } = dist('sync/spark/spark-store');
const { SparkWallets } = dist('sync/spark/spark-wallets');
const { PostgresLeafStore } = dist('sync/spark/sign-context');
const { claimLeafSources } = dist('sync/spark/spark-module');
const sdk = require('@breeztech/breez-sdk-spark/nodejs');
const device = await import('/root/pkgs/device.mjs');

// The SDK's own log, to a file: warnings and errors of both wallets.
const { appendFileSync } = await import('node:fs');
await sdk.initLogging({ log: (entry) => appendFileSync('/root/live/sdk.log', `${entry.level} ${entry.line}\n`) }, process.env.SDK_LOG ?? 'warn');
const OUT = '/root/live/out';
mkdirSync(OUT, { recursive: true });
const DB_URL = 'postgres://wallet:wallet@127.0.0.1:5432/wallet_sync_test';
const STORAGE_URL = 'postgres://wallet_spark:wallet_spark@127.0.0.1:55433/sparksdk';
const ALICE = 'http://127.0.0.1:8080';
const ACCOUNT = '00000000-0000-4000-8000-00000000aa01';
const started = Date.now();
const log = (...args) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s]`, ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = (value) => JSON.parse(JSON.stringify(value ?? null, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
async function until(label, read, ok, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (ok(last)) return last;
    await sleep(1000);
  }
  throw new Error(`timed out: ${label}; last: ${JSON.stringify(plain(last))?.slice(0, 600)}`);
}
const alice = async (path, body) => {
  const response = await fetch(`${ALICE}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`alice ${path}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
};

// --- The local network's configuration ------------------------------------------------------------------------------
const sparkConfigText = readFileSync('/root/live/spark-config.json', 'utf8');
const localConfig = (network) => {
  const config = sdk.defaultServerConfig('regtest');
  config.sparkConfig = sdk.parseSparkConfig(sparkConfigText);
  void network;
  return config;
};
const sparkConfig = sdk.parseSparkConfig(sparkConfigText);
log('operators', sparkConfig.signingOperators.map((o) => o.address).join(' '), 'coordinator', sparkConfig.coordinatorIdentifier);

// --- wallet-api's database, migrated ---------------------------------------------------------------------------------
const owner = new DataSource({ type: 'postgres', url: DB_URL, migrations: WALLET_MIGRATIONS });
await owner.initialize();
await owner.query('DROP SCHEMA IF EXISTS public CASCADE');
await owner.query('CREATE SCHEMA public');
await owner.runMigrations();
await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [ACCOUNT]);
const storageAdmin = new Pool({ connectionString: STORAGE_URL, max: 2 });

// --- The device: the real package, its key ring, its session -------------------------------------------------------
const mnemonic = device.newMnemonic();
const keys = device.KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: 'regtest', sparkNetwork: 'regtest', env: 'loc' });
const identity = keys.sparkIdentity();
const identityHex = typeof identity.publicKey === 'string' ? identity.publicKey : Buffer.from(identity.publicKey).toString('hex');
log('wallet under test identity', identityHex, identity.address);
// This branch's endpoints read a mainnet Spark address of the identity (the key is the same on every network).
const mainnetAddress = device.encodeSparkAddress(Buffer.from(identityHex, 'hex'), 'mainnet');
await owner.query(`INSERT INTO passkey_address (wallet_account_id, chain, address) VALUES ($1, 'spark', $2)`, [ACCOUNT, mainnetAddress]);

// --- The endpoints, in process ---------------------------------------------------------------------------------------
const apiDb = SyncDatabase.connect(DB_URL, { info() {}, warn() {}, error() {} });
const endpointStore = new SparkStore(apiDb);
const service = new SparkService(endpointStore);
const signRequests = new Map(); // id -> { method, job, jobRef, context }
const outcomes = []; // every sign request the device closed
const httpError = (error) => {
  const status = typeof error?.getStatus === 'function' ? error.getStatus() : undefined;
  if (status === undefined) return error;
  const body = error.getResponse();
  return Object.assign(new Error(`${status} ${body.code}`), { statusCode: status, code: body.code, ...body });
};
const call = async (work) => {
  try {
    return plain(await work());
  } catch (error) {
    throw httpError(error);
  }
};
const api = {
  sparkIdentityChallenge: (request) => call(() => service.issueIdentityChallenge(ACCOUNT, request.identityPublicKey, request.purpose)),
  sparkStartSession: (request) => call(() => service.startSession(ACCOUNT, request.identityPublicKey, request)),
  sparkEndSession: () => call(() => service.endSession(ACCOUNT)),
  sparkState: () => call(() => service.state(ACCOUNT)),
  sparkSignRequests: async (waitSeconds) => {
    const answer = await call(() => service.signRequests(ACCOUNT, Math.min(waitSeconds ?? 0, 2)));
    for (const request of answer.requests) {
      if (!signRequests.has(request.id)) {
        signRequests.set(request.id, { method: request.method, job: request.job, jobRef: request.jobRef, context: request.request?.context });
      }
    }
    return answer;
  },
  sparkAnswerSignRequest: async (id, request) => {
    outcomes.push({ ...signRequests.get(id), id, outcome: 'answered' });
    return call(() => service.answerSignRequest(ACCOUNT, id, request.answer));
  },
  sparkRefuseSignRequest: async (id, request) => {
    outcomes.push({ ...signRequests.get(id), id, outcome: 'refused', code: request.code });
    log('DEVICE REFUSED', signRequests.get(id)?.method, signRequests.get(id)?.job, request.code);
    return call(() => service.refuseSignRequest(ACCOUNT, id, request.code));
  },
  sparkPayments: (query = {}) => call(() => service.payments(ACCOUNT, query.offset, query.limit)),
  sparkCreateReceive: (request) => call(() => service.createReceive(ACCOUNT, request)),
  sparkReceive: (id) => call(() => service.receive(ACCOUNT, id)),
  // The store, not the service: this branch's endpoint takes mainnet destinations only.
  sparkCreateSend: async (request) => {
    const stored = await endpointStore.createSend(
      ACCOUNT,
      { destination: request.destination, amountSats: request.amountSats ?? null, clientRequestId: request.clientRequestId ?? null, fiat: null },
      10,
    );
    return call(() => service.send(ACCOUNT, stored.row.id));
  },
  sparkSends: (query = {}) => call(() => service.sends(ACCOUNT, query.open === true)),
  sparkSend: (id) => call(() => service.send(ACCOUNT, id)),
  sparkSignSend: (id, request) => call(() => service.signSend(ACCOUNT, id, request.signature)),
  sparkRefuseSend: (id, request) => call(() => service.refuseSend(ACCOUNT, id, request.code)),
  sparkRenewSend: (id) => call(() => service.renewSend(ACCOUNT, id)),
  sparkConfirmSend: (id) => call(() => service.confirmSend(ACCOUNT, id)),
};
const apiProxy = new Proxy(api, {
  get(target, name) {
    if (name in target || typeof name === 'symbol' || name === 'then') return target[name];
    return (...args) => {
      log('API METHOD NOT PROVIDED', String(name), JSON.stringify(args).slice(0, 200));
      throw new Error(`api method ${String(name)} not provided`);
    };
  },
});

// --- The sync service of this branch ---------------------------------------------------------------------------------
const syncDb = SyncDatabase.connect(DB_URL, { info() {}, warn() {}, error() {} });
const storage = SyncDatabase.connect(STORAGE_URL, { info() {}, warn() {}, error() {} });
const syncLog = {
  info: (message, fields) => log('sync', message, JSON.stringify(fields ?? {})),
  warn: (message, fields) => log('sync WARN', message, JSON.stringify(fields ?? {}, (_k, v) => (v instanceof Error ? v.message : v))),
  error: (message, fields) => log('sync ERROR', message, JSON.stringify(fields ?? {})),
};
const bridge = new SignBridge(new SignRequestStore(syncDb), { signTimeoutMs: 60_000, loginSignTimeoutMs: 30_000 });
const captures = []; // every answer of the coordinator to the claim leaf query
const claimFetch = async (url, init) => {
  const response = await fetch(url, init);
  const body = Buffer.from(await response.arrayBuffer());
  captures.push({
    at: new Date().toISOString(),
    url,
    requestBody: Buffer.from(init.body).toString('hex'),
    status: response.status,
    grpcStatusHeader: response.headers.get('grpc-status'),
    contentType: response.headers.get('content-type'),
    body: body.toString('hex'),
  });
  return new Response(new Uint8Array(body), { status: response.status, headers: response.headers });
};
const chain = {
  getAddressUtxos: async () => [],
  getAddressTxos: async () => [],
  getTransactionStatus: async () => ({ confirmed: false }),
  tipHeight: async () => (await (await fetch('http://127.0.0.1:18443/rest/chaininfo.json')).json()).blocks,
  getTransactionHex: async () => {
    throw new Error('not served');
  },
  getOutspend: async () => ({ spent: false }),
  broadcastTransaction: async () => undefined,
  recommendedFees: async () => ({ fastestFee: 2, halfHourFee: 2, hourFee: 1, economyFee: 1, minimumFee: 1 }),
};
const wallets = new SparkWallets({
  config: {
    enabled: true,
    storage: { kind: 'postgres', url: STORAGE_URL },
    sessionLiveSeconds: 60,
    sessionIntervalMs: 2000,
    syncIntervalMs: 5000,
    requestIntervalMs: 1000,
    signTimeoutMs: 60_000,
    loginSignTimeoutMs: 30_000,
    packageLifetimeMs: 300_000,
    requestTimeoutMs: 600_000,
    maxParallelOpens: 4,
    maxOpenWallets: 10,
  },
  // The SDK module as it is, with the configuration of the local network instead of a hosted one.
  loader: { load: async () => ({ ...sdk, SdkBuilder: sdk.SdkBuilder, defaultServerConfig: localConfig }) },
  bridge,
  store: new SparkSyncStore(syncDb),
  chain,
  log: syncLog,
  leaves: new PostgresLeafStore(storage),
  claimLeaves: claimLeafSources(storage, claimFetch),
});
let stopped = false;
const every = (ms, work) =>
  (async () => {
    while (!stopped) {
      await work().catch((error) => log('job error', error.message));
      await sleep(ms);
    }
  })();
every(2000, () => wallets.reconcile());
every(1000, async () => {
  await syncDb.query(`UPDATE "spark_sign_request" SET "status" = 'expired' WHERE "status" = 'pending' AND "expires_at" <= now()`);
  await wallets.requests();
});
every(5000, () => wallets.syncAll());
const notify = new Pool({ connectionString: DB_URL, max: 1 });
const listener = await notify.connect();
await listener.query('LISTEN spark_sign_answer');
listener.on('notification', () => bridge.wake());

// --- The helper wallet: the SDK with its own local signer, the payer --------------------------------------------------
rmSync('/root/live/helper', { recursive: true, force: true });
const helperConfig = sdk.defaultConfig('regtest');
helperConfig.sparkConfig = sdk.parseSparkConfig(sparkConfigText);
helperConfig.lnurlDomain = undefined;
helperConfig.useDefaultExternalInputParsers = false;
// No hosted service: the default configuration names Breez's data-sync server.
helperConfig.realTimeSyncServerUrl = undefined;
// The operators of the local network (breez/spark b54845c6) take refunds with an anchor only; with a local signer
// SDK 0.28.3 would send anchorless ones for the fee ladder (with a remote signer the SDK has the ladder off).
helperConfig.watchtowerFeeLadderEnabled = false;
const { sparkFiatService, sparkLnurlClient } = dist('sync/spark/spark-chain-service');
const helperBuilder = await sdk.SdkBuilder.new(helperConfig, { type: 'mnemonic', mnemonic: device.newMnemonic() })
  .withChainService(chain)
  .withFiatService(sparkFiatService)
  .withLnurlClient(sparkLnurlClient)
  .withDefaultStorage('/root/live/helper');
const helper = await helperBuilder.build();
log('helper wallet built');
const helperBalance = async () => Number((await helper.getInfo({ ensureSynced: false })).balanceSats);
const helperInvoice = await helper.receivePayment({ paymentMethod: { type: 'bolt11Invoice', description: 'fund helper', amountSats: 32_768 } });
log('helper invoice issued');
await alice('/pay', { invoice: helperInvoice.paymentRequest });
log('Alice paid the helper invoice');
await until(
  'helper funded',
  async () => {
    await Promise.race([helper.syncWallet({}), sleep(20_000)]);
    const sats = await helperBalance();
    log('helper balance', sats);
    return sats;
  },
  (sats) => sats >= 32_768,
  240_000,
);
log('helper funded with', await helperBalance(), 'sats over Lightning from Alice');

// --- The device session -----------------------------------------------------------------------------------------------
const session = new device.SparkDeviceSession({
  network: 'regtest',
  env: 'loc',
  enabled: true,
  localSspIdentityPublicKey: sparkConfig.sspConfig.identityPublicKey,
  localOperators: {
    threshold: sparkConfig.threshold,
    operators: sparkConfig.signingOperators.map((o) => ({ id: o.id, identifier: o.identifier, identityPublicKey: o.identityPublicKey })),
  },
  api: apiProxy,
  token: 'in-process',
  accountId: ACCOUNT,
  paymentConfirmation: device.PAYMENT_CONFIRMATION_DISABLED,
  // The package's own loader imports the browser build; in Node the device signs with the Node build of the same
  // SDK 0.28.3 (its local signers, `defaultExternalSigners`).
  loader: new device.SparkSdkLoader(async () => sdk),
});
for (const event of ['state', 'error', 'signRequest']) {
  try {
    session.on(event, (payload) => event !== 'signRequest' && log('device', event, JSON.stringify(payload)));
  } catch {
    // An event this version of the package does not have.
  }
}
await session.connect(keys);
setTimeout(() => log('device session state', JSON.stringify(session.sessionState)), 8000);
const walletState = () => service.state(ACCOUNT);
await until('wallet ready', walletState, (state) => state.wallet.status === 'ready' && state.wallet.syncedAt !== null, 180_000);
log('wallet under test open; sign requests so far:', outcomes.map((o) => `${o.method}:${o.outcome}`).join(' '));
const balance = async () => (await walletState()).wallet.balanceSats ?? 0;
const mark = () => outcomes.length;
const since = (from) => outcomes.slice(from).map((o) => ({ method: o.method, job: o.job, outcome: o.outcome, code: o.code, context: o.context ? `${o.context.purpose}:${o.context.leaves.length}` : undefined }));
const result = { provenance: {}, steps: {} };

// (1a) An incoming Spark transfer ---------------------------------------------------------------------------------------
let from = mark();
const address = await session.receive({ method: 'sparkAddress' });
log('spark address of the wallet under test', address.paymentRequest);
const prepared = await helper.prepareSendPayment({ paymentRequest: { type: 'input', input: address.paymentRequest }, amount: 32_768n });
await helper.sendPayment({ prepareResponse: prepared });
await until('spark transfer claimed', balance, (sats) => sats === 32_768, 180_000);
result.steps.sparkTransfer = { received: 32_768, balance: await balance(), signRequests: since(from) };
log('(1a) Spark transfer of 32,768 sats claimed;', JSON.stringify(result.steps.sparkTransfer.signRequests));

// (1b) An incoming Lightning payment ------------------------------------------------------------------------------------
from = mark();
const invoice = await session.receive({ method: 'bolt11', amountSats: 50_000, description: 'live' });
await alice('/pay', { invoice: invoice.paymentRequest });
await until('lightning payment claimed', balance, (sats) => sats === 82_768, 180_000);
result.steps.lightningReceive = { received: 50_000, balance: await balance(), signRequests: since(from) };
log('(1b) Lightning payment of 50,000 sats claimed;', JSON.stringify(result.steps.lightningReceive.signRequests));

// (3) Fixtures: the stored TreeNode of leaves the wallet holds now, as the SDK wrote them -------------------------------
const stored = await storageAdmin.query(`SELECT id, status, data FROM brz_tree_leaves WHERE user_id = $1 ORDER BY (data->>'value')::bigint`, [Buffer.from(identityHex, 'hex')]);
log('leaves of the wallet:', stored.rows.map((row) => row.data.value).join(' '));
writeFileSync(`${OUT}/tree-leaves.json`, JSON.stringify(stored.rows, null, 1));
writeFileSync(`${OUT}/claim-queries.json`, JSON.stringify(captures, null, 1));

// (2) A send that needs a swap, through the confirm step ----------------------------------------------------------------
let send;
let payInvoice;
for (const sats of [10_001, 10_003, 9_999, 7_777, 12_345, 5_001]) {
  payInvoice = (await alice('/invoice', { sats, description: 'swap' })).invoice;
  from = mark();
  const created = await api.sparkCreateSend({ destination: payInvoice.toLowerCase(), clientRequestId: randomUUID() });
  // The device session of fbd0fce7 has no step for a send that waits for its swap: it is told here what its
  // `send()` would tell it, that this device started the send (see the report).
  session.boundSends.set(created.id, { confirmed: false });
  send = await until('send prepared', () => api.sparkSend(created.id), (row) => row.status !== 'requested', 60_000);
  log('send of', sats, 'sats:', send.status, 'package', send.package ? 'yes' : 'no', 'swap', JSON.stringify(send.swap), 'error', send.errorCode);
  if (send.status === 'prepared' && send.swap) break;
  if (send.status === 'prepared') await api.sparkRefuseSend(send.id, { code: 'user-declined' });
  send = undefined;
}
if (!send) throw new Error('no send needed a swap');
result.steps.swapPrepared = { amountSat: send.amountSat, feeSat: send.feeSat, swap: send.swap, signRequestsBeforeConfirmation: since(from) };
// Nothing is swapped before the confirmation: wait and look.
await sleep(5000);
const idle = since(from).filter((o) => o.method === 'prepareTransfer');
result.steps.swapPrepared.prepareTransferBeforeConfirmation = idle.length;
// The user's yes: the device binds the send (amount plus fee), then the route is called.
const totalSats = send.amountSat + send.feeSat;
session.boundSends.set(send.id, { confirmed: true, totalSats, swapped: false });
const confirmed = await api.sparkConfirmSend(send.id);
log('confirmed', JSON.stringify(confirmed.swap));
const again = await api.sparkConfirmSend(send.id);
result.steps.confirmTwice = { first: confirmed.swap, second: again.swap };
send = await until('package after the swap', () => api.sparkSend(send.id), (row) => row.package !== null || row.status !== 'prepared', 180_000);
result.steps.swap = { status: send.status, errorCode: send.errorCode, hasPackage: send.package !== null, signContext: send.signContext ? `${send.signContext.purpose}:${send.signContext.leaves.length}` : null, signRequests: since(from) };
log('(2) after the swap:', JSON.stringify(result.steps.swap));
writeFileSync(`${OUT}/claim-queries.json`, JSON.stringify(captures, null, 1));
if (send.status === 'prepared' && send.package) {
  // The device takes the send up by its request id, checks the package and its sign context, and signs it.
  from = mark();
  const shown = [];
  const sent = await session.send({ destination: payInvoice, clientRequestId: send.clientRequestId }, async (preparedSend) => {
    shown.push(plain(preparedSend));
    return true;
  });
  result.steps.payment = { outcome: sent.outcome, final: sent.final, shown, status: sent.send.status, errorCode: sent.send.errorCode, signRequests: since(from) };
  log('(2) payment:', JSON.stringify(result.steps.payment));
  const paid = await alice('/payment', { invoice: payInvoice }).catch((error) => ({ error: error.message }));
  result.steps.payment.alice = paid;
  log('Alice says', JSON.stringify(paid));
}
await sleep(6000);
result.steps.finalBalance = await balance();
result.refused = outcomes.filter((o) => o.outcome === 'refused').map((o) => ({ method: o.method, job: o.job, code: o.code }));
result.signRequestCount = outcomes.length;
const after = await storageAdmin.query(`SELECT id, status, data FROM brz_tree_leaves WHERE user_id = $1 ORDER BY (data->>'value')::bigint`, [Buffer.from(identityHex, 'hex')]);
writeFileSync(`${OUT}/tree-leaves-after.json`, JSON.stringify(after.rows, null, 1));
writeFileSync(`${OUT}/claim-queries.json`, JSON.stringify(captures, null, 1));
writeFileSync(`${OUT}/result.json`, JSON.stringify(result, null, 1));
log('RESULT', JSON.stringify(result, null, 1));
stopped = true;
await session.disconnect().catch(() => undefined);
bridge.stop();
await wallets.closeAll().catch(() => undefined);
await helper.disconnect().catch(() => undefined);
process.exit(0);
