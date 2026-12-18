import { HttpException } from '@nestjs/common';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { WalletFeatures } from '../../src/config/wallet-features';
import { SPARK_LIMITS, SparkService } from '../../src/spark/spark.service';
import type { SparkStore } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { signSparkMessage } from '../spark-identity-proof.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { BOLT11_INVOICE } from './bolt11.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const ID = '00000000-0000-4000-8000-000000000002';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const AT = new Date(NOW - 1000);

type FakeStore = { [K in keyof SparkStore]: jest.Mock };

function fakeStore(): FakeStore {
  // The challenges as SparkStore keeps them: one per account and purpose, taken by the first proof that names it.
  const challenges = new Map<string, { identity: string; challenge: string; expired: boolean }>();
  return {
    issueIdentityChallenge: jest.fn(async (account: string, purpose: string, identity: string, challenge: string) => {
      challenges.set(`${account}/${purpose}`, { identity, challenge, expired: false });
      return { expiresAt: new Date(NOW + 120_000) };
    }),
    takeIdentityChallenge: jest.fn(async (account: string, purpose: string, identity: string, challenge: string) => {
      const row = challenges.get(`${account}/${purpose}`);
      if (row?.challenge !== challenge) {
        return false;
      }
      challenges.delete(`${account}/${purpose}`);
      return row.identity === identity && !row.expired;
    }),
    endStaleSessions: jest.fn(async () => undefined),
    storedSparkAddress: jest.fn(async () => VALID_SPARK_ADDRESS),
    upsertSession: jest.fn(async () => undefined),
    touchSession: jest.fn(async () => true),
    endSession: jest.fn(async () => undefined),
    session: jest.fn(async () => undefined),
    walletState: jest.fn(async () => undefined),
    pendingSignRequests: jest.fn(async () => []),
    closeSignRequest: jest.fn(async () => true),
    signRequestStatus: jest.fn(async () => undefined),
    payments: jest.fn(async () => []),
    createReceive: jest.fn(),
    receive: jest.fn(async () => undefined),
    createSend: jest.fn(),
    send: jest.fn(async () => undefined),
    signSend: jest.fn(async () => true),
    refuseSend: jest.fn(async () => true),
    hasUnsettledSendTo: jest.fn(async () => false),
  };
}

// The Spark send while `transactionPasskeyConfirmation` is off; every other feature on, so only that switch decides.
const CONFIRMATION_OFF = featuresWith({ transactionPasskeyConfirmation: false });

function setup(clock: { now: number } = { now: NOW }, features: WalletFeatures = CONFIRMATION_OFF) {
  const store = fakeStore();
  const sleeps: number[] = [];
  const service = new SparkService(
    store as unknown as SparkStore,
    features,
    () => clock.now,
    async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
  );
  return { store, service, sleeps, clock };
}

async function code(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  const error = await promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(HttpException);
  const response = (error as HttpException).getResponse() as { code: string };
  return { status: (error as HttpException).getStatus(), code: response.code };
}

const signRequest = {
  id: ID,
  job: 'claim',
  jobRef: null,
  signer: 'spark',
  method: 'prepareClaim',
  request: { transferId: 't' },
  createdAt: AT,
  expiresAt: new Date(NOW + 60_000),
};

const receiveRow = {
  id: ID,
  method: 'bolt11',
  amountSats: 1000,
  description: null,
  status: 'requested',
  paymentRequest: null,
  errorCode: null,
  createdAt: AT,
  updatedAt: AT,
};

const sendRow = {
  id: ID,
  destination: 'alice@lightning.example',
  amountSats: 1000,
  status: 'prepared',
  package: { type: 'transfer' },
  amountSat: 1000,
  feeSat: 3,
  target: { type: 'lightning' },
  paymentId: null,
  errorCode: null,
  createdAt: AT,
  preparedAt: AT,
  signedAt: null,
  publishedAt: null,
  expiresAt: new Date(NOW + 60_000),
  updatedAt: AT,
};

/** A proof of IDENTITY (the key of the secret 1) for ACCOUNT, signed as the device's Spark signer signs. */
async function sessionProof(service: SparkService, secret = 1n, purpose: 'session' | 'address' = 'session') {
  const issued = await service.issueIdentityChallenge(ACCOUNT, IDENTITY, purpose);
  return { challenge: issued.challenge, signature: signSparkMessage(secret, issued.message) };
}

describe('SparkService sessions', () => {
  it('issues a challenge bound to the account, the purpose and the identity', async () => {
    const { service, store } = setup();
    const issued = await service.issueIdentityChallenge(ACCOUNT, IDENTITY.toUpperCase(), 'session');
    expect(issued).toEqual({
      purpose: 'session',
      identityPublicKey: IDENTITY,
      challenge: expect.stringMatching(/^[0-9a-f]{64}$/),
      message: [
        'DFX wallet: prove Spark identity',
        'purpose: session',
        `account: ${ACCOUNT}`,
        `identity: ${IDENTITY}`,
        `challenge: ${issued.challenge}`,
      ].join('\n'),
      expiresAt: new Date(NOW + 120_000).toISOString(),
    });
    expect(store.issueIdentityChallenge).toHaveBeenCalledWith(ACCOUNT, 'session', IDENTITY, issued.challenge, 120);
  });

  it('starts a session for the proven identity of the stored Spark address, in any case', async () => {
    const { service, store } = setup();
    const proof = await sessionProof(service);
    const view = await service.startSession(ACCOUNT, IDENTITY.toUpperCase(), {
      challenge: proof.challenge.toUpperCase(),
      signature: proof.signature.toUpperCase(),
    });
    expect(store.endStaleSessions).toHaveBeenCalledWith(ACCOUNT, IDENTITY, SPARK_LIMITS.sessionLiveSeconds);
    expect(store.upsertSession).toHaveBeenCalledWith(ACCOUNT, IDENTITY);
    expect(view).toEqual({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: null, syncedAt: null },
    });
  });

  it('refuses a session without a stored Spark address', async () => {
    const { service, store } = setup();
    store.storedSparkAddress.mockResolvedValue(undefined);
    expect(await code(service.startSession(ACCOUNT, IDENTITY, await sessionProof(service)))).toEqual({
      status: 409,
      code: 'SparkAddressMissing',
    });
    expect(store.upsertSession).not.toHaveBeenCalled();
  });

  it('refuses a session for another identity', async () => {
    const { service, store } = setup();
    const other = `02${'11'.repeat(32)}`;
    expect(await code(service.startSession(ACCOUNT, other, await sessionProof(service)))).toEqual({
      status: 409,
      code: 'SparkIdentityMismatch',
    });
    expect(store.upsertSession).not.toHaveBeenCalled();
  });

  // Regression (wallet-api:spark:identity-binding-without-proof-of-possession): a session was opened for any identity
  // equal to the account's own stored address, which the account could copy from another user.
  it.each([
    ['no proof', async () => ({ challenge: '', signature: '' }), 400, 'SparkIdentityProofRequired'],
    [
      'a signature by another key',
      (service: SparkService) => sessionProof(service, 3n),
      403,
      'SparkIdentityProofInvalid',
    ],
    [
      'a challenge of another purpose',
      (service: SparkService) => sessionProof(service, 1n, 'address'),
      403,
      'SparkIdentityProofInvalid',
    ],
    [
      'a challenge that was not issued',
      async () => ({ challenge: 'ab'.repeat(32), signature: signSparkMessage(1n, 'anything') }),
      403,
      'SparkIdentityProofInvalid',
    ],
    [
      'a signature of another text',
      async (service: SparkService) => {
        const issued = await service.issueIdentityChallenge(ACCOUNT, IDENTITY, 'session');
        return { challenge: issued.challenge, signature: signSparkMessage(1n, issued.challenge) };
      },
      403,
      'SparkIdentityProofInvalid',
    ],
  ])('refuses a session with %s', async (_label, prove, status, expected) => {
    const { service, store } = setup();
    const proof = await prove(service);
    expect(await code(service.startSession(ACCOUNT, IDENTITY, proof))).toEqual({ status, code: expected });
    expect(store.upsertSession).not.toHaveBeenCalled();
  });

  it('takes a challenge once: a second start, and a start after a wrong signature, need a new one', async () => {
    const { service, store } = setup();
    const proof = await sessionProof(service);
    await service.startSession(ACCOUNT, IDENTITY, proof);
    expect(await code(service.startSession(ACCOUNT, IDENTITY, proof))).toEqual({
      status: 403,
      code: 'SparkIdentityProofInvalid',
    });
    const issued = await service.issueIdentityChallenge(ACCOUNT, IDENTITY, 'session');
    const wrong = { challenge: issued.challenge, signature: signSparkMessage(3n, issued.message) };
    await code(service.startSession(ACCOUNT, IDENTITY, wrong));
    const right = { challenge: issued.challenge, signature: signSparkMessage(1n, issued.message) };
    expect(await code(service.startSession(ACCOUNT, IDENTITY, right))).toEqual({
      status: 403,
      code: 'SparkIdentityProofInvalid',
    });
    expect(store.upsertSession).toHaveBeenCalledTimes(1);
  });

  it("refuses with 409 SparkIdentityInUse while another account's open session holds the identity", async () => {
    const { service, store } = setup();
    store.upsertSession.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'UQ_spark_session_open_identity' }),
    );
    expect(await code(service.startSession(ACCOUNT, IDENTITY, await sessionProof(service)))).toEqual({
      status: 409,
      code: 'SparkIdentityInUse',
    });
  });

  it('passes any other error of the session write on', async () => {
    const { service, store } = setup();
    const failure = Object.assign(new Error('other unique'), { code: '23505', constraint: 'spark_session_pkey' });
    store.upsertSession.mockRejectedValueOnce(failure);
    await expect(service.startSession(ACCOUNT, IDENTITY, await sessionProof(service))).rejects.toBe(failure);
  });

  it('ends the session', async () => {
    const { service, store } = setup();
    await service.endSession(ACCOUNT);
    expect(store.endSession).toHaveBeenCalledWith(ACCOUNT);
  });

  it.each([
    ['seen just now', { endedAt: null, lastSeenAt: new Date(NOW) }, true],
    ['seen at the limit', { endedAt: null, lastSeenAt: new Date(NOW - SPARK_LIMITS.sessionLiveSeconds * 1000) }, true],
    ['not seen for too long', { endedAt: null, lastSeenAt: new Date(NOW - 61_000) }, false],
    ['ended', { endedAt: AT, lastSeenAt: new Date(NOW) }, false],
  ])('reports a session %s', async (_label, session, live) => {
    const { service, store } = setup();
    store.session.mockResolvedValue({ identityPublicKey: IDENTITY, startedAt: AT, ...session });
    store.walletState.mockResolvedValue({
      status: 'ready',
      errorCode: null,
      balanceSats: 2500,
      syncedAt: AT,
      updatedAt: AT,
    });
    await expect(service.state(ACCOUNT)).resolves.toEqual({
      session: { live, startedAt: AT.toISOString(), lastSeenAt: session.lastSeenAt.toISOString() },
      wallet: { status: 'ready', errorCode: null, balanceSats: 2500, syncedAt: AT.toISOString() },
    });
  });

  it('reports a wallet state without sync time', async () => {
    const { service, store } = setup();
    store.walletState.mockResolvedValue({
      status: 'connecting',
      errorCode: null,
      balanceSats: null,
      syncedAt: null,
      updatedAt: AT,
    });
    await expect(service.state(ACCOUNT)).resolves.toMatchObject({
      wallet: { status: 'connecting', syncedAt: null },
    });
  });
});

describe('SparkService sign requests', () => {
  it('needs a session, which every poll marks as seen', async () => {
    const { service, store } = setup();
    store.touchSession.mockResolvedValue(false);
    expect(await code(service.signRequests(ACCOUNT))).toEqual({ status: 409, code: 'SparkSessionRequired' });
    expect(store.pendingSignRequests).not.toHaveBeenCalled();
  });

  it('answers at once without waiting', async () => {
    const { service, store, sleeps } = setup();
    await expect(service.signRequests(ACCOUNT)).resolves.toEqual({ requests: [] });
    expect(store.pendingSignRequests).toHaveBeenCalledWith(ACCOUNT, SPARK_LIMITS.signRequestBatch);
    expect(sleeps).toEqual([]);
  });

  it('waits on the database until a request is there', async () => {
    const { service, store, sleeps } = setup();
    store.pendingSignRequests.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValue([signRequest]);
    await expect(service.signRequests(ACCOUNT, 10)).resolves.toEqual({
      requests: [
        {
          id: ID,
          job: 'claim',
          jobRef: null,
          signer: 'spark',
          method: 'prepareClaim',
          request: { transferId: 't' },
          createdAt: AT.toISOString(),
          expiresAt: new Date(NOW + 60_000).toISOString(),
        },
      ],
    });
    expect(sleeps).toEqual([SPARK_LIMITS.pollIntervalMs, SPARK_LIMITS.pollIntervalMs]);
  });

  it('waits at most the longest poll', async () => {
    const { service, sleeps } = setup();
    await expect(service.signRequests(ACCOUNT, 600)).resolves.toEqual({ requests: [] });
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(SPARK_LIMITS.maxWaitSeconds * 1000);
  });

  it('stops waiting when the client has gone', async () => {
    const { service, store, sleeps } = setup();
    const signal = { aborted: false };
    store.pendingSignRequests.mockImplementation(async () => {
      if (sleeps.length === 2) {
        signal.aborted = true;
      }
      return [];
    });
    await service.signRequests(ACCOUNT, 25, signal);
    expect(sleeps).toHaveLength(2);
  });

  it('stores an answer', async () => {
    const { service, store } = setup();
    await service.answerSignRequest(ACCOUNT, ID, [{ share: 'ab' }]);
    expect(store.closeSignRequest).toHaveBeenCalledWith(ACCOUNT, ID, { answer: [{ share: 'ab' }] });
  });

  it.each([
    ['too large', 'x'.repeat(SPARK_LIMITS.maxAnswerBytes)],
    ['not JSON', undefined],
  ])('refuses an answer that is %s', async (_label, answer) => {
    const { service, store } = setup();
    expect(await code(service.answerSignRequest(ACCOUNT, ID, answer))).toEqual({
      status: 413,
      code: 'SparkAnswerTooLarge',
    });
    expect(store.closeSignRequest).not.toHaveBeenCalled();
  });

  it('stores a refusal', async () => {
    const { service, store } = setup();
    await service.refuseSignRequest(ACCOUNT, ID, 'policy');
    expect(store.closeSignRequest).toHaveBeenCalledWith(ACCOUNT, ID, { refusalCode: 'policy' });
  });

  it.each([
    ['unknown', undefined, { status: 404, code: 'SparkRequestNotFound' }],
    ['expired', { status: 'pending', expired: true }, { status: 410, code: 'SparkRequestExpired' }],
    ['already answered', { status: 'answered', expired: false }, { status: 409, code: 'SparkRequestClosed' }],
    ['expired by the sync service', { status: 'expired', expired: true }, { status: 409, code: 'SparkRequestClosed' }],
  ])('names why a close changed nothing: %s', async (_label, status, expected) => {
    const { service, store } = setup();
    store.closeSignRequest.mockResolvedValue(false);
    store.signRequestStatus.mockResolvedValue(status);
    expect(await code(service.answerSignRequest(ACCOUNT, ID, {}))).toEqual(expected);
    expect(await code(service.refuseSignRequest(ACCOUNT, ID, 'policy'))).toEqual(expected);
  });
});

describe('SparkService payments, receive and send', () => {
  it('lists payments with the default page and with a given one', async () => {
    const { service, store } = setup();
    store.payments.mockResolvedValue([
      {
        id: 'p1',
        direction: 'receive',
        method: 'lightning',
        status: 'completed',
        amountSats: 1000,
        feeSats: 0,
        paidAt: AT,
        details: {},
      },
    ]);
    await expect(service.payments(ACCOUNT)).resolves.toEqual({
      payments: [
        {
          id: 'p1',
          direction: 'receive',
          method: 'lightning',
          status: 'completed',
          amountSats: 1000,
          feeSats: 0,
          paidAt: AT.toISOString(),
          details: {},
        },
      ],
    });
    expect(store.payments).toHaveBeenCalledWith(ACCOUNT, 0, SPARK_LIMITS.defaultPaymentsLimit);
    await service.payments(ACCOUNT, 40, 5);
    expect(store.payments).toHaveBeenLastCalledWith(ACCOUNT, 40, 5);
  });

  it('creates a receive request, with and without amount and description', async () => {
    const { service, store } = setup();
    store.createReceive.mockResolvedValue(receiveRow);
    await expect(
      service.createReceive(ACCOUNT, { method: 'bolt11', amountSats: 1000, description: 'tea' }),
    ).resolves.toEqual({ ...receiveRow, createdAt: AT.toISOString(), updatedAt: AT.toISOString() });
    expect(store.createReceive).toHaveBeenCalledWith(
      ACCOUNT,
      { method: 'bolt11', amountSats: 1000, description: 'tea' },
      SPARK_LIMITS.maxOpenRequests,
    );
    await service.createReceive(ACCOUNT, { method: 'sparkAddress' });
    expect(store.createReceive).toHaveBeenLastCalledWith(
      ACCOUNT,
      { method: 'sparkAddress', amountSats: null, description: null },
      SPARK_LIMITS.maxOpenRequests,
    );
  });

  it('refuses a receive request beyond the open limit', async () => {
    const { service, store } = setup();
    store.createReceive.mockResolvedValue(undefined);
    expect(await code(service.createReceive(ACCOUNT, { method: 'bolt11' }))).toEqual({
      status: 429,
      code: 'SparkTooManyOpenRequests',
    });
  });

  it('reads a receive request of the account', async () => {
    const { service, store } = setup();
    expect(await code(service.receive(ACCOUNT, ID))).toEqual({ status: 404, code: 'SparkRequestNotFound' });
    store.receive.mockResolvedValue(receiveRow);
    await expect(service.receive(ACCOUNT, ID)).resolves.toMatchObject({ id: ID, status: 'requested' });
  });

  it('creates a send request to an invoice or a Spark address, normalized', async () => {
    const { service, store } = setup();
    store.createSend.mockResolvedValue(sendRow);
    await expect(
      service.createSend(ACCOUNT, { destination: `  lightning:${BOLT11_INVOICE.toUpperCase()} ` }),
    ).resolves.toMatchObject({
      id: ID,
      preparedAt: AT.toISOString(),
      signedAt: null,
    });
    expect(store.createSend).toHaveBeenCalledWith(
      ACCOUNT,
      { destination: BOLT11_INVOICE, amountSats: null },
      SPARK_LIMITS.maxOpenRequests,
    );
    await service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 5 });
    expect(store.createSend).toHaveBeenLastCalledWith(
      ACCOUNT,
      { destination: VALID_SPARK_ADDRESS, amountSats: 5 },
      SPARK_LIMITS.maxOpenRequests,
    );
  });

  it('refuses a second unsettled send to the same invoice', async () => {
    const { service, store } = setup();
    store.createSend.mockResolvedValue(undefined);
    store.hasUnsettledSendTo.mockResolvedValue(true);
    expect(await code(service.createSend(ACCOUNT, { destination: BOLT11_INVOICE }))).toEqual({
      status: 409,
      code: 'SparkInvoiceSendOpen',
    });
    expect(store.hasUnsettledSendTo).toHaveBeenCalledWith(ACCOUNT, BOLT11_INVOICE);
  });

  it.each([
    ['a Lightning address', { destination: 'alice@lightning.example', amountSats: 5 }, 'SparkDestinationUnsupported'],
    ['a blank destination', { destination: '  ' }, 'SparkDestinationUnsupported'],
    ['a Spark address without an amount', { destination: VALID_SPARK_ADDRESS }, 'SparkAmountRequired'],
  ])('refuses %s before a request is stored', async (_label, request, expected) => {
    const { service, store } = setup();
    expect(await code(service.createSend(ACCOUNT, request))).toEqual({ status: 400, code: expected });
    expect(store.createSend).not.toHaveBeenCalled();
  });

  it('refuses a send request beyond the open limit', async () => {
    const { service, store } = setup();
    store.createSend.mockResolvedValue(undefined);
    expect(await code(service.createSend(ACCOUNT, { destination: BOLT11_INVOICE }))).toEqual({
      status: 429,
      code: 'SparkTooManyOpenRequests',
    });
    expect(await code(service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 1 }))).toEqual({
      status: 429,
      code: 'SparkTooManyOpenRequests',
    });
    expect(store.hasUnsettledSendTo).toHaveBeenCalledTimes(1);
  });

  it('reads a send request of the account', async () => {
    const { service, store } = setup();
    expect(await code(service.send(ACCOUNT, ID))).toEqual({ status: 404, code: 'SparkRequestNotFound' });
    store.send.mockResolvedValue(sendRow);
    await expect(service.send(ACCOUNT, ID)).resolves.toMatchObject({ package: { type: 'transfer' } });
  });

  it('stores the signature of a prepared package and answers the send', async () => {
    const { service, store } = setup();
    store.send.mockResolvedValue({ ...sendRow, status: 'signed', signedAt: AT });
    await expect(service.signSend(ACCOUNT, ID, { type: 'transfer' })).resolves.toMatchObject({
      status: 'signed',
      signedAt: AT.toISOString(),
    });
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer' });
  });

  it('refuses a signature that is too large', async () => {
    const { service, store } = setup();
    expect(await code(service.signSend(ACCOUNT, ID, 'x'.repeat(SPARK_LIMITS.maxAnswerBytes)))).toEqual({
      status: 413,
      code: 'SparkAnswerTooLarge',
    });
    expect(store.signSend).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', undefined, { status: 404, code: 'SparkRequestNotFound' }],
    ['prepared but expired', sendRow, { status: 410, code: 'SparkRequestExpired' }],
    ['not prepared', { ...sendRow, status: 'requested' }, { status: 409, code: 'SparkRequestClosed' }],
    ['already signed', { ...sendRow, status: 'signed' }, { status: 409, code: 'SparkRequestClosed' }],
  ])('names why a signature was not stored: %s', async (_label, row, expected) => {
    const { service, store } = setup();
    store.signSend.mockResolvedValue(false);
    store.send.mockResolvedValue(row);
    expect(await code(service.signSend(ACCOUNT, ID, {}))).toEqual(expected);
  });

  it('closes a prepared send the device will not sign with its code', async () => {
    const { service, store } = setup();
    store.send.mockResolvedValue({ ...sendRow, status: 'refused', errorCode: 'user-declined' });
    await expect(service.refuseSend(ACCOUNT, ID, 'user-declined')).resolves.toMatchObject({
      status: 'refused',
      errorCode: 'user-declined',
    });
    expect(store.refuseSend).toHaveBeenCalledWith(ACCOUNT, ID, 'user-declined');
  });

  it.each([
    ['unknown', undefined, { status: 404, code: 'SparkRequestNotFound' }],
    ['prepared but expired', sendRow, { status: 410, code: 'SparkRequestExpired' }],
    ['already signed', { ...sendRow, status: 'signed' }, { status: 409, code: 'SparkRequestClosed' }],
  ])('names why a refusal was not stored: %s', async (_label, row, expected) => {
    const { service, store } = setup();
    store.refuseSend.mockResolvedValue(false);
    store.send.mockResolvedValue(row);
    expect(await code(service.refuseSend(ACCOUNT, ID, 'policy'))).toEqual(expected);
  });
});

describe('SparkService defaults', () => {
  it('uses the real clock and pause when none is given', async () => {
    const store = fakeStore();
    store.pendingSignRequests.mockResolvedValueOnce([]).mockResolvedValue([signRequest]);
    const service = new SparkService(store as unknown as SparkStore, CONFIRMATION_OFF);
    await expect(service.signRequests(ACCOUNT, 1)).resolves.toMatchObject({ requests: [{ id: ID }] });
  });
});

// Feature `transactionPasskeyConfirmation` (README.md, "Transaction confirmation"): a Spark send takes no passkey
// confirmation yet, so while the feature is on it fails closed. Every other feature is on in both positions.
describe('SparkService send while transactionPasskeyConfirmation is on', () => {
  const ON = featuresWith({ transactionPasskeyConfirmation: true });

  it('refuses a new send with 403 TransactionConfirmationRequired and stores nothing', async () => {
    const { service, store } = setup(undefined, ON);
    for (const request of [
      { destination: BOLT11_INVOICE },
      { destination: VALID_SPARK_ADDRESS, amountSats: 5 },
      // Refused before the destination is read: also a send that would be refused for its destination.
      { destination: 'alice@lightning.example' },
    ]) {
      expect(await code(service.createSend(ACCOUNT, request))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
    }
    expect(store.createSend).not.toHaveBeenCalled();
    expect(store.hasUnsettledSendTo).not.toHaveBeenCalled();
  });

  it('refuses the signature of a prepared package with 403 TransactionConfirmationRequired and signs nothing', async () => {
    const { service, store } = setup(undefined, ON);
    store.send.mockResolvedValue(sendRow);
    for (const signature of [{ type: 'transfer' }, 'x'.repeat(SPARK_LIMITS.maxAnswerBytes)]) {
      expect(await code(service.signSend(ACCOUNT, ID, signature))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
    }
    // Nothing is set to `signed`, so the sync service has nothing to publish; nothing is read either.
    expect(store.signSend).not.toHaveBeenCalled();
    expect(store.send).not.toHaveBeenCalled();
  });

  it('still lets the device refuse a prepared package and read its sends', async () => {
    const { service, store } = setup(undefined, ON);
    store.send.mockResolvedValue({ ...sendRow, status: 'refused', errorCode: 'user-declined' });
    await expect(service.refuseSend(ACCOUNT, ID, 'user-declined')).resolves.toMatchObject({ status: 'refused' });
    expect(store.refuseSend).toHaveBeenCalledWith(ACCOUNT, ID, 'user-declined');
    await expect(service.send(ACCOUNT, ID)).resolves.toMatchObject({ status: 'refused' });
  });

  it('sends as before while the feature is off', async () => {
    const { service, store } = setup(undefined, CONFIRMATION_OFF);
    store.createSend.mockResolvedValue(sendRow);
    await expect(service.createSend(ACCOUNT, { destination: BOLT11_INVOICE })).resolves.toMatchObject({ id: ID });
    store.send.mockResolvedValue({ ...sendRow, status: 'signed', signedAt: AT });
    await expect(service.signSend(ACCOUNT, ID, { type: 'transfer' })).resolves.toMatchObject({ status: 'signed' });
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer' });
  });
});
