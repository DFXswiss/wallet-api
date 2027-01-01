import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { SparkFamilyGuard } from '../../src/spark/spark-family.guard';
import { SparkIdentityProof, SparkIdentityProofs } from '../../src/spark/spark-identity-proof';
import { SparkReceiveNetworkGuard, SparkSendNetworkGuard } from '../../src/spark/spark-network.guard';
import { SparkController, clientGone } from '../../src/spark/spark.controller';
import { SparkSendView, SparkSendWait, SparkService } from '../../src/spark/spark.service';
import { WalletErrors, walletError } from '../../src/common/wallet-error';
import type { SparkStore } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { pollUntil } from '../support/poll';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { BOLT11_INVOICE } from './bolt11.fixtures';
import { ANSWER_LIMIT_BYTES, LEAF_SWAP_ANSWER_BYTES, answerOfBytes, serializedBytes } from './spark-answer.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn, networksWith } from '../wallet-networks.fixtures';

const ACCOUNT = 'account-1';
const ID = '00000000-0000-4000-8000-000000000002';
const IDENTITY = `02${'ab'.repeat(32)}`;

type FakeService = { [K in keyof SparkService]: jest.Mock };

const PROOF = { challenge: 'ab'.repeat(32), signature: 'cd'.repeat(64) };

function fakeService(): FakeService {
  return {
    issueIdentityChallenge: jest.fn(async () => ({ challenge: PROOF.challenge })),
    startSession: jest.fn(async () => ({ session: null })),
    endSession: jest.fn(async () => undefined),
    state: jest.fn(async () => ({ session: null })),
    startRefresh: jest.fn(async () => ({ refresh: { id: ID, status: 'running' }, joined: false })),
    signRequests: jest.fn(async () => ({ requests: [] })),
    answerSignRequest: jest.fn(async () => undefined),
    refuseSignRequest: jest.fn(async () => undefined),
    payments: jest.fn(async () => ({ payments: [] })),
    createReceive: jest.fn(async () => ({ id: ID })),
    receive: jest.fn(async () => ({ id: ID })),
    createSend: jest.fn(async () => ({ id: ID })),
    send: jest.fn(async () => ({ id: ID })),
    awaitSend: jest.fn(async () => ({ id: ID })),
    signSend: jest.fn(async () => ({ id: ID })),
    refuseSend: jest.fn(async () => ({ id: ID })),
    renewSend: jest.fn(async () => ({ id: ID })),
    confirmSend: jest.fn(async () => ({ id: ID })),
    beginConfirmation: jest.fn(async () => ({ kind: 'passkey', sendId: ID })),
    sends: jest.fn(async () => ({ sends: [{ id: ID }] })),
  };
}

/** The session of the token of `request` and its expiry, as `SessionAccountService.session` names them. */
const SESSION = '00000000-0000-4000-8000-0000000000e1';
// On the clock the real service of these tests uses (`Date.now`): the token expires 12 hours after the tests start.
const EXPIRES_AT = Date.now() + 12 * 60 * 60 * 1000;
const session = () => jest.fn(async () => ({ id: SESSION, expiresAt: EXPIRES_AT }));

async function start(
  families: WalletFamilies,
  service: FakeService,
  accounts: object = { requireAccountId: jest.fn(async () => ACCOUNT), session: session() },
  networks: WalletNetworks = allNetworksOn(),
) {
  const moduleRef = await Test.createTestingModule({
    controllers: [SparkController],
    providers: [
      { provide: WalletNetworks, useValue: networks },
      { provide: WalletFamilies, useValue: families },
      { provide: SessionAccountService, useValue: accounts },
      { provide: SparkService, useValue: service },
      SessionGuard,
      SparkFamilyGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

// Every row has three values: with fewer values than parameters, Jest would pass a `done` callback as the body.
const ROUTES: [string, string, unknown][] = [
  ['POST', '/v1/wallet/spark/identity-challenge', { identityPublicKey: IDENTITY, purpose: 'session' }],
  ['PUT', '/v1/wallet/spark/session', { identityPublicKey: IDENTITY, ...PROOF }],
  ['DELETE', '/v1/wallet/spark/session', undefined],
  ['GET', '/v1/wallet/spark/state', undefined],
  ['POST', '/v1/wallet/spark/refresh', undefined],
  ['GET', '/v1/wallet/spark/sign-requests', undefined],
  ['POST', `/v1/wallet/spark/sign-requests/${ID}/answer`, { answer: {} }],
  ['POST', `/v1/wallet/spark/sign-requests/${ID}/refusal`, { code: 'policy' }],
  ['GET', '/v1/wallet/spark/payments', undefined],
  ['POST', '/v1/wallet/spark/receive', { method: 'bolt11' }],
  ['GET', `/v1/wallet/spark/receive/${ID}`, undefined],
  ['POST', '/v1/wallet/spark/send', { destination: 'x' }],
  ['GET', `/v1/wallet/spark/send/${ID}`, undefined],
  ['POST', `/v1/wallet/spark/send/${ID}/signature`, { signature: {} }],
  ['POST', `/v1/wallet/spark/send/${ID}/refusal`, { code: 'policy' }],
  ['POST', `/v1/wallet/spark/send/${ID}/renew`, undefined],
  ['POST', `/v1/wallet/spark/send/${ID}/confirm`, undefined],
  ['GET', '/v1/wallet/spark/sends', undefined],
];

function request(baseUrl: string, method: string, path: string, body?: unknown, session = true, signal?: AbortSignal) {
  const headers: Record<string, string> = {};
  if (session) {
    headers.authorization = 'Bearer token';
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

// Feature `transactionPasskeyConfirmation` with the real service: a prepared send is confirmed with the passkey before
// the device signs anything, after the family check, the session check and the validation of the body.
describe.each([
  ['on', true],
  ['off', false],
])('Spark send confirmation and signature while transactionPasskeyConfirmation is %s', (_state, on) => {
  let app: INestApplication;
  let baseUrl: string;
  const prepared = {
    id: ID,
    destination: VALID_SPARK_ADDRESS,
    amountSats: 1000,
    clientRequestId: null,
    fiat: null,
    lnurl: null,
    status: 'prepared',
    package: { type: 'transfer' },
    signContext: null,
    swapSats: null,
    confirmedAt: null,
    passkeyConfirmation: null,
    amountSat: 1000,
    feeSat: 0,
    target: null,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(),
    preparedAt: new Date(),
    signedAt: null,
    publishedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    updatedAt: new Date(),
  };
  const store = {
    createSend: jest.fn(async () => undefined),
    confirmSend: jest.fn(async () => false),
    confirmSendWith: jest.fn(async () => undefined),
    signSend: jest.fn(async () => false),
    send: jest.fn(async () => prepared),
  };

  beforeAll(async () => {
    const service = new SparkService(
      store as unknown as SparkStore,
      featuresWith({ transactionPasskeyConfirmation: on }),
    );
    ({ app, baseUrl } = await start(allFamiliesOn(), service as unknown as FakeService));
  });
  afterAll(() => app?.close());
  beforeEach(() => jest.clearAllMocks());

  it('POST send/:id/confirm', async () => {
    const response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/confirm`, {});
    const answer = await response.json();
    if (on) {
      // Without a confirmation nothing is confirmed: the device signs nothing.
      expect(response.status).toBe(403);
      expect(answer).toMatchObject({ code: 'TransactionConfirmationRequired', retryable: false });
      expect(store.confirmSendWith).not.toHaveBeenCalled();
    } else {
      expect(response.status).toBe(201);
      expect(answer).toMatchObject({ id: ID, status: 'prepared' });
    }
  });

  it('POST send/:id/signature', async () => {
    const response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/signature`, {
      signature: { type: 'transfer' },
    });
    const answer = await response.json();
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer' }, on, undefined);
    if (on) {
      expect(response.status).toBe(403);
      expect(answer).toMatchObject({ code: 'TransactionConfirmationRequired' });
    } else {
      // The store's answer of the fake (not signed) for a package that is still prepared: it ran out.
      expect(response.status).toBe(410);
      expect(answer).toMatchObject({ code: 'SparkRequestExpired' });
    }
  });

  it('checks the session and the body first', async () => {
    expect((await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/confirm`, {}, false)).status).toBe(401);
    expect((await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/signature`, {})).status).toBe(400);
    expect(store.send).not.toHaveBeenCalled();
  });
});

// One unsettled send per invoice and account, with the real service and the real filter. The store answers as the unique
// index of the open invoices does (test/spark/spark.db-spec.ts covers its SQL): no second row for the same invoice.
describe('POST /v1/wallet/spark/send to an invoice that has an open send', () => {
  let app: INestApplication;
  let baseUrl: string;
  const OTHER_ACCOUNT = 'account-2';
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT), session: session() };
  const rows: { accountId: string; id: string; destination: string }[] = [];
  const openSend = (accountId: string, destination: string) =>
    rows.find((row) => row.accountId === accountId && row.destination === destination);
  const store = {
    createSend: jest.fn(async (accountId: string, { destination }: { destination: string }) => {
      if (openSend(accountId, destination)) {
        return undefined;
      }
      const id = `00000000-0000-4000-8000-0000000000a${rows.length + 1}`;
      rows.push({ accountId, id, destination });
      return { created: true, row: { id, destination, status: 'requested', fiat: null, lnurl: null, swapSats: null } };
    }),
    unsettledSendTo: jest.fn(async (accountId: string, destination: string) => openSend(accountId, destination)?.id),
  };

  beforeAll(async () => {
    const service = new SparkService(store as unknown as SparkStore, featuresWith({}));
    ({ app, baseUrl } = await start(allFamiliesOn(), service as unknown as FakeService, accounts));
  });
  afterAll(() => app?.close());

  it('answers 409 SparkInvoiceSendOpen with the id of that send, and only to the account that owns it', async () => {
    const send = () => request(baseUrl, 'POST', '/v1/wallet/spark/send', { destination: BOLT11_INVOICE });
    const first = await send();
    expect(first.status).toBe(201);
    const { id } = (await first.json()) as { id: string };

    const second = await send();
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      statusCode: 409,
      code: 'SparkInvoiceSendOpen',
      message: 'SparkInvoiceSendOpen',
      sendId: id,
    });

    // Another account pays the same invoice with a send of its own and learns nothing of the first one.
    accounts.requireAccountId.mockResolvedValueOnce(OTHER_ACCOUNT);
    const other = await send();
    expect(other.status).toBe(201);
    expect(((await other.json()) as { id: string }).id).not.toBe(id);
  });
});

describe('Spark routes while the spark family is off', () => {
  let app: INestApplication;
  let baseUrl: string;
  const service = fakeService();
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };

  beforeAll(async () => ({ app, baseUrl } = await start(launchFamilies(), service, accounts)));
  afterAll(() => app?.close());

  it.each(ROUTES)('%s %s answers 403 WalletFamilyDisabled and touches nothing', async (method, path, body) => {
    // With and without a session: the family check comes before the token check and the account lookup.
    for (const session of [true, false]) {
      const response = await request(baseUrl, method, path, body, session);
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ code: 'WalletFamilyDisabled' });
    }
    expect(accounts.requireAccountId).not.toHaveBeenCalled();
    for (const call of Object.values(service)) {
      expect(call).not.toHaveBeenCalled();
    }
  });
});

describe('Spark routes while the spark family is on', () => {
  let app: INestApplication;
  let baseUrl: string;
  let service: FakeService;

  beforeAll(async () => {
    service = fakeService();
    ({ app, baseUrl } = await start(allFamiliesOn(), service));
  });
  afterAll(() => app?.close());
  beforeEach(() => {
    for (const call of Object.values(service)) {
      call.mockClear();
    }
  });

  it.each(ROUTES)('%s %s needs a wallet session', async (method, path, body) => {
    const response = await request(baseUrl, method, path, body, false);
    expect(response.status).toBe(401);
  });

  it('issues identity challenges for both purposes', async () => {
    for (const purpose of ['address', 'session']) {
      const response = await request(baseUrl, 'POST', '/v1/wallet/spark/identity-challenge', {
        identityPublicKey: IDENTITY,
        purpose,
      });
      expect(response.status).toBe(201);
      expect(service.issueIdentityChallenge).toHaveBeenLastCalledWith(ACCOUNT, IDENTITY, purpose);
    }
  });

  it.each([
    ['no purpose', { identityPublicKey: IDENTITY }],
    ['another purpose', { identityPublicKey: IDENTITY, purpose: 'login' }],
    ['a short key', { identityPublicKey: '02ab', purpose: 'session' }],
  ])('refuses a challenge with %s', async (_label, body) => {
    const response = await request(baseUrl, 'POST', '/v1/wallet/spark/identity-challenge', body);
    expect(response.status).toBe(400);
    expect(service.issueIdentityChallenge).not.toHaveBeenCalled();
  });

  it('starts the session with the proof, and ends it', async () => {
    let response = await request(baseUrl, 'PUT', '/v1/wallet/spark/session', { identityPublicKey: IDENTITY, ...PROOF });
    expect(response.status).toBe(200);
    expect(service.startSession).toHaveBeenCalledWith(ACCOUNT, IDENTITY, PROOF);
    response = await request(baseUrl, 'DELETE', '/v1/wallet/spark/session');
    expect(response.status).toBe(204);
    expect(service.endSession).toHaveBeenCalledWith(ACCOUNT);
  });

  it.each([
    ['no key', { ...PROOF }],
    ['an uncompressed key', { identityPublicKey: `04${'ab'.repeat(32)}`, ...PROOF }],
    ['a short key', { identityPublicKey: '02ab', ...PROOF }],
    [
      'a DER signature',
      { identityPublicKey: IDENTITY, challenge: PROOF.challenge, signature: `3044${'00'.repeat(68)}` },
    ],
    ['a short challenge', { identityPublicKey: IDENTITY, challenge: 'ab', signature: PROOF.signature }],
  ])('refuses a session with %s', async (_label, body) => {
    const response = await request(baseUrl, 'PUT', '/v1/wallet/spark/session', body);
    expect(response.status).toBe(400);
    expect(service.startSession).not.toHaveBeenCalled();
  });

  // A missing part of the proof passes validation, as on PUT addresses, so the proof check answers its own code.
  it.each([
    ['no proof', { identityPublicKey: IDENTITY }, { challenge: undefined, signature: undefined }],
    [
      'no signature',
      { identityPublicKey: IDENTITY, challenge: PROOF.challenge },
      { challenge: PROOF.challenge, signature: undefined },
    ],
    [
      'no challenge',
      { identityPublicKey: IDENTITY, signature: PROOF.signature },
      { challenge: undefined, signature: PROOF.signature },
    ],
  ])('answers 400 SparkIdentityProofRequired for a session with %s', async (_label, body, proof) => {
    const challenges = { issueIdentityChallenge: jest.fn(), takeIdentityChallenge: jest.fn() };
    service.startSession.mockImplementation((account: string, identity: string, given: SparkIdentityProof) =>
      new SparkIdentityProofs(challenges).verify(account, 'session', identity, given),
    );
    const response = await request(baseUrl, 'PUT', '/v1/wallet/spark/session', body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      statusCode: 400,
      code: 'SparkIdentityProofRequired',
      message: 'SparkIdentityProofRequired',
    });
    expect(service.startSession).toHaveBeenCalledWith(ACCOUNT, IDENTITY, proof);
    expect(challenges.takeIdentityChallenge).not.toHaveBeenCalled();
  });

  it('starts a refresh without a body, and names the seconds to wait at the limit', async () => {
    const started = await request(baseUrl, 'POST', '/v1/wallet/spark/refresh');
    expect(started.status).toBe(202);
    expect(await started.json()).toEqual({ refresh: { id: ID, status: 'running' }, joined: false });
    expect(service.startRefresh).toHaveBeenCalledWith(ACCOUNT);

    service.startRefresh.mockRejectedValueOnce(WalletErrors.sparkRefreshRateLimited(41));
    const limited = await request(baseUrl, 'POST', '/v1/wallet/spark/refresh');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('41');
    expect(await limited.json()).toMatchObject({ code: 'SparkRefreshRateLimited', retryAfter: 41 });

    service.startRefresh.mockRejectedValueOnce(WalletErrors.sparkSessionRequired());
    const without = await request(baseUrl, 'POST', '/v1/wallet/spark/refresh');
    expect(without.status).toBe(409);
    expect(await without.json()).toMatchObject({ code: 'SparkSessionRequired' });
  });

  it('reads the state', async () => {
    const response = await request(baseUrl, 'GET', '/v1/wallet/spark/state');
    expect(response.status).toBe(200);
    expect(service.state).toHaveBeenCalledWith(ACCOUNT);
  });

  it('polls sign requests with and without a wait', async () => {
    await request(baseUrl, 'GET', '/v1/wallet/spark/sign-requests');
    expect(service.signRequests).toHaveBeenLastCalledWith(ACCOUNT, 0, expect.any(AbortSignal));
    expect((service.signRequests.mock.calls.at(-1) as unknown as [string, number, AbortSignal])[2].aborted).toBe(false);
    await request(baseUrl, 'GET', '/v1/wallet/spark/sign-requests?waitSeconds=25');
    expect(service.signRequests).toHaveBeenLastCalledWith(ACCOUNT, 25, expect.anything());
  });

  it.each(['26', '-1', 'soon'])('refuses the wait %s', async (wait) => {
    const response = await request(baseUrl, 'GET', `/v1/wallet/spark/sign-requests?waitSeconds=${wait}`);
    expect(response.status).toBe(400);
    expect(service.signRequests).not.toHaveBeenCalled();
  });

  it('tells a long poll that the client has gone', async () => {
    let signal: { aborted: boolean } | undefined;
    let release: () => void = () => undefined;
    service.signRequests.mockImplementationOnce((_account, _wait, given) => {
      signal = given;
      return new Promise((resolve) => {
        release = () => resolve({ requests: [] });
      });
    });
    const controller = new AbortController();
    const pending = request(
      baseUrl,
      'GET',
      '/v1/wallet/spark/sign-requests?waitSeconds=25',
      undefined,
      true,
      controller.signal,
    );
    try {
      await pollUntil(() => signal !== undefined);
      expect(signal?.aborted).toBe(false);
      controller.abort();
      await expect(pending).rejects.toThrow();
      await pollUntil(() => signal?.aborted === true);
    } finally {
      // Also when a wait ended with the test: the request ends and the long poll answers, so the application can close.
      controller.abort();
      release();
      await pending.catch(() => undefined);
    }
  });

  it('answers and refuses a sign request', async () => {
    let response = await request(baseUrl, 'POST', `/v1/wallet/spark/sign-requests/${ID}/answer`, {
      answer: [{ share: 'ab' }],
    });
    expect(response.status).toBe(204);
    expect(service.answerSignRequest).toHaveBeenCalledWith(ACCOUNT, ID, [{ share: 'ab' }]);
    response = await request(baseUrl, 'POST', `/v1/wallet/spark/sign-requests/${ID}/refusal`, {
      code: 'user-declined',
    });
    expect(response.status).toBe(204);
    expect(service.refuseSignRequest).toHaveBeenCalledWith(ACCOUNT, ID, 'user-declined');
  });

  it.each([
    ['an id that is not a UUID', '/v1/wallet/spark/sign-requests/1/answer', { answer: {} }],
    ['no answer', `/v1/wallet/spark/sign-requests/${ID}/answer`, {}],
    ['a free-text refusal', `/v1/wallet/spark/sign-requests/${ID}/refusal`, { code: 'I do not want this' }],
    ['a refusal without code', `/v1/wallet/spark/sign-requests/${ID}/refusal`, {}],
  ])('refuses %s', async (_label, path, body) => {
    const response = await request(baseUrl, 'POST', path, body);
    expect(response.status).toBe(400);
    expect(service.answerSignRequest).not.toHaveBeenCalled();
    expect(service.refuseSignRequest).not.toHaveBeenCalled();
  });

  it('lists payments with the default page and a given one', async () => {
    await request(baseUrl, 'GET', '/v1/wallet/spark/payments');
    expect(service.payments).toHaveBeenLastCalledWith(ACCOUNT, undefined, undefined);
    await request(baseUrl, 'GET', '/v1/wallet/spark/payments?offset=20&limit=10');
    expect(service.payments).toHaveBeenLastCalledWith(ACCOUNT, 20, 10);
  });

  it.each(['limit=0', 'limit=101', 'offset=-1', 'offset=10001'])('refuses the page %s', async (query) => {
    const response = await request(baseUrl, 'GET', `/v1/wallet/spark/payments?${query}`);
    expect(response.status).toBe(400);
  });

  it('creates and reads a receive request', async () => {
    let response = await request(baseUrl, 'POST', '/v1/wallet/spark/receive', {
      method: 'bolt11',
      amountSats: 1000,
      description: 'tea',
    });
    expect(response.status).toBe(201);
    expect(service.createReceive).toHaveBeenCalledWith(ACCOUNT, {
      method: 'bolt11',
      amountSats: 1000,
      description: 'tea',
    });
    response = await request(baseUrl, 'GET', `/v1/wallet/spark/receive/${ID}`);
    expect(response.status).toBe(200);
    expect(service.receive).toHaveBeenCalledWith(ACCOUNT, ID);
  });

  it('hands an amount in fiat of a receive request to the service as it came', async () => {
    const response = await request(baseUrl, 'POST', '/v1/wallet/spark/receive', {
      method: 'bolt11',
      amountFiat: { amount: '10.50', currency: 'chf' },
    });
    expect(response.status).toBe(201);
    expect(service.createReceive).toHaveBeenCalledWith(ACCOUNT, {
      method: 'bolt11',
      amountFiat: { amount: '10.50', currency: 'chf' },
    });
  });

  it.each([
    ['an amount in fiat that is no object', { method: 'bolt11', amountFiat: '10.50' }],
    ['another method', { method: 'onchain' }],
    ['a zero amount', { method: 'bolt11', amountSats: 0 }],
    ['a fractional amount', { method: 'bolt11', amountSats: 1.5 }],
    ['more than 21 million BTC', { method: 'bolt11', amountSats: 2_100_000_000_000_001 }],
    ['a description too long for an invoice', { method: 'bolt11', description: 'x'.repeat(640) }],
  ])('refuses a receive request with %s', async (_label, body) => {
    const response = await request(baseUrl, 'POST', '/v1/wallet/spark/receive', body);
    expect(response.status).toBe(400);
    expect(service.createReceive).not.toHaveBeenCalled();
  });

  it('creates, reads and signs a send request', async () => {
    let response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', { destination: 'lnbc1', amountSats: 5 });
    expect(response.status).toBe(201);
    expect(service.createSend).toHaveBeenCalledWith(ACCOUNT, { destination: 'lnbc1', amountSats: 5 });
    response = await request(baseUrl, 'GET', `/v1/wallet/spark/send/${ID}`);
    expect(response.status).toBe(200);
    expect(service.send).toHaveBeenCalledWith(ACCOUNT, ID);
    response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/signature`, {
      signature: { type: 'transfer', signed: {} },
    });
    expect(response.status).toBe(201);
    expect(service.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer', signed: {} });
    response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/refusal`, { code: 'user-declined' });
    expect(response.status).toBe(201);
    expect(service.refuseSend).toHaveBeenCalledWith(ACCOUNT, ID, 'user-declined');
  });

  it('reads a send at once without a wait, or with only one of its two values', async () => {
    for (const query of ['', '?waitSeconds=20', '?knownStatus=prepared', '?waitSeconds=0']) {
      const response = await request(baseUrl, 'GET', `/v1/wallet/spark/send/${ID}${query}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: ID });
    }
    expect(service.send.mock.calls).toEqual([
      [ACCOUNT, ID],
      [ACCOUNT, ID],
      [ACCOUNT, ID],
      [ACCOUNT, ID],
    ]);
    expect(service.awaitSend).not.toHaveBeenCalled();
  });

  it('waits for a change of a send with both values', async () => {
    for (const [query, wait, status] of [
      ['waitSeconds=20&knownStatus=prepared', 20, 'prepared'],
      ['knownStatus=requested&waitSeconds=0', 0, 'requested'],
      ['waitSeconds=7&knownStatus=expired', 7, 'expired'],
    ] as const) {
      const response = await request(baseUrl, 'GET', `/v1/wallet/spark/send/${ID}?${query}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: ID });
      expect(service.awaitSend).toHaveBeenLastCalledWith(ACCOUNT, ID, status, wait, {
        session: SESSION,
        expiresAt: EXPIRES_AT,
        signal: expect.any(AbortSignal),
        checkSwitches: expect.any(Function),
        recheck: expect.any(Function),
        checkSend: expect.any(Function),
        waiting: expect.any(Function),
        waited: expect.any(Function),
      });
      const hooks = (service.awaitSend.mock.calls.at(-1) as unknown as unknown[])[4] as SparkSendWait;
      expect(hooks.signal.aborted).toBe(false);
    }
    expect(service.send).not.toHaveBeenCalled();
  });

  it('answers HEAD send/:id at once, without a wait, and takes its query values as before: unchecked', async () => {
    for (const query of ['waitSeconds=20&knownStatus=prepared', 'waitSeconds=21&knownStatus=done']) {
      const response = await request(baseUrl, 'HEAD', `/v1/wallet/spark/send/${ID}?${query}`);
      expect(response.status).toBe(200);
    }
    expect(service.send.mock.calls).toEqual([
      [ACCOUNT, ID],
      [ACCOUNT, ID],
    ]);
    expect(service.awaitSend).not.toHaveBeenCalled();
  });

  it.each([
    ['waitSeconds=21', 'knownStatus=prepared'],
    ['waitSeconds=-1', 'knownStatus=prepared'],
    ['waitSeconds=soon', 'knownStatus=prepared'],
    ['waitSeconds=1.5', 'knownStatus=prepared'],
    ['waitSeconds=', 'knownStatus=prepared'],
    ['waitSeconds=5&waitSeconds=6', 'knownStatus=prepared'],
    ['knownStatus=done', 'waitSeconds=5'],
    ['knownStatus=Prepared', 'waitSeconds=5'],
    ['knownStatus=', 'waitSeconds=5'],
    ['knownStatus=prepared&knownStatus=signed', 'waitSeconds=5'],
  ])('refuses GET send/:id with %s, alone and with %s', async (invalid, valid) => {
    for (const query of [invalid, `${invalid}&${valid}`]) {
      const response = await request(baseUrl, 'GET', `/v1/wallet/spark/send/${ID}?${query}`);
      expect(response.status).toBe(400);
    }
    expect(service.send).not.toHaveBeenCalled();
    expect(service.awaitSend).not.toHaveBeenCalled();
  });

  it('takes a request id and an amount in fiat with a send request', async () => {
    const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
    let response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', {
      destination: 'spark1',
      amountFiat: { amount: '10.50', currency: 'chf' },
      clientRequestId: REQUEST_ID,
      unknown: 'dropped',
    });
    expect(response.status).toBe(201);
    expect(service.createSend).toHaveBeenLastCalledWith(ACCOUNT, {
      destination: 'spark1',
      amountFiat: { amount: '10.50', currency: 'chf' },
      clientRequestId: REQUEST_ID,
    });
    // Both amounts pass the body check, so the service answers its own code for them.
    response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', {
      destination: 'spark1',
      amountSats: 5,
      amountFiat: { amount: '1', currency: 'chf' },
    });
    expect(response.status).toBe(201);
    expect(service.createSend).toHaveBeenLastCalledWith(ACCOUNT, {
      destination: 'spark1',
      amountSats: 5,
      amountFiat: { amount: '1', currency: 'chf' },
    });
    // What amountFiat holds is the service's to check: any JSON object passes.
    response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', { destination: 'spark1', amountFiat: {} });
    expect(response.status).toBe(201);
  });

  it('hands the swap a send pays to the service as it was sent, whatever its shape', async () => {
    const swap = { orderUid: 'Q1', targetAssetId: 'Ethereum:ETH', targetAmount: '0.1' };
    for (const value of [swap, null, 'Q1', [swap]]) {
      const response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', { destination: 'spark1', swap: value });
      expect(response.status).toBe(201);
      expect(service.createSend).toHaveBeenLastCalledWith(ACCOUNT, { destination: 'spark1', swap: value });
    }
  });

  it('lists the sends of the account, all or only the ones that are not final', async () => {
    let response = await request(baseUrl, 'GET', '/v1/wallet/spark/sends');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sends: [{ id: ID }] });
    expect(service.sends).toHaveBeenLastCalledWith(ACCOUNT, false);
    await request(baseUrl, 'GET', '/v1/wallet/spark/sends?open=false');
    expect(service.sends).toHaveBeenLastCalledWith(ACCOUNT, false);
    response = await request(baseUrl, 'GET', '/v1/wallet/spark/sends?open=true');
    expect(response.status).toBe(200);
    expect(service.sends).toHaveBeenLastCalledWith(ACCOUNT, true);
    // The list is no send: `sends` is never read as the id of GET send/:id.
    expect(service.send).not.toHaveBeenCalled();
  });

  it.each(['open=1', 'open=yes', 'open=TRUE', 'open=', 'open=true&open=false'])(
    'refuses the send list with %s',
    async (query) => {
      const response = await request(baseUrl, 'GET', `/v1/wallet/spark/sends?${query}`);
      expect(response.status).toBe(400);
      expect(service.sends).not.toHaveBeenCalled();
    },
  );

  it('confirms a send for the account of the session, with or without a body, and answers the send', async () => {
    service.confirmSend.mockClear();
    let response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/confirm`);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: ID });
    // The session key of the request goes with it: a passkey confirmation is checked for this session.
    expect(service.confirmSend.mock.calls).toEqual([[ACCOUNT, ID, expect.any(String), undefined]]);
    const confirmation = { challengeId: 'c-1', response: { id: 'cred' } };
    response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/confirm`, { confirmation, amountSat: 1 });
    expect(response.status).toBe(201);
    // Of a body only `confirmation` reaches the service: what is confirmed is the send as it is stored.
    expect(service.confirmSend.mock.calls[1]).toEqual([ACCOUNT, ID, expect.any(String), confirmation]);
    response = await request(baseUrl, 'POST', '/v1/wallet/spark/send/x/confirm');
    expect(response.status).toBe(400);
    expect(service.confirmSend).toHaveBeenCalledTimes(2);
  });

  it('renews a send, with or without a body', async () => {
    let response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/renew`);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: ID });
    expect(service.renewSend).toHaveBeenCalledWith(ACCOUNT, ID);
    response = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/renew`, { anything: 1 });
    expect(response.status).toBe(201);
    expect(service.renewSend).toHaveBeenCalledTimes(2);
    response = await request(baseUrl, 'POST', '/v1/wallet/spark/send/x/renew');
    expect(response.status).toBe(400);
    expect(service.renewSend).toHaveBeenCalledTimes(2);
  });

  it('takes the id of a lookup instead of a destination, and a destination with it for the service to refuse', async () => {
    const lookupId = '00000000-0000-4000-8000-0000000000d7';
    let response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', { lookupId });
    expect(response.status).toBe(201);
    expect(service.createSend).toHaveBeenLastCalledWith(ACCOUNT, { lookupId });
    response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', { lookupId, destination: 'lnbc1' });
    expect(response.status).toBe(201);
    expect(service.createSend).toHaveBeenLastCalledWith(ACCOUNT, { lookupId, destination: 'lnbc1' });
    for (const body of [{ lookupId: 'not-a-uuid' }, { lookupId: 7 }, { lookupId, destination: '' }]) {
      response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', body);
      expect(response.status).toBe(400);
    }
    expect(service.createSend).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a request id that is no UUID', { destination: 'x', clientRequestId: 'payment-1' }],
    ['a request id that is a number', { destination: 'x', clientRequestId: 1 }],
    ['an empty request id', { destination: 'x', clientRequestId: '' }],
    ['a fiat amount that is a string', { destination: 'x', amountFiat: '10.50 chf' }],
    ['a fiat amount that is a number', { destination: 'x', amountFiat: 10.5 }],
    ['a fiat amount that is a list', { destination: 'x', amountFiat: [{ amount: '1', currency: 'chf' }] }],
  ])('refuses a send with %s', async (_label, body) => {
    const response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', body);
    expect(response.status).toBe(400);
    expect(service.createSend).not.toHaveBeenCalled();
  });

  it.each([
    ['no destination', '/v1/wallet/spark/send', {}],
    ['an empty destination', '/v1/wallet/spark/send', { destination: '' }],
    ['a blank destination', '/v1/wallet/spark/send', { destination: ' \n ' }],
    ['a refusal without a code', `/v1/wallet/spark/send/${ID}/refusal`, {}],
    ['a refusal with free text', `/v1/wallet/spark/send/${ID}/refusal`, { code: 'I do not want this' }],
    ['a destination too long', '/v1/wallet/spark/send', { destination: 'x'.repeat(2049) }],
    ['a zero amount', '/v1/wallet/spark/send', { destination: 'x', amountSats: 0 }],
    ['no signature', `/v1/wallet/spark/send/${ID}/signature`, {}],
    ['an id that is not a UUID', '/v1/wallet/spark/send/x/signature', { signature: {} }],
  ])('refuses a send with %s', async (_label, path, body) => {
    const response = await request(baseUrl, 'POST', path, body);
    expect(response.status).toBe(400);
    expect(service.createSend).not.toHaveBeenCalled();
    expect(service.signSend).not.toHaveBeenCalled();
    expect(service.refuseSend).not.toHaveBeenCalled();
  });
});

// The networks Spark and Lightning share the one Spark wallet (README.md, "Wallet networks"): its shared routes answer
// while either is on, and a receive, a send and a stored payment of one network are refused only while that network is
// switched off.
describe.each([
  ['Spark', { Spark: false }],
  ['Lightning', { Lightning: false }],
  ['Spark and Lightning', { Spark: false, Lightning: false }],
])('Spark routes while %s is switched off', (_name, off) => {
  const sparkOn = !('Spark' in off);
  const lightningOn = !('Lightning' in off);
  let app: INestApplication;
  let baseUrl: string;
  const service = fakeService();

  beforeAll(async () => {
    ({ app, baseUrl } = await start(allFamiliesOn(), service, undefined, networksWith(off)));
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const NETWORK_OFF = { statusCode: 403, code: 'WalletNetworkDisabled', message: 'WalletNetworkDisabled' };

  it('keeps the shared routes while either network is on', async () => {
    const response = await request(baseUrl, 'GET', '/v1/wallet/spark/state');
    if (sparkOn || lightningOn) {
      expect(response.status).toBe(200);
    } else {
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual(NETWORK_OFF);
      expect(service.state).not.toHaveBeenCalled();
    }
  });

  it.each<[string, unknown, 'Spark' | 'Lightning']>([
    ['/v1/wallet/spark/receive', { method: 'sparkAddress' }, 'Spark'],
    ['/v1/wallet/spark/receive', { method: 'bolt11', amountSats: 1000 }, 'Lightning'],
    ['/v1/wallet/spark/send', { destination: VALID_SPARK_ADDRESS, amountSats: 1000 }, 'Spark'],
    ['/v1/wallet/spark/send', { destination: BOLT11_INVOICE }, 'Lightning'],
  ])('POST %s %j belongs to %s', async (path, body, network) => {
    const on = network === 'Spark' ? sparkOn : lightningOn;
    const response = await request(baseUrl, 'POST', path, body);
    const answer = await response.json();
    if (on) {
      expect(response.status).toBe(201);
    } else {
      expect(response.status).toBe(403);
      expect(answer).toEqual(NETWORK_OFF);
      expect(service.createReceive).not.toHaveBeenCalled();
      expect(service.createSend).not.toHaveBeenCalled();
    }
  });

  it.each<['receive' | 'send', Record<string, string>, 'Spark' | 'Lightning']>([
    ['receive', { method: 'sparkAddress' }, 'Spark'],
    ['receive', { method: 'bolt11' }, 'Lightning'],
    ['send', { destination: VALID_SPARK_ADDRESS }, 'Spark'],
    ['send', { destination: BOLT11_INVOICE }, 'Lightning'],
  ])('reads and signs a stored %s of %j only while %s is on', async (kind, stored, network) => {
    const on = network === 'Spark' ? sparkOn : lightningOn;
    if (!sparkOn && !lightningOn) {
      return; // the shared guard refuses every route first (above)
    }
    service[kind].mockResolvedValue({ id: ID, ...stored });
    const read = await request(baseUrl, 'GET', `/v1/wallet/spark/${kind}/${ID}`);
    expect(read.status).toBe(on ? 200 : 403);
    if (kind === 'send') {
      const signed = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/signature`, { signature: {} });
      expect(signed.status).toBe(on ? 201 : 403);
      expect(service.signSend).toHaveBeenCalledTimes(on ? 1 : 0);
      // The device can always refuse a prepared send, which only closes it.
      const refused = await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/refusal`, { code: 'policy' });
      expect(refused.status).toBe(201);
    }
  });
});

// The guards of `POST receive` and `POST send` take the network from the body (src/spark/spark-network.guard.ts). A
// request without a body, or with a body that is no object, names no network: the guard lets it pass, and the
// validation after it answers as before (400), never 403 `WalletNetworkDisabled`.
describe.each<[string, Record<string, boolean>]>([
  ['Spark', { Spark: false }],
  ['Lightning', { Lightning: false }],
])('Spark payments without a body while %s is switched off', (_name, off) => {
  let app: INestApplication;
  let baseUrl: string;
  const service = fakeService();

  beforeAll(async () => {
    ({ app, baseUrl } = await start(allFamiliesOn(), service, undefined, networksWith(off)));
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('lets a request without a body, or with a body that is no object, pass both guards', () => {
    const networks = networksWith(off);
    for (const body of [undefined, null, '', 'sparkAddress', 42, true]) {
      const context = { switchToHttp: () => ({ getRequest: () => ({ body }) }) } as unknown as ExecutionContext;
      expect(new SparkReceiveNetworkGuard(networks).canActivate(context)).toBe(true);
      expect(new SparkSendNetworkGuard(networks).canActivate(context)).toBe(true);
    }
  });

  it.each([
    ['/v1/wallet/spark/receive', 'createReceive'],
    ['/v1/wallet/spark/send', 'createSend'],
  ] as const)('answers POST %s without a body with the 400 of the validation', async (path, method) => {
    const response = await request(baseUrl, 'POST', path);
    expect(response.status).toBe(400);
    expect(await response.json()).not.toMatchObject({ code: 'WalletNetworkDisabled' });
    expect(service[method]).not.toHaveBeenCalled();
  });
});

// The stored payments of the one Spark wallet: each answered only while its own network is switched on.
describe.each<[string, Record<string, boolean>, string[]]>([
  ['nothing', {}, ['l1', 's1', 't1', 'd1', 'u1']],
  ['Lightning', { Lightning: false }, ['s1', 't1', 'd1']],
  ['Spark', { Spark: false }, ['l1']],
])('GET /v1/wallet/spark/payments while %s is switched off', (_name, off, shown) => {
  let app: INestApplication;
  let baseUrl: string;
  const service = fakeService();

  beforeAll(async () => {
    service.payments.mockResolvedValue({
      payments: [
        { id: 'l1', kind: 'lightning' },
        { id: 's1', kind: 'spark' },
        { id: 't1', kind: 'token' },
        { id: 'd1', kind: 'deposit' },
        // A method this service does not know is answered only while both networks are on.
        { id: 'u1', kind: 'somethingNew' },
      ],
    });
    ({ app, baseUrl } = await start(allFamiliesOn(), service, undefined, networksWith(off)));
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers only the payments of the networks that are on', async () => {
    const response = await request(baseUrl, 'GET', '/v1/wallet/spark/payments');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { payments: { id: string }[] };
    expect(body.payments.map((payment) => payment.id)).toEqual(shown);
  });
});

// The two routes that take a signer's result, with the real SparkService and the request pipeline of src/app-setup.ts
// (the 1 MB JSON body limit included): what the service accepts must also get through the body parser.
describe('Spark answers and signatures over HTTP within the size limit', () => {
  const JSON_BODY_LIMIT_BYTES = 1024 * 1024;
  let app: INestApplication;
  let baseUrl: string;
  const store = {
    closeSignRequest: jest.fn(async () => true),
    signSend: jest.fn(async () => true),
    send: jest.fn(async () => ({ id: ID, status: 'signed', destination: VALID_SPARK_ADDRESS, fiat: null })),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SparkController],
      providers: [
        { provide: WalletNetworks, useValue: allNetworksOn() },
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: SessionAccountService, useValue: { requireAccountId: async () => ACCOUNT } },
        { provide: SparkService, useValue: new SparkService(store as unknown as SparkStore, featuresWith({})) },
        SessionGuard,
        SparkFamilyGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'prd', undefined);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });
  afterAll(() => app?.close());

  // Route, the field of its body, the status of a stored value, and the bytes the body adds around the value.
  const SIZED: [string, string, 'answer' | 'signature', number, number][] = [
    ['an answer', `/v1/wallet/spark/sign-requests/${ID}/answer`, 'answer', 204, 11],
    ['a signature', `/v1/wallet/spark/send/${ID}/signature`, 'signature', 201, 14],
  ];

  function expectStored(field: 'answer' | 'signature', value: unknown, times: number) {
    const call = field === 'answer' ? store.closeSignRequest : store.signSend;
    expect(call).toHaveBeenCalledTimes(times);
    expect(call).toHaveBeenLastCalledWith(
      ...(field === 'answer' ? [ACCOUNT, ID, { answer: value }] : [ACCOUNT, ID, value, expect.any(Boolean), undefined]),
    );
  }

  it.each(SIZED)('stores %s of 74,664 bytes, the size of a swap of 14 leaves', async (_label, path, field, status) => {
    const value = answerOfBytes(LEAF_SWAP_ANSWER_BYTES);
    const response = await request(baseUrl, 'POST', path, { [field]: value });
    expect(response.status).toBe(status);
    expectStored(field, value, 1);
  });

  it.each(SIZED)(
    'stores %s of exactly 512 KiB and refuses one byte more with 413 SparkAnswerTooLarge',
    async (_label, path, field, status, wrapperBytes) => {
      const largest = answerOfBytes(ANSWER_LIMIT_BYTES);
      // The body of the largest accepted value is about half of the body limit.
      expect(serializedBytes({ [field]: largest })).toBe(ANSWER_LIMIT_BYTES + wrapperBytes);
      expect(ANSWER_LIMIT_BYTES + wrapperBytes).toBeLessThan(JSON_BODY_LIMIT_BYTES);
      let response = await request(baseUrl, 'POST', path, { [field]: largest });
      expect(response.status).toBe(status);
      expectStored(field, largest, 1);

      response = await request(baseUrl, 'POST', path, { [field]: answerOfBytes(ANSWER_LIMIT_BYTES + 1) });
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({
        statusCode: 413,
        code: 'SparkAnswerTooLarge',
        message: 'SparkAnswerTooLarge',
      });

      // A body over the body limit never reaches the route; the parser answers with its own code.
      response = await request(baseUrl, 'POST', path, { [field]: answerOfBytes(JSON_BODY_LIMIT_BYTES) });
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ statusCode: 413, code: 'PayloadTooLarge', message: 'PayloadTooLarge' });
      expectStored(field, largest, 1);
    },
  );
});

// The long poll of `GET send/:id`: the switches and the session are checked again during the wait through the hooks the
// route hands to the service, so a send of a network that is off and a session that ended answer as they would at once.
describe('GET /v1/wallet/spark/send/:id with a wait while Lightning is switched off', () => {
  let app: INestApplication;
  let baseUrl: string;
  const service = fakeService();
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT), session: session() };
  const WAIT = `/v1/wallet/spark/send/${ID}?waitSeconds=20&knownStatus=prepared`;

  beforeAll(async () => {
    ({ app, baseUrl } = await start(allFamiliesOn(), service, accounts, networksWith({ Lightning: false })));
  });
  afterAll(() => app?.close());
  beforeEach(() => jest.clearAllMocks());

  /** The service checks the switches during its wait, the session, then the network of a send of `destination`. */
  function waitsOn(destination: string) {
    service.awaitSend.mockImplementationOnce(
      async (_account: string, _id: string, _known: string, _wait: number, hooks: SparkSendWait) => {
        hooks.checkSwitches();
        await hooks.recheck();
        hooks.checkSend({ id: ID, destination } as SparkSendView);
        return { id: ID, destination };
      },
    );
  }

  it('answers a send of a network that is on and checks the session of the request again', async () => {
    waitsOn(VALID_SPARK_ADDRESS);
    const response = await request(baseUrl, 'GET', WAIT);
    expect(response.status).toBe(200);
    // The guard's check, then the check after the wait, which the client's signal can stop.
    expect(accounts.requireAccountId.mock.calls).toEqual([['token'], ['token', expect.any(AbortSignal)]]);
  });

  it('refuses a send of the network that is off with 403 WalletNetworkDisabled', async () => {
    waitsOn(BOLT11_INVOICE);
    const response = await request(baseUrl, 'GET', WAIT);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'WalletNetworkDisabled' });
  });

  it('answers 401 when the session ended during the wait', async () => {
    waitsOn(VALID_SPARK_ADDRESS);
    accounts.requireAccountId.mockResolvedValueOnce(ACCOUNT).mockRejectedValueOnce(walletError(401, 'SessionInvalid'));
    const response = await request(baseUrl, 'GET', WAIT);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'SessionInvalid' });
  });
});

// The long poll of `GET send/:id` with the real service and its real pause between two reads.
describe('GET /v1/wallet/spark/send/:id with a wait, with the real service', () => {
  let app: INestApplication;
  let baseUrl: string;
  const row = {
    id: ID,
    destination: VALID_SPARK_ADDRESS,
    amountSats: 1000,
    clientRequestId: null,
    fiat: null,
    lnurl: null,
    status: 'prepared',
    package: null,
    signContext: null,
    swapSats: 500,
    confirmedAt: new Date(),
    passkeyConfirmation: null,
    amountSat: 1000,
    feeSat: 0,
    target: null,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(),
    preparedAt: new Date(),
    signedAt: null,
    publishedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    updatedAt: new Date(),
  };
  const V1 = { status: 'prepared', version: '1' };
  const store = {
    send: jest.fn(),
    sendVersion: jest.fn(),
    // The read of the watch: each watched send as `sendVersion` answers it.
    sendVersions: jest.fn(async (sends: { accountId: string; id: string }[]) => {
      const versions = new Map<string, unknown>();
      for (const send of sends) {
        const version = await store.sendVersion(send.accountId, send.id);
        if (version) {
          versions.set(send.id, version);
        }
      }
      return versions;
    }),
  };
  // A test that sets `gated` ends each pause itself, so it judges no time window.
  let gated = false;
  const pauses: Array<() => void> = [];
  // The timer of a deadline (20 s) never comes in these tests; unref'd, it keeps no process alive. A test that sets
  // `gated` ends each pause of the watch itself.
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      // The timer of a deadline of 20 s; the pauses of the watch's beat are far shorter, also after a pause the test
      // ended early.
      if (ms > 10_000) {
        setTimeout(resolve, ms).unref();
      } else if (gated) {
        pauses.push(resolve);
      } else {
        setTimeout(resolve, ms);
      }
    });
  const until = async (done: () => boolean) => {
    while (!done()) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const service = new SparkService(
    store as unknown as SparkStore,
    featuresWith({}),
    Date.now,
    sleep,
    undefined,
    async () => new Set([SESSION]),
  );

  beforeAll(async () => {
    ({ app, baseUrl } = await start(allFamiliesOn(), service as unknown as FakeService));
  });
  afterAll(() => app?.close());
  beforeEach(() => {
    store.send.mockReset();
    store.sendVersion.mockReset();
    gated = false;
    pauses.length = 0;
  });

  it('answers as soon as the prepared swap gets its package, under the same status', async () => {
    store.sendVersion
      .mockResolvedValueOnce(V1)
      .mockResolvedValueOnce(V1)
      .mockResolvedValue({ status: 'prepared', version: '2' });
    store.send.mockResolvedValueOnce(row).mockResolvedValue({ ...row, package: { type: 'transfer' } });
    const response = await request(baseUrl, 'GET', `/v1/wallet/spark/send/${ID}?waitSeconds=20&knownStatus=prepared`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: ID, status: 'prepared', package: { type: 'transfer' } });
    // The request's first read, the two polls of the watch, the request's read after the wait.
    expect(store.sendVersion).toHaveBeenCalledTimes(4);
    expect(store.sendVersions).toHaveBeenCalledTimes(2);
  });

  it('stops reading the database when the client has gone', async () => {
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(row);
    gated = true;
    const awaitSend = jest.spyOn(service, 'awaitSend');
    let closed: Promise<unknown> | undefined;
    const server = app.getHttpServer();
    const onRequest = (_req: unknown, res: { once(event: 'close', listener: () => void): void }) => {
      closed = new Promise<void>((resolve) => res.once('close', resolve));
    };
    server.on('request', onRequest);
    const controller = new AbortController();
    const pending = request(
      baseUrl,
      'GET',
      `/v1/wallet/spark/send/${ID}?waitSeconds=20&knownStatus=prepared`,
      undefined,
      true,
      controller.signal,
    );
    // The request's first read, then two pauses of the watch each followed by a poll; the third pause is running.
    for (let pause = 0; pause < 2; pause += 1) {
      await until(() => pauses.length > pause);
      pauses[pause]();
    }
    await until(() => pauses.length === 3);
    expect(store.sendVersion).toHaveBeenCalledTimes(3);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await closed;
    server.off('request', onRequest);
    // The wait ends when the client goes, while the third pause still runs: no read of the request follows it.
    await expect(awaitSend.mock.results[0].value).resolves.toMatchObject({ id: ID });
    awaitSend.mockRestore();
    // The pause that ran ends without a poll: the watch has nothing left to watch.
    pauses[2]();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pauses).toHaveLength(3);
    expect(store.sendVersion).toHaveBeenCalledTimes(3);
  });
});

// The signal of a long poll starts from what is already closed when the route runs, as `LiveEventsStream.start` checks.
describe('clientGone', () => {
  const response = (state: Record<string, unknown>) =>
    ({
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
      socket: { destroyed: false },
      req: { socket: { destroyed: false } },
      on: jest.fn(),
      ...state,
    }) as unknown as Parameters<typeof clientGone>[0];

  it.each<[string, Record<string, unknown>, boolean]>([
    ['a live request', {}, false],
    ['a destroyed response', { destroyed: true }, true],
    ['an ended response', { writableEnded: true }, true],
    ['a destroyed socket', { socket: { destroyed: true } }, true],
    // A pipelined request whose response waits in the queue has no socket of its own yet.
    [
      'a queued response whose request socket is destroyed',
      { socket: null, req: { socket: { destroyed: true } } },
      true,
    ],
    ['a queued response of a live request', { socket: null }, false],
  ])('starts the signal right for %s', (_label, state, aborted) => {
    expect(clientGone(response(state)).aborted).toBe(aborted);
  });
});

// A client that goes while the guards still run closes its connection before the route listens for `close`: the route
// sees the destroyed socket when the wait starts and does not wait.
describe('GET /v1/wallet/spark/send/:id when the client has gone before the wait starts', () => {
  let app: INestApplication;
  let baseUrl: string;
  const store = { send: jest.fn(), sendVersion: jest.fn() };
  const sockets: { destroyed: boolean }[] = [];
  const client = { controller: new AbortController() };
  // The session check of the guard: the client goes, and the guard ends only once the server's socket is closed.
  const accounts = {
    requireAccountId: jest.fn(async () => {
      client.controller.abort();
      while (!sockets.every((socket) => socket.destroyed)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return ACCOUNT;
    }),
  };

  beforeAll(async () => {
    const service = new SparkService(store as unknown as SparkStore, featuresWith({}));
    ({ app, baseUrl } = await start(allFamiliesOn(), service as unknown as FakeService, accounts));
    app.getHttpServer().on('connection', (socket: { destroyed: boolean }) => sockets.push(socket));
  });
  afterAll(() => app?.close());

  it('answers at once without reading a version', async () => {
    const read = new Promise<void>((resolve) =>
      store.send.mockImplementation(async () => {
        resolve();
        return { id: ID, status: 'prepared', destination: VALID_SPARK_ADDRESS };
      }),
    );
    const pending = request(
      baseUrl,
      'GET',
      `/v1/wallet/spark/send/${ID}?waitSeconds=20&knownStatus=prepared`,
      undefined,
      true,
      client.controller.signal,
    );
    await expect(pending).rejects.toThrow();
    await read;
    expect(accounts.requireAccountId).toHaveBeenCalledTimes(1);
    expect(store.send).toHaveBeenCalledTimes(1);
    expect(store.sendVersion).not.toHaveBeenCalled();
  });
});

// The routes #218 added to the one Spark wallet: the list of sends, a renewal, a confirmation and a send of an LNURL
// lookup, each by the network of its send (README.md, "Wallet networks").
describe.each<[string, Record<string, boolean>]>([
  ['Lightning', { Lightning: false }],
  ['Spark', { Spark: false }],
])('Spark send routes of scan to pay while %s is switched off', (name, off) => {
  let app: INestApplication;
  let baseUrl: string;
  const service = fakeService();
  const offDestination = name === 'Lightning' ? BOLT11_INVOICE : VALID_SPARK_ADDRESS;
  const onDestination = name === 'Lightning' ? VALID_SPARK_ADDRESS : BOLT11_INVOICE;

  beforeAll(async () => {
    service.sends.mockResolvedValue({
      sends: [
        { id: 'off', destination: offDestination },
        { id: 'on', destination: onDestination },
      ],
    });
    ({ app, baseUrl } = await start(allFamiliesOn(), service, undefined, networksWith(off)));
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('lists only the sends of the network that is on', async () => {
    const body = (await (await request(baseUrl, 'GET', '/v1/wallet/spark/sends')).json()) as {
      sends: { id: string }[];
    };
    expect(body.sends.map((send) => send.id)).toEqual(['on']);
  });

  it.each([
    ['renew', `/v1/wallet/spark/send/${ID}/renew`, undefined, 'renewSend'],
    ['confirm', `/v1/wallet/spark/send/${ID}/confirm`, {}, 'confirmSend'],
  ] as const)(
    'refuses to %s a send of the network that is off, and lets one of the other through',
    async (_name, path, body, method) => {
      service.send.mockResolvedValueOnce({ id: ID, destination: offDestination });
      const refused = await request(baseUrl, 'POST', path, body);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'WalletNetworkDisabled' });
      expect(service[method]).not.toHaveBeenCalled();
      service.send.mockResolvedValueOnce({ id: ID, destination: onDestination });
      const accepted = await request(baseUrl, 'POST', path, body);
      expect(accepted.status).toBe(201);
      expect(service[method]).toHaveBeenCalledTimes(1);
    },
  );

  it('takes a send of an LNURL lookup as Lightning', async () => {
    const response = await request(baseUrl, 'POST', '/v1/wallet/spark/send', {
      lookupId: '00000000-0000-4000-8000-000000000009',
    });
    if (name === 'Lightning') {
      expect(response.status).toBe(403);
      expect(service.createSend).not.toHaveBeenCalled();
    } else {
      expect(response.status).not.toBe(403);
    }
  });
});
