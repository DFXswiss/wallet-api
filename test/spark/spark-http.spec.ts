import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { SparkFamilyGuard } from '../../src/spark/spark-family.guard';
import { SparkIdentityProof, SparkIdentityProofs } from '../../src/spark/spark-identity-proof';
import { SparkController } from '../../src/spark/spark.controller';
import { SparkService } from '../../src/spark/spark.service';
import type { SparkStore } from '../../src/spark/spark.store';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { BOLT11_INVOICE } from './bolt11.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn, networksWith } from '../wallet-networks.fixtures';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';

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
    signRequests: jest.fn(async () => ({ requests: [] })),
    answerSignRequest: jest.fn(async () => undefined),
    refuseSignRequest: jest.fn(async () => undefined),
    payments: jest.fn(async () => ({ payments: [] })),
    createReceive: jest.fn(async () => ({ id: ID })),
    receive: jest.fn(async () => ({ id: ID })),
    createSend: jest.fn(async () => ({ id: ID })),
    send: jest.fn(async () => ({ id: ID })),
    signSend: jest.fn(async () => ({ id: ID })),
    refuseSend: jest.fn(async () => ({ id: ID })),
    assertSignable: jest.fn(() => undefined),
  };
}

async function start(
  families: WalletFamilies,
  service: FakeService,
  accounts = { requireAccountId: jest.fn(async () => ACCOUNT) },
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

// Feature `transactionPasskeyConfirmation` with the real service: the two routes that move value refuse after the
// family check, the session check and the validation of the body, and store nothing.
describe.each([
  ['on', true],
  ['off', false],
])('Spark send routes while transactionPasskeyConfirmation is %s', (_state, on) => {
  let app: INestApplication;
  let baseUrl: string;
  const store = {
    createSend: jest.fn(async () => undefined),
    hasUnsettledSendTo: jest.fn(async () => false),
    signSend: jest.fn(async () => false),
    send: jest.fn(async () => undefined),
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

  it.each<[string, unknown, number, string]>([
    ['/v1/wallet/spark/send', { destination: BOLT11_INVOICE }, 429, 'SparkTooManyOpenRequests'],
    [`/v1/wallet/spark/send/${ID}/signature`, { signature: { type: 'transfer' } }, 404, 'SparkRequestNotFound'],
  ])('POST %s', async (path, body, offStatus, offCode) => {
    const response = await request(baseUrl, 'POST', path, body);
    const answer = await response.json();
    if (on) {
      expect(response.status).toBe(403);
      expect(answer).toMatchObject({ code: 'TransactionConfirmationRequired', retryable: false });
      for (const call of Object.values(store)) {
        expect(call).not.toHaveBeenCalled();
      }
    } else {
      // The store's answers of the fake: the route reached the store, as before the feature.
      expect(response.status).toBe(offStatus);
      expect(answer).toMatchObject({ code: offCode });
    }
  });

  it('checks the session and the body first', async () => {
    expect((await request(baseUrl, 'POST', '/v1/wallet/spark/send', { destination: 'x' }, false)).status).toBe(401);
    expect((await request(baseUrl, 'POST', `/v1/wallet/spark/send/${ID}/signature`, {})).status).toBe(400);
    expect((await request(baseUrl, 'POST', '/v1/wallet/spark/send', {})).status).toBe(400);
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

  it('reads the state', async () => {
    const response = await request(baseUrl, 'GET', '/v1/wallet/spark/state');
    expect(response.status).toBe(200);
    expect(service.state).toHaveBeenCalledWith(ACCOUNT);
  });

  it('polls sign requests with and without a wait', async () => {
    await request(baseUrl, 'GET', '/v1/wallet/spark/sign-requests');
    expect(service.signRequests).toHaveBeenLastCalledWith(ACCOUNT, 0, { aborted: false });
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
    while (!signal) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(signal.aborted).toBe(false);
    controller.abort();
    await expect(pending).rejects.toThrow();
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    release();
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

  it.each([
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
        { id: 'l1', method: 'lightning' },
        { id: 's1', method: 'spark' },
        { id: 't1', method: 'token' },
        { id: 'd1', method: 'deposit' },
        // A method this service does not know is answered only while both networks are on.
        { id: 'u1', method: 'somethingNew' },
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
