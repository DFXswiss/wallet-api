import { HttpException } from '@nestjs/common';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { SPARK_LIMITS, SparkService } from '../../src/spark/spark.service';
import type { SparkStore } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { BOLT11_INVOICE } from './bolt11.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const ID = '00000000-0000-4000-8000-000000000002';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const AT = new Date(NOW - 1000);

type FakeStore = { [K in keyof SparkStore]: jest.Mock };

function fakeStore(): FakeStore {
  return {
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

function setup(clock: { now: number } = { now: NOW }) {
  const store = fakeStore();
  const sleeps: number[] = [];
  const service = new SparkService(
    store as unknown as SparkStore,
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

describe('SparkService sessions', () => {
  it('starts a session for the identity of the stored Spark address, in any case', async () => {
    const { service, store } = setup();
    const view = await service.startSession(ACCOUNT, IDENTITY.toUpperCase());
    expect(store.upsertSession).toHaveBeenCalledWith(ACCOUNT, IDENTITY);
    expect(view).toEqual({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: null, syncedAt: null },
    });
  });

  it('refuses a session without a stored Spark address', async () => {
    const { service, store } = setup();
    store.storedSparkAddress.mockResolvedValue(undefined);
    expect(await code(service.startSession(ACCOUNT, IDENTITY))).toEqual({ status: 409, code: 'SparkAddressMissing' });
    expect(store.upsertSession).not.toHaveBeenCalled();
  });

  it('refuses a session for another identity', async () => {
    const { service, store } = setup();
    const other = `02${'11'.repeat(32)}`;
    expect(await code(service.startSession(ACCOUNT, other))).toEqual({ status: 409, code: 'SparkIdentityMismatch' });
    expect(store.upsertSession).not.toHaveBeenCalled();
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
    // One unsettled send per invoice; a Spark address may have several.
    expect(store.createSend).toHaveBeenCalledWith(
      ACCOUNT,
      { destination: BOLT11_INVOICE, amountSats: null },
      SPARK_LIMITS.maxOpenRequests,
      true,
    );
    await service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 5 });
    expect(store.createSend).toHaveBeenLastCalledWith(
      ACCOUNT,
      { destination: VALID_SPARK_ADDRESS, amountSats: 5 },
      SPARK_LIMITS.maxOpenRequests,
      false,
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
    const service = new SparkService(store as unknown as SparkStore);
    await expect(service.signRequests(ACCOUNT, 1)).resolves.toMatchObject({ requests: [{ id: ID }] });
  });
});
