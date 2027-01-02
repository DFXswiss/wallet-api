import { bolt11ExpiresAt, decodeBolt11 } from '../../src/spark/bolt11';
import { HttpException } from '@nestjs/common';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { WalletErrors, walletError } from '../../src/common/wallet-error';
import { WalletFeatures } from '../../src/config/wallet-features';
import { QUOTE_FRESH_MS } from '../../src/prices/price-periods';
import { SPARK_REFRESH_TIMEOUT_SECONDS } from '../../src/spark/spark-refresh';
import { sendWaitPayload, sessionWaitPayload } from '../../src/spark/spark-send-wait.channel';
import { LATE_EVENT_MS, SparkSendWatch } from '../../src/spark/spark-send-watch';
import { SPARK_LIMITS, SparkService, paymentView } from '../../src/spark/spark.service';
import type { PaymentRow, SparkStore } from '../../src/spark/spark.store';
import { KEY_2G, VALID_SPARK_ADDRESS, sparkAddress } from '../spark-address.fixtures';
import { signSparkMessage } from '../spark-identity-proof.fixtures';
import { scheduledSleep } from '../support/scheduled-sleep';
import { featuresWith } from '../wallet-features.fixtures';
import {
  BOLT11_INVOICE,
  BOLT11_SPEC,
  BOLT11_TIMESTAMP,
  bech32String,
  bolt11Invoice,
  expiryField,
} from './bolt11.fixtures';
import { ANSWER_LIMIT_BYTES, LEAF_SWAP_ANSWER_BYTES, answerOfBytes } from './spark-answer.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const ID = '00000000-0000-4000-8000-000000000002';
/** Another send of the account: the one that holds an invoice. */
const OPEN_ID = '00000000-0000-4000-8000-000000000003';
/** The id the device made for a payment intent. */
const REQUEST_ID = '00000000-0000-4000-8000-0000000000c1';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const AT = new Date(NOW - 1000);
/** The price of one bitcoin in CHF as the sync service keeps it, synced five seconds ago. */
const QUOTE = {
  price: 72514.31,
  sourceTime: new Date(NOW - 10_000),
  syncedAt: new Date(NOW - 5000),
  simulated: false,
};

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
    latestRefresh: jest.fn(async () => undefined),
    startRefresh: jest.fn(),
    priceQuotes: jest.fn(async () => []),
    pendingSignRequests: jest.fn(async () => []),
    closeSignRequest: jest.fn(async () => true),
    signRequestStatus: jest.fn(async () => undefined),
    payments: jest.fn(async () => []),
    createReceive: jest.fn(),
    receive: jest.fn(async () => undefined),
    createSend: jest.fn(),
    send: jest.fn(async () => undefined),
    sendVersion: jest.fn(async () => undefined),
    sendVersions: jest.fn(async () => new Map()),
    signSend: jest.fn(async () => true),
    refuseSend: jest.fn(async () => true),
    renewSend: jest.fn(async () => true),
    confirmSend: jest.fn(async () => false),
    confirmSendWith: jest.fn(async () => undefined),
    listSends: jest.fn(async () => []),
    sendByClientRequest: jest.fn(async () => undefined),
    unsettledSendTo: jest.fn(async () => undefined),
    quote: jest.fn(async () => undefined),
    lnurlLookup: jest.fn(async () => undefined),
  };
}

// The Spark send while `transactionPasskeyConfirmation` is off; every other feature on, so only that switch decides.
const CONFIRMATION_OFF = featuresWith({ transactionPasskeyConfirmation: false });

/** The session of the request that waits for a change of a send. */
const SESSION = '00000000-0000-4000-8000-0000000000e1';

function setup(
  clock: { now: number } = { now: NOW },
  features: WalletFeatures = CONFIRMATION_OFF,
  late?: (ms: number) => number,
) {
  const store = fakeStore();
  // Every pause ends at its scheduled time on the clock of the test (test/support/scheduled-sleep.ts).
  const { sleep, sleeps } = scheduledSleep(clock, late);
  const liveSessions = jest.fn(
    async (_sessions: readonly unknown[]): Promise<ReadonlySet<string>> => new Set([SESSION]),
  );
  // The watch of the waiting `GET send/:id`; a test hands it the events the database would send.
  const watchLog = { warn: jest.fn() };
  const watch = new SparkSendWatch(store as unknown as SparkStore, liveSessions, () => clock.now, sleep, watchLog);
  // The targets DFX offers for a swap (GET /v1/wallet/swap/assets), with the decimals of each asset.
  const targetDecimals = jest.fn(async (assetId: string): Promise<number | undefined> =>
    assetId === 'Ethereum:ETH' ? 18 : assetId === 'Bitcoin:BTC' ? 8 : undefined,
  );
  const service = new SparkService(store as unknown as SparkStore, features, () => clock.now, sleep, undefined, watch, {
    targetDecimals,
  });
  /** Runs `step` after `ms` on the clock of the test. */
  const at = (ms: number, step: () => void) => void sleep(ms).then(step);
  /** The event of a change of the send `ID` after `ms`. */
  const sendEvent = (ms: number) => at(ms, () => watch.notify(sendWaitPayload(ID)));
  return { store, service, sleeps, clock, liveSessions, watch, watchLog, at, sendEvent, targetDecimals };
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
  fiat: null,
  status: 'requested',
  paymentRequest: null,
  errorCode: null,
  paidAt: null,
  paymentId: null,
  createdAt: AT,
  updatedAt: AT,
};

const sendRow = {
  id: ID,
  destination: 'alice@lightning.example',
  amountSats: 1000,
  clientRequestId: null,
  fiat: null,
  lnurl: null,
  status: 'prepared',
  package: { type: 'transfer' },
  signContext: { purpose: 'send', leaves: [{ leafId: 'a' }] },
  swapSats: null,
  confirmedAt: null,
  passkeyConfirmation: null,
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
      wallet: {
        status: 'idle',
        errorCode: null,
        balanceSats: null,
        balanceFiat: null,
        incoming: null,
        syncedAt: null,
      },
      refresh: null,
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
      incoming: { count: 2, amountSats: 700 },
      syncedAt: AT,
      updatedAt: AT,
    });
    await expect(service.state(ACCOUNT)).resolves.toEqual({
      session: { live, startedAt: AT.toISOString(), lastSeenAt: session.lastSeenAt.toISOString() },
      wallet: {
        status: 'ready',
        errorCode: null,
        balanceSats: 2500,
        // No price is stored: no value, and the answer says so.
        balanceFiat: { chf: null, eur: null, usd: null, priceTime: null, stale: true },
        // On their way in, no part of the balance.
        incoming: { count: 2, amountSats: 700 },
        syncedAt: AT.toISOString(),
      },
      refresh: null,
    });
  });

  it('answers the fiat value of the balance from the stored prices, only while they are fresh', async () => {
    const { service, store, clock } = setup();
    const wallet = { status: 'ready', errorCode: null, balanceSats: 2500, syncedAt: AT, updatedAt: AT };
    const quoted = (currency: string, price: number) => ({
      currency,
      price,
      sourceTime: new Date(NOW - 10_000),
      syncedAt: new Date(NOW - 5000),
    });
    store.walletState.mockResolvedValue(wallet);
    store.priceQuotes.mockResolvedValue([quoted('chf', 72514.31), quoted('eur', 77810.2), quoted('usd', 90233.5)]);
    const fresh = {
      chf: '1.81',
      eur: '1.95',
      usd: '2.26',
      priceTime: new Date(NOW - 10_000).toISOString(),
      stale: false,
    };
    expect((await service.state(ACCOUNT)).wallet).toMatchObject({ balanceSats: 2500, balanceFiat: fresh });
    // The clock of the service decides: 120 seconds after the sync the prices still count, a millisecond later not.
    clock.now = NOW + 115_000;
    expect((await service.state(ACCOUNT)).wallet.balanceFiat).toEqual(fresh);
    clock.now = NOW + 115_001;
    expect((await service.state(ACCOUNT)).wallet.balanceFiat).toEqual({
      chf: null,
      eur: null,
      usd: null,
      priceTime: null,
      stale: true,
    });
    // Without a balance there is nothing to value, whatever the prices are.
    clock.now = NOW;
    store.walletState.mockResolvedValue({ ...wallet, balanceSats: null });
    expect((await service.state(ACCOUNT)).wallet).toMatchObject({ balanceSats: null, balanceFiat: null });
    store.walletState.mockResolvedValue(undefined);
    expect((await service.state(ACCOUNT)).wallet).toEqual({
      status: 'idle',
      errorCode: null,
      balanceSats: null,
      balanceFiat: null,
      incoming: null,
      syncedAt: null,
    });
  });

  it('reports a wallet state without sync time', async () => {
    const { service, store } = setup();
    store.walletState.mockResolvedValue({
      status: 'connecting',
      errorCode: null,
      balanceSats: null,
      incoming: null,
      syncedAt: null,
      updatedAt: AT,
    });
    await expect(service.state(ACCOUNT)).resolves.toMatchObject({
      wallet: { status: 'connecting', syncedAt: null },
    });
  });
});

describe('SparkService refresh', () => {
  const running = {
    id: ID,
    status: 'running',
    requestedAt: new Date(NOW - 1000),
    finishedAt: null,
    errorCode: null,
    overdue: false,
  };
  const runningView = {
    id: ID,
    status: 'running',
    requestedAt: new Date(NOW - 1000).toISOString(),
    finishedAt: null,
    errorCode: null,
  };
  const live = { identityPublicKey: IDENTITY, startedAt: AT, endedAt: null, lastSeenAt: new Date(NOW) };

  it.each([false, true])('answers the refresh that runs, started now or joined: %p', async (joined) => {
    const { service, store } = setup();
    store.session.mockResolvedValue(live);
    store.startRefresh.mockResolvedValue({ row: running, joined });
    await expect(service.startRefresh(ACCOUNT)).resolves.toEqual({ refresh: runningView, joined });
    expect(store.startRefresh).toHaveBeenCalledWith(ACCOUNT);
  });

  it.each([
    ['no session', undefined],
    ['a session that ended', { ...live, endedAt: AT }],
    ['a session not seen for too long', { ...live, lastSeenAt: new Date(NOW - 61_000) }],
  ])('starts nothing with %s', async (_label, session) => {
    const { service, store } = setup();
    store.session.mockResolvedValue(session);
    expect(await code(service.startRefresh(ACCOUNT))).toEqual({ status: 409, code: 'SparkSessionRequired' });
    expect(store.startRefresh).not.toHaveBeenCalled();
  });

  it('names the seconds to wait at the limit', async () => {
    const { service, store } = setup();
    store.session.mockResolvedValue(live);
    store.startRefresh.mockResolvedValue({ retryAfter: 41 });
    const refused = service.startRefresh(ACCOUNT);
    await expect(refused).rejects.toMatchObject({ response: { code: 'SparkRefreshRateLimited', retryAfter: 41 } });
    expect(await code(refused)).toEqual({ status: 429, code: 'SparkRefreshRateLimited' });
  });

  it('keeps the newest refresh in the state, and answers one past its time as failed', async () => {
    const { service, store, clock } = setup();
    store.latestRefresh.mockResolvedValue(running);
    // The clock of the database says whether its time is over, not the one of this process.
    clock.now = NOW + 3_600_000;
    expect((await service.state(ACCOUNT)).refresh).toEqual(runningView);
    store.latestRefresh.mockResolvedValue({ ...running, overdue: true });
    expect((await service.state(ACCOUNT)).refresh).toEqual({
      ...runningView,
      status: 'failed',
      finishedAt: new Date(NOW - 1000 + SPARK_REFRESH_TIMEOUT_SECONDS * 1000).toISOString(),
      errorCode: 'timeout',
    });
    expect(SPARK_REFRESH_TIMEOUT_SECONDS).toBe(90);
    // One that ended is no longer changed by the time.
    store.latestRefresh.mockResolvedValue({ ...running, status: 'done', finishedAt: new Date(NOW), overdue: true });
    expect((await service.state(ACCOUNT)).refresh).toMatchObject({
      status: 'done',
      finishedAt: new Date(NOW).toISOString(),
      errorCode: null,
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

  it('limits an answer and a signature to 512 KiB', () => {
    expect(SPARK_LIMITS.maxAnswerBytes).toBe(ANSWER_LIMIT_BYTES);
  });

  it('stores the answer of a swap of 14 leaves (74,664 bytes)', async () => {
    const { service, store } = setup();
    const answer = answerOfBytes(LEAF_SWAP_ANSWER_BYTES);
    await service.answerSignRequest(ACCOUNT, ID, answer);
    expect(store.closeSignRequest).toHaveBeenCalledWith(ACCOUNT, ID, { answer });
  });

  it('stores an answer of exactly 512 KiB and refuses one byte more', async () => {
    const { service, store } = setup();
    const largest = answerOfBytes(ANSWER_LIMIT_BYTES);
    await service.answerSignRequest(ACCOUNT, ID, largest);
    expect(store.closeSignRequest).toHaveBeenCalledTimes(1);
    expect(store.closeSignRequest).toHaveBeenCalledWith(ACCOUNT, ID, { answer: largest });
    expect(await code(service.answerSignRequest(ACCOUNT, ID, answerOfBytes(ANSWER_LIMIT_BYTES + 1)))).toEqual({
      status: 413,
      code: 'SparkAnswerTooLarge',
    });
    expect(store.closeSignRequest).toHaveBeenCalledTimes(1);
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

describe('SparkService waiting for a change of a send', () => {
  /** A prepared send that waits for its leaf swap the user confirmed: no package yet. */
  const swapRow = { ...sendRow, package: null, signContext: null, swapSats: 500, confirmedAt: AT };
  const V1 = { status: 'prepared', version: '1764590399000000' };
  /** When the event of a test comes, after the start of its request. */
  const EVENT_MS = 750;

  function hooks() {
    const client = new AbortController();
    return {
      session: SESSION,
      // The token of the request expires in 12 hours.
      expiresAt: NOW + 12 * 60 * 60 * 1000,
      signal: client.signal,
      /** The client goes away. */
      leave: () => client.abort(),
      checkSwitches: jest.fn(),
      recheck: jest.fn(async () => undefined),
      checkSend: jest.fn(),
      waiting: jest.fn(),
      waited: jest.fn(),
    };
  }

  it('answers at once when the status is not the one the client knows', async () => {
    const { service, store, sleeps } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    const answer = await service.awaitSend(ACCOUNT, ID, 'requested', 20, wait);
    expect(answer).toEqual(await service.send(ACCOUNT, ID));
    expect(answer?.status).toBe('prepared');
    expect(sleeps).toEqual([]);
    expect(store.sendVersion).toHaveBeenCalledWith(ACCOUNT, ID);
    expect(wait.checkSend).toHaveBeenCalledWith(answer);
    expect(wait.checkSwitches).not.toHaveBeenCalled();
    expect(wait.recheck).not.toHaveBeenCalled();
  });

  it.each([
    ['the first look found no row (the send was made between the two reads)', undefined],
    ['the status changed between the two reads', { status: 'requested', version: '1' }],
  ])('answers at once when %s', async (_label, first) => {
    const { service, store, sleeps } = setup();
    store.sendVersion.mockResolvedValue(first);
    store.send.mockResolvedValue(sendRow);
    await expect(service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks())).resolves.toMatchObject({ id: ID });
    expect(sleeps).toEqual([]);
  });

  it('answers 404 SparkRequestNotFound for an unknown send or one of another account', async () => {
    const { service, watch } = setup();
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks()))).toEqual({
      status: 404,
      code: 'SparkRequestNotFound',
    });
    // The refused request left no registration behind.
    expect((watch as unknown as { entries: Map<string, unknown> }).entries.size).toBe(0);
  });

  it('waits until the event of a changed status, and reads nothing meanwhile', async () => {
    const { service, store, sleeps, liveSessions, sendEvent, watch } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue({ status: 'signed', version: '1764590401000000' });
    store.send.mockResolvedValueOnce(sendRow).mockResolvedValue({ ...sendRow, status: 'signed', signedAt: AT });
    const wait = hooks();
    sendEvent(EVENT_MS);
    const answer = await service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait);
    expect(answer).toMatchObject({ status: 'signed', signedAt: AT.toISOString() });
    // The timer of the test's event, then only the timer of the deadline.
    expect(sleeps).toEqual([EVENT_MS, 20_000]);
    // The wait begins at the hand-over and ends at the event. It can last up to its deadline, which the route's line
    // caps an aborted request's deduction at.
    expect(wait.waiting.mock.calls).toEqual([[20_000]]);
    expect(wait.waited.mock.calls).toEqual([[EVENT_MS]]);
    // No statement of a watch ran.
    expect(store.sendVersions).not.toHaveBeenCalled();
    expect(liveSessions).not.toHaveBeenCalled();
    // The request reads the whole send at the start and after the change; status and version at the start and once
    // after the wait.
    expect(store.send).toHaveBeenCalledTimes(2);
    expect(store.sendVersion).toHaveBeenCalledTimes(2);
    // The switches and the session after each read of the request after the wait, the read of the changed send
    // included, and the session also before the wait; the network of the send at the start and on the changed send.
    expect(wait.checkSwitches).toHaveBeenCalledTimes(2);
    expect(wait.recheck).toHaveBeenCalledTimes(3);
    expect(wait.checkSend).toHaveBeenCalledTimes(2);
    expect(wait.checkSend).toHaveBeenLastCalledWith(answer);
    expect((watch as unknown as { entries: Map<string, unknown> }).entries.size).toBe(0);
  });

  // The event arrives between the first read of the request and the start of its wait, in each of its steps.
  it.each(['the version read', 'the read of the send', 'the session check'])(
    'loses no change that is committed during %s',
    async (step) => {
      const { service, store, watch, sleeps } = setup();
      const wait = hooks();
      let changed = false;
      const change = () => {
        changed = true;
        watch.notify(sendWaitPayload(ID));
      };
      store.sendVersion.mockImplementation(async () => {
        const answer = changed ? { status: 'prepared', version: '2' } : V1;
        if (!changed && step === 'the version read') {
          change();
        }
        return answer;
      });
      store.send.mockImplementation(async () => {
        const answer = changed ? sendRow : swapRow;
        if (!changed && step === 'the read of the send') {
          change();
        }
        return answer;
      });
      wait.recheck.mockImplementation(async () => {
        if (!changed && step === 'the session check') {
          change();
        }
      });
      const answer = await service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait);
      expect(answer).toMatchObject({ package: { type: 'transfer' } });
      // The wait ended as it began: not even its timer was set.
      expect(sleeps).toEqual([]);
      expect(wait.waited.mock.calls).toEqual([[0]]);
    },
  );

  it('answers 401 for a session that ended between the guard and the registration, without a wait', async () => {
    const { service, store, sleeps } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    wait.recheck.mockRejectedValue(walletError(401, 'SessionInvalid'));
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait))).toEqual({
      status: 401,
      code: 'SessionInvalid',
    });
    expect(sleeps).toEqual([]);
    expect(wait.waiting).not.toHaveBeenCalled();
  });

  it('waits on after an event older than its first read, up to the same deadline', async () => {
    const { service, store, sendEvent, clock } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(swapRow);
    const wait = hooks();
    sendEvent(300);
    const answer = await service.awaitSend(ACCOUNT, ID, 'prepared', 1, wait);
    expect(answer).toMatchObject({ status: 'prepared', package: null });
    expect(clock.now).toBe(NOW + 1000);
    expect(wait.waiting.mock.calls).toEqual([[1000], [700]]);
    expect(wait.waited.mock.calls).toEqual([[300], [700]]);
    expect(store.send).toHaveBeenCalledTimes(1);
  });

  it('answers 401 for a session that ended during the read of the changed send', async () => {
    const { service, store, sendEvent } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue({ status: 'signed', version: '2' });
    store.send.mockResolvedValueOnce(sendRow).mockResolvedValue({ ...sendRow, status: 'signed', signedAt: AT });
    const wait = hooks();
    wait.recheck
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(walletError(401, 'SessionInvalid'));
    sendEvent(EVENT_MS);
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait))).toEqual({
      status: 401,
      code: 'SessionInvalid',
    });
    expect(store.send).toHaveBeenCalledTimes(2);
    expect(wait.checkSend).toHaveBeenCalledTimes(1);
  });

  it('answers the switches before a changed send that is gone at its read', async () => {
    const { service, store, sendEvent } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue({ status: 'signed', version: '2' });
    store.send.mockResolvedValueOnce(sendRow).mockResolvedValue(undefined);
    const wait = hooks();
    wait.checkSwitches
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => {
        throw WalletErrors.walletNetworkDisabled();
      });
    sendEvent(EVENT_MS);
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait))).toEqual({
      status: 403,
      code: 'WalletNetworkDisabled',
    });
  });

  it('ends the wait at the deadline by its own timer, counted from the start of the request', async () => {
    const { service, store, sleeps, clock } = setup();
    store.sendVersion.mockResolvedValue(V1);
    // The first read takes 100 ms, so 900 ms of a 1 s wait are left.
    store.send.mockImplementationOnce(async () => {
      clock.now += 100;
      return swapRow;
    });
    const start = clock.now;
    const wait = hooks();
    await service.awaitSend(ACCOUNT, ID, 'prepared', 1, wait);
    expect(sleeps).toEqual([900]);
    expect(clock.now - start).toBe(1000);
    // The wait from the hand-over to the deadline is reported once, which the logged response time leaves out; the
    // first read is not part of it.
    expect(wait.waited.mock.calls).toEqual([[900]]);
  });

  // The logged response time of a wait is the request's own work: its reads before and after the wait, and the delay of
  // a timer of its deadline that fired late.
  it.each([1, 20])(
    'leaves a whole wait of %i s out of the logged time: the reads and a deadline timer that fired late stay logged',
    async (waitSeconds) => {
      // Each timer fires 40 ms late, as on a busy event loop, and each version read takes 3 ms.
      const { clock, store, service } = setup({ now: NOW }, CONFIRMATION_OFF, () => 40);
      store.sendVersion.mockImplementation(async () => {
        clock.now += 3;
        return V1;
      });
      store.send.mockResolvedValue(swapRow);
      const wait = hooks();
      await service.awaitSend(ACCOUNT, ID, 'prepared', waitSeconds, wait);
      // From the hand-over after the first read (3 ms) to the deadline.
      const waited = waitSeconds * 1000 - 3;
      expect(wait.waited.mock.calls).toEqual([[waited]]);
      // Logged: the first read (3 ms), the 40 ms the deadline timer fired late, the read after the wait (3 ms).
      expect(clock.now - NOW - waited).toBe(3 + 40 + 3);
    },
  );

  // Status alone cannot express these: each ends the wait on the version of the row.
  it.each([
    ['a prepared swap that gets its package', swapRow, sendRow],
    [
      'a renewal that was prepared again between two reads',
      sendRow,
      { ...sendRow, feeSat: 4, preparedAt: new Date(NOW) },
    ],
    ['a swap offered anew and prepared again between two reads', swapRow, { ...swapRow, swapSats: 600 }],
  ])('ends the wait on a change under the same status: %s', async (_label, before, after) => {
    const { service, store, sendEvent, clock } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue({ status: 'prepared', version: '1764590402000001' });
    store.send.mockResolvedValueOnce(before).mockResolvedValue(after);
    sendEvent(EVENT_MS);
    const answer = await service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks());
    expect(answer).toEqual(await service.send(ACCOUNT, ID));
    expect(answer?.status).toBe('prepared');
    expect(clock.now).toBe(NOW + EVENT_MS);
  });

  it.each([
    [3, 3000],
    [20, 20_000],
    [600, SPARK_LIMITS.maxSendWaitSeconds * 1000],
  ])('answers the unchanged send after a wait of %i s, at most 20 s (%i ms)', async (waitSeconds, waitedMs) => {
    const { service, store, sleeps } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(swapRow);
    const wait = hooks();
    const answer = await service.awaitSend(ACCOUNT, ID, 'prepared', waitSeconds, wait);
    expect(answer).toMatchObject({ status: 'prepared', package: null, swap: { sats: 500 } });
    // The timer of the deadline, and nothing else.
    expect(sleeps).toEqual([waitedMs]);
    expect(wait.waited.mock.calls).toEqual([[waitedMs]]);
    expect(store.sendVersions).not.toHaveBeenCalled();
    expect(store.sendVersion).toHaveBeenCalledTimes(2);
    expect(store.send).toHaveBeenCalledTimes(1);
    // The request checks the session before the wait and once after its read after the wait.
    expect(wait.recheck).toHaveBeenCalledTimes(2);
  });

  it('answers at once with a wait of 0, without checking the session again', async () => {
    const { service, store, sleeps } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    await expect(service.awaitSend(ACCOUNT, ID, 'prepared', 0, wait)).resolves.toMatchObject({ status: 'prepared' });
    expect(sleeps).toEqual([]);
    expect(store.sendVersion).toHaveBeenCalledTimes(1);
    expect(wait.recheck).not.toHaveBeenCalled();
  });

  it('stops waiting at once when the client has gone, and reads nothing more', async () => {
    const { service, store, at } = setup();
    const wait = hooks();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    at(500, () => wait.leave());
    await service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait);
    // The request reads and checks nothing after the wait.
    expect(store.sendVersion).toHaveBeenCalledTimes(1);
    expect(wait.recheck).toHaveBeenCalledTimes(1);
    expect(wait.waited.mock.calls).toEqual([[500]]);
  });

  it('reads no whole send for a client that went during the first read', async () => {
    const { service, store } = setup();
    const wait = hooks();
    store.sendVersion.mockImplementation(async () => {
      wait.leave();
      return V1;
    });
    await expect(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait)).resolves.toBeUndefined();
    expect(store.send).not.toHaveBeenCalled();
    expect(wait.waiting).not.toHaveBeenCalled();
  });

  it('runs no further query for a client that went during the first read of the whole send', async () => {
    const { service, store } = setup();
    const wait = hooks();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockImplementation(async () => {
      wait.leave();
      return sendRow;
    });
    await expect(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait)).resolves.toBeUndefined();
    expect(store.sendVersion).toHaveBeenCalledTimes(1);
    expect(store.send).toHaveBeenCalledTimes(1);
    // The session check reads the account and the session.
    expect(wait.recheck).not.toHaveBeenCalled();
    expect(wait.waiting).not.toHaveBeenCalled();
  });

  it('reads and checks nothing more when the client goes during a step after the wait', async () => {
    const changed = { status: 'signed', version: '2' };
    for (const step of ['version', 'session', 'send'] as const) {
      const { service, store, sendEvent } = setup();
      const wait = hooks();
      const afterWait = () => wait.waited.mock.calls.length > 0;
      store.sendVersion.mockImplementation(async () => {
        if (afterWait() && step === 'version') {
          wait.leave();
        }
        return store.sendVersion.mock.calls.length === 1 ? V1 : changed;
      });
      store.send.mockImplementation(async () => {
        if (afterWait() && step === 'send') {
          wait.leave();
        }
        return sendRow;
      });
      wait.recheck.mockImplementation(async () => {
        if (afterWait() && step === 'session') {
          wait.leave();
        }
      });
      sendEvent(EVENT_MS);
      await expect(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait)).resolves.toMatchObject({ status: 'prepared' });
      expect(wait.checkSwitches).toHaveBeenCalledTimes(step === 'version' ? 0 : 1);
      // Before the wait, and after it unless the client went before.
      expect(wait.recheck).toHaveBeenCalledTimes(step === 'version' ? 1 : 2);
      expect(store.send).toHaveBeenCalledTimes(step === 'send' ? 2 : 1);
      expect(wait.checkSend).toHaveBeenCalledTimes(1);
    }
  });

  it('ends the wait at the expiry of the token when it comes before waitSeconds, and the session check answers 401', async () => {
    const { service, store, clock } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = { ...hooks(), expiresAt: NOW + 600 };
    wait.recheck.mockResolvedValueOnce(undefined).mockRejectedValue(walletError(401, 'SessionInvalid'));
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait))).toEqual({
      status: 401,
      code: 'SessionInvalid',
    });
    expect(clock.now).toBe(NOW + 600);
    expect(wait.waited.mock.calls).toEqual([[600]]);
  });

  it('answers 404 SparkRequestNotFound for a send that is gone during the wait', async () => {
    const { service, store, sendEvent, clock } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue(undefined);
    store.send.mockResolvedValue(sendRow);
    sendEvent(EVENT_MS);
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks()))).toEqual({
      status: 404,
      code: 'SparkRequestNotFound',
    });
    expect(clock.now).toBe(NOW + EVENT_MS);
  });

  it('answers 404 SparkRequestNotFound for a send that is gone between the change and its read', async () => {
    const { service, store, sendEvent } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue({ status: 'failed', version: '2' });
    store.send.mockResolvedValueOnce(sendRow).mockResolvedValue(undefined);
    sendEvent(EVENT_MS);
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks()))).toEqual({
      status: 404,
      code: 'SparkRequestNotFound',
    });
  });

  it('answers the refusal of the switches after the wait, before the session', async () => {
    const { service, store } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    wait.checkSwitches.mockImplementation(() => {
      throw WalletErrors.walletNetworkDisabled();
    });
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 1, wait))).toEqual({
      status: 403,
      code: 'WalletNetworkDisabled',
    });
    // The switches refuse the read after the wait before its session check; the one call is that before the wait.
    expect(wait.recheck).toHaveBeenCalledTimes(1);
    // The wait is reported before the read that refuses, so the refusal's logged time leaves it out.
    expect(wait.waited.mock.calls).toEqual([[1000]]);
  });

  // The order of a request without a wait: the switches, the session, the send (404), the network of the send.
  it('answers the switches before a send that is gone during the wait', async () => {
    const { service, store, sendEvent } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue(undefined);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    wait.checkSwitches.mockImplementation(() => {
      throw WalletErrors.walletFamilyDisabled();
    });
    sendEvent(EVENT_MS);
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait))).toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
  });

  it('answers an ended session before a send that is gone during the wait', async () => {
    const { service, store, sendEvent } = setup();
    store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue(undefined);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    wait.recheck.mockResolvedValueOnce(undefined).mockRejectedValue(walletError(401, 'SessionInvalid'));
    sendEvent(EVENT_MS);
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait))).toEqual({
      status: 401,
      code: 'SessionInvalid',
    });
  });

  it('answers an ended session before the network of the send that was switched off during the wait', async () => {
    const { service, store } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    wait.recheck.mockResolvedValueOnce(undefined).mockRejectedValue(walletError(401, 'SessionInvalid'));
    wait.checkSend
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => {
        throw WalletErrors.walletNetworkDisabled();
      });
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 1, wait))).toEqual({
      status: 401,
      code: 'SessionInvalid',
    });
  });

  it('answers the network of the send switched off during the wait, after the session', async () => {
    const { service, store } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    wait.checkSend
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => {
        throw WalletErrors.walletNetworkDisabled();
      });
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 1, wait))).toEqual({
      status: 403,
      code: 'WalletNetworkDisabled',
    });
    expect(wait.recheck).toHaveBeenCalledTimes(2);
  });

  it('ends the wait with 401 at the event of the ended session, while the send stays unchanged', async () => {
    const { service, store, at, watch, clock } = setup();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    wait.recheck.mockResolvedValueOnce(undefined).mockRejectedValue(walletError(401, 'SessionInvalid'));
    at(EVENT_MS, () => watch.notify(sessionWaitPayload(SESSION)));
    expect(await code(service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait))).toEqual({
      status: 401,
      code: 'SessionInvalid',
    });
    expect(clock.now).toBe(NOW + EVENT_MS);
    expect(store.send).toHaveBeenCalledTimes(1);
    // The request's own session check answers the 401; the wait up to the event is reported before it.
    expect(wait.recheck).toHaveBeenCalledTimes(2);
    expect(wait.waited.mock.calls).toEqual([[EVENT_MS]]);
  });

  describe('the log of what only the read at the deadline finds', () => {
    /** One wait of a second without an event, and the time in which a late event may come. */
    async function atDeadline(
      prepare: (state: ReturnType<typeof setup>, wait: ReturnType<typeof hooks>) => void,
      expiresAt?: number,
    ) {
      const state = setup();
      state.store.sendVersion.mockResolvedValue(V1);
      state.store.send.mockResolvedValue(sendRow);
      const wait = { ...hooks(), ...(expiresAt === undefined ? {} : { expiresAt }) };
      prepare(state, wait);
      const answer = await state.service.awaitSend(ACCOUNT, ID, 'prepared', 1, wait).catch((error: unknown) => error);
      await new Promise<void>((resolve) => state.at(LATE_EVENT_MS + 1, resolve));
      return { answer, logged: state.watchLog.warn.mock.calls };
    }
    const DEFECT = [[expect.stringContaining('found by the read at its deadline')]];

    it('names a changed send', async () => {
      const { answer, logged } = await atDeadline(({ store }) => {
        store.sendVersion.mockReset();
        store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue({ status: 'signed', version: '2' });
        store.send.mockReset();
        store.send.mockResolvedValueOnce(sendRow).mockResolvedValue({ ...sendRow, status: 'signed' });
      });
      expect(answer).toMatchObject({ status: 'signed' });
      expect(logged).toEqual(DEFECT);
    });

    it('names a deleted send', async () => {
      const { answer, logged } = await atDeadline(({ store }) => {
        store.sendVersion.mockReset();
        store.sendVersion.mockResolvedValueOnce(V1).mockResolvedValue(undefined);
      });
      expect(answer).toMatchObject({ response: { code: 'SparkRequestNotFound' } });
      expect(logged).toEqual(DEFECT);
    });

    it('names an ended session', async () => {
      const { answer, logged } = await atDeadline((_state, wait) => {
        wait.recheck.mockResolvedValueOnce(undefined).mockRejectedValue(walletError(401, 'SessionInvalid'));
      });
      expect(answer).toMatchObject({ response: { code: 'SessionInvalid' } });
      expect(logged).toEqual(DEFECT);
    });

    it('names nothing for a client that goes during the session check, which answers 401 then', async () => {
      const { answer, logged } = await atDeadline((_state, wait) => {
        wait.recheck.mockResolvedValueOnce(undefined).mockImplementation(async () => {
          wait.leave();
          throw walletError(401, 'SessionInvalid');
        });
      });
      expect(answer).toMatchObject({ response: { code: 'SessionInvalid' } });
      expect(logged).toEqual([]);
    });

    it('names nothing for an unchanged send, a token that expired, and a check that failed otherwise', async () => {
      expect((await atDeadline(() => undefined)).logged).toEqual([]);
      const expired = await atDeadline((_state, wait) => {
        wait.recheck.mockResolvedValueOnce(undefined).mockRejectedValue(walletError(401, 'SessionInvalid'));
      }, NOW + 500);
      expect(expired.answer).toMatchObject({ response: { code: 'SessionInvalid' } });
      expect(expired.logged).toEqual([]);
      for (const error of [new Error('connection lost'), walletError(503, 'Unavailable')]) {
        const failed = await atDeadline((_state, wait) => {
          wait.recheck.mockResolvedValueOnce(undefined).mockRejectedValue(error);
        });
        expect(failed.answer).toBe(error);
        expect(failed.logged).toEqual([]);
      }
    });
  });

  it('waits only for its deadline without a watch that a listener feeds', async () => {
    const clock = { now: NOW };
    const store = fakeStore();
    const service = new SparkService(
      store as unknown as SparkStore,
      CONFIRMATION_OFF,
      () => clock.now,
      scheduledSleep(clock).sleep,
    );
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    const wait = hooks();
    await service.awaitSend(ACCOUNT, ID, 'prepared', 20, wait);
    expect(wait.waited.mock.calls).toEqual([[20_000]]);
  });

  it('lets at most maxSendWaitsPerAccount requests of one account wait at once, and answers a further one at once', async () => {
    const store = fakeStore();
    store.sendVersion.mockResolvedValue(V1);
    store.send.mockResolvedValue(sendRow);
    // No deadline comes in this test.
    const sleep = jest.fn(() => new Promise<void>(() => undefined));
    const watch = new SparkSendWatch(
      store as unknown as SparkStore,
      async () => new Set(),
      () => NOW,
      sleep,
    );
    const service = new SparkService(
      store as unknown as SparkStore,
      CONFIRMATION_OFF,
      () => NOW,
      sleep,
      undefined,
      watch,
    );
    /** Until so many waits have begun: each sets the timer of its deadline. */
    const waiting = async (count: number) => {
      while (sleep.mock.calls.length < count) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const cap = SPARK_LIMITS.maxSendWaitsPerAccount;
    const waits = Array.from({ length: cap }, () => service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks()));
    await waiting(cap);
    // One more of the same account answers the send it read, without waiting.
    await expect(service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks())).resolves.toMatchObject({
      status: 'prepared',
    });
    expect(sleep).toHaveBeenCalledTimes(cap);
    // Another account still waits.
    const other = service.awaitSend('account-2', ID, 'prepared', 20, hooks());
    await waiting(cap + 1);
    store.sendVersion.mockResolvedValue({ status: 'signed', version: '2' });
    store.send.mockResolvedValue({ ...sendRow, status: 'signed', signedAt: AT });
    // One event ends them all.
    watch.notify(sendWaitPayload(ID));
    await Promise.all([...waits, other]);
    // Every end of a wait gives its place back: a new request of the account waits again.
    store.sendVersion.mockResolvedValueOnce(V1);
    store.send.mockResolvedValueOnce(sendRow);
    const again = service.awaitSend(ACCOUNT, ID, 'prepared', 20, hooks());
    await waiting(cap + 2);
    watch.notify(sendWaitPayload(ID));
    await expect(again).resolves.toMatchObject({ status: 'signed' });
  });
});

describe('SparkService payments, receive and send', () => {
  describe('the shape of a payment', () => {
    const row = (overrides: Partial<PaymentRow> = {}): PaymentRow => ({
      id: 'p1',
      direction: 'send',
      method: 'spark',
      status: 'completed',
      amountSats: 2500,
      feeSats: 3,
      paidAt: AT,
      invoice: null,
      description: null,
      sendDestination: null,
      ...overrides,
    });

    it('has exactly the documented fields', () => {
      expect(Object.keys(paymentView(row())).sort()).toEqual(
        [
          'address',
          'amountSats',
          'description',
          'direction',
          'feeSats',
          'id',
          'invoice',
          'kind',
          'status',
          'time',
        ].sort(),
      );
      expect(paymentView(row())).toEqual({
        id: 'p1',
        direction: 'out',
        kind: 'spark',
        status: 'completed',
        amountSats: 2500,
        feeSats: 3,
        time: AT.toISOString(),
        invoice: null,
        address: null,
        description: null,
      });
    });

    it.each([
      ['send', 'out'],
      ['receive', 'in'],
    ] as const)('answers the direction %s as %s', (direction, expected) => {
      expect(paymentView(row({ direction })).direction).toBe(expected);
    });

    it.each(['lightning', 'spark'] as const)('answers the kind %s', (method) => {
      expect(paymentView(row({ method })).kind).toBe(method);
    });

    it.each(['pending', 'completed', 'failed'] as const)('answers the status %s', (status) => {
      expect(paymentView(row({ status })).status).toBe(status);
    });

    it('names the Spark address of the send that made a sent payment', () => {
      expect(paymentView(row({ sendDestination: 'spark1address' }))).toMatchObject({
        address: 'spark1address',
        invoice: null,
      });
    });

    it('names the invoice of a Lightning payment: the one the SDK reports, else the one the send named', () => {
      const lightning = { method: 'lightning' } as const;
      expect(paymentView(row({ ...lightning, invoice: 'lnbc1sdk', sendDestination: 'lnbc1send' }))).toMatchObject({
        invoice: 'lnbc1sdk',
        address: null,
      });
      expect(paymentView(row({ ...lightning, sendDestination: 'lnbc1send' }))).toMatchObject({
        invoice: 'lnbc1send',
        address: null,
      });
      // An invoice that was paid over Spark is still an invoice, never an address.
      expect(paymentView(row({ sendDestination: 'lnbc1send' }))).toMatchObject({ invoice: 'lnbc1send', address: null });
    });

    it('names neither for a received payment without an invoice, and carries the description', () => {
      expect(paymentView(row({ direction: 'receive' }))).toMatchObject({ invoice: null, address: null });
      expect(paymentView(row({ description: 'tea' })).description).toBe('tea');
    });

    it('never answers a field of the SDK', () => {
      const view = paymentView({ ...row(), details: { preimage: 'SECRET' }, method: 'spark' } as PaymentRow);
      expect(JSON.stringify(view)).not.toContain('SECRET');
      expect(view).not.toHaveProperty('details');
      expect(view).not.toHaveProperty('method');
      expect(view).not.toHaveProperty('paidAt');
    });
  });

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
        invoice: 'lnbc1invoice',
        description: 'tea',
        sendDestination: null,
      },
    ]);
    await expect(service.payments(ACCOUNT)).resolves.toEqual({
      payments: [
        {
          id: 'p1',
          direction: 'in',
          kind: 'lightning',
          status: 'completed',
          amountSats: 1000,
          feeSats: 0,
          time: AT.toISOString(),
          invoice: 'lnbc1invoice',
          address: null,
          description: 'tea',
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
    ).resolves.toEqual({
      id: ID,
      method: 'bolt11',
      amountSats: 1000,
      description: null,
      status: 'requested',
      paymentRequest: null,
      errorCode: null,
      invoiceExpiresAt: null,
      paid: false,
      paidAt: null,
      paymentId: null,
      amountFiat: null,
      rate: null,
      createdAt: AT.toISOString(),
      updatedAt: AT.toISOString(),
    });
    expect(store.createReceive).toHaveBeenCalledWith(
      ACCOUNT,
      { method: 'bolt11', amountSats: 1000, description: 'tea', fiat: null },
      SPARK_LIMITS.maxOpenRequests,
    );
    await service.createReceive(ACCOUNT, { method: 'sparkAddress' });
    expect(store.createReceive).toHaveBeenLastCalledWith(
      ACCOUNT,
      { method: 'sparkAddress', amountSats: null, description: null, fiat: null },
      SPARK_LIMITS.maxOpenRequests,
    );
    // No price is read for a request without an amount in fiat.
    expect(store.quote).not.toHaveBeenCalled();
  });

  describe('an invoice asked for in fiat', () => {
    const FIAT = { amount: '10.50', currency: 'chf' };
    // 10.50 CHF at 72514.31 CHF per bitcoin: 14479.86... sats, rounded up.
    const SATS = 14480;

    it('converts the amount to sats once with the current price, rounded up, and keeps amount and price', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue(QUOTE);
      store.createReceive.mockImplementation(
        async (_account: string, request: { amountSats: number; fiat: unknown }) => ({
          ...receiveRow,
          amountSats: request.amountSats,
          fiat: request.fiat,
        }),
      );
      const answer = await service.createReceive(ACCOUNT, { method: 'bolt11', amountFiat: FIAT, description: 'tea' });
      expect(store.quote).toHaveBeenCalledWith('chf');
      expect(store.createReceive).toHaveBeenCalledWith(
        ACCOUNT,
        {
          method: 'bolt11',
          amountSats: SATS,
          description: 'tea',
          fiat: { amount: '10.50', currency: 'chf', price: QUOTE.price, priceTime: QUOTE.sourceTime },
        },
        SPARK_LIMITS.maxOpenRequests,
      );
      expect(answer).toMatchObject({
        amountSats: SATS,
        amountFiat: { amount: '10.50', currency: 'chf' },
        rate: { currency: 'chf', price: QUOTE.price, time: QUOTE.sourceTime.toISOString() },
      });
      // The row's fiat is answered as amountFiat and rate only.
      expect(answer).not.toHaveProperty('fiat');
    });

    it('converts with the price of the currency the user entered', async () => {
      const { service, store } = setup();
      store.quote.mockImplementation(async (currency: string) =>
        currency === 'eur' ? { ...QUOTE, price: 50000 } : QUOTE,
      );
      store.createReceive.mockResolvedValue(receiveRow);
      await service.createReceive(ACCOUNT, { method: 'bolt11', amountFiat: { amount: '10', currency: 'eur' } });
      // 10 EUR at 50000 EUR per bitcoin: exactly 20000 sats.
      expect(store.createReceive).toHaveBeenCalledWith(
        ACCOUNT,
        expect.objectContaining({
          amountSats: 20000,
          fiat: expect.objectContaining({ currency: 'eur', price: 50000 }),
        }),
        SPARK_LIMITS.maxOpenRequests,
      );
    });

    it('answers the stored amount and price when the request is read again', async () => {
      const { service, store } = setup();
      store.receive.mockResolvedValue({
        ...receiveRow,
        amountSats: SATS,
        fiat: { amount: '10.50', currency: 'eur', price: 70000, priceTime: AT },
      });
      await expect(service.receive(ACCOUNT, ID)).resolves.toMatchObject({
        amountSats: SATS,
        amountFiat: { amount: '10.50', currency: 'eur' },
        rate: { currency: 'eur', price: 70000, time: AT.toISOString() },
      });
    });

    it('refuses an amount in sats and in fiat at once, before any price is read', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue(QUOTE);
      expect(
        await code(service.createReceive(ACCOUNT, { method: 'bolt11', amountSats: 1000, amountFiat: FIAT })),
      ).toEqual({ status: 400, code: 'SparkAmountConflict' });
      expect(store.quote).not.toHaveBeenCalled();
      expect(store.createReceive).not.toHaveBeenCalled();
    });

    it.each([
      ['a malformed amount', { amount: '10.505', currency: 'chf' }],
      ['a zero amount', { amount: '0', currency: 'chf' }],
      ['an unknown currency', { amount: '10', currency: 'gbp' }],
      ['no currency', { amount: '10' }],
    ])('refuses %s with 400 SparkAmountInvalid', async (_label, amountFiat) => {
      const { service, store } = setup();
      store.quote.mockResolvedValue(QUOTE);
      expect(await code(service.createReceive(ACCOUNT, { method: 'bolt11', amountFiat }))).toEqual({
        status: 400,
        code: 'SparkAmountInvalid',
      });
      expect(store.createReceive).not.toHaveBeenCalled();
    });

    it('refuses an amount in fiat for the Spark address', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue(QUOTE);
      expect(await code(service.createReceive(ACCOUNT, { method: 'sparkAddress', amountFiat: FIAT }))).toEqual({
        status: 400,
        code: 'SparkAmountInvalid',
      });
      expect(store.quote).not.toHaveBeenCalled();
      expect(store.createReceive).not.toHaveBeenCalled();
    });

    it('answers 503 PricesNotSynced without a price, and once the price is older than 120 seconds', async () => {
      const { service, store } = setup();
      const request = { method: 'bolt11' as const, amountFiat: FIAT };
      expect(await code(service.createReceive(ACCOUNT, request))).toEqual({ status: 503, code: 'PricesNotSynced' });
      store.quote.mockResolvedValue({ ...QUOTE, syncedAt: new Date(NOW - QUOTE_FRESH_MS - 1) });
      expect(await code(service.createReceive(ACCOUNT, request))).toEqual({ status: 503, code: 'PricesNotSynced' });
      expect(store.createReceive).not.toHaveBeenCalled();
    });

    it('answers 503 PricesNotSynced for a simulated price, however fresh, and still takes an amount in sats', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue({ ...QUOTE, simulated: true });
      store.createReceive.mockResolvedValue(receiveRow);
      expect(await code(service.createReceive(ACCOUNT, { method: 'bolt11', amountFiat: FIAT }))).toEqual({
        status: 503,
        code: 'PricesNotSynced',
      });
      expect(store.createReceive).not.toHaveBeenCalled();
      await service.createReceive(ACCOUNT, { method: 'bolt11', amountSats: 1000 });
      expect(store.createReceive).toHaveBeenCalledTimes(1);
    });

    it('refuses an amount worth more than all bitcoin at the current price', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue({ ...QUOTE, price: 0.01 });
      expect(
        await code(
          service.createReceive(ACCOUNT, { method: 'bolt11', amountFiat: { amount: '999999999', currency: 'chf' } }),
        ),
      ).toEqual({ status: 400, code: 'SparkAmountInvalid' });
      expect(store.createReceive).not.toHaveBeenCalled();
    });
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

  it('answers the expiry of the invoice of a receive request, and its payment once the sync service stored it', async () => {
    const { service, store } = setup();
    const invoice = BOLT11_INVOICE;
    const ready = { ...receiveRow, status: 'ready', paymentRequest: invoice };
    store.receive.mockResolvedValue(ready);
    const decoded = decodeBolt11(invoice);
    const expiresAt = bolt11ExpiresAt(decoded as NonNullable<typeof decoded>).toISOString();
    expect(decoded?.expirySeconds).toBe(3600);
    await expect(service.receive(ACCOUNT, ID)).resolves.toMatchObject({
      paymentRequest: invoice,
      invoiceExpiresAt: expiresAt,
      paid: false,
      paidAt: null,
      paymentId: null,
    });
    store.receive.mockResolvedValue({ ...ready, paidAt: AT, paymentId: 'payment-1' });
    await expect(service.receive(ACCOUNT, ID)).resolves.toMatchObject({
      invoiceExpiresAt: expiresAt,
      paid: true,
      paidAt: AT.toISOString(),
      paymentId: 'payment-1',
    });
    store.receive.mockResolvedValue({
      ...receiveRow,
      method: 'sparkAddress',
      status: 'ready',
      paymentRequest: VALID_SPARK_ADDRESS,
    });
    await expect(service.receive(ACCOUNT, ID)).resolves.toMatchObject({
      invoiceExpiresAt: null,
      paid: null,
      paidAt: null,
      paymentId: null,
    });
  });

  it('creates a send request to an invoice or a Spark address, normalized', async () => {
    const { service, store } = setup();
    store.createSend.mockResolvedValue({ row: sendRow, created: true });
    await expect(
      service.createSend(ACCOUNT, { destination: `  lightning:${BOLT11_INVOICE.toUpperCase()} ` }),
    ).resolves.toMatchObject({
      id: ID,
      preparedAt: AT.toISOString(),
      signedAt: null,
    });
    expect(store.createSend).toHaveBeenCalledWith(
      ACCOUNT,
      { destination: BOLT11_INVOICE, amountSats: null, clientRequestId: null, fiat: null, lnurl: null },
      SPARK_LIMITS.maxOpenRequests,
    );
    await service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 5 });
    expect(store.createSend).toHaveBeenLastCalledWith(
      ACCOUNT,
      { destination: VALID_SPARK_ADDRESS, amountSats: 5, clientRequestId: null, fiat: null, lnurl: null },
      SPARK_LIMITS.maxOpenRequests,
    );
    // Without a request id nothing is looked up, and without a fiat amount no price is read.
    expect(store.sendByClientRequest).not.toHaveBeenCalled();
    expect(store.quote).not.toHaveBeenCalled();
  });

  it('refuses a second unsettled send to the same invoice, and names the send that holds it', async () => {
    const { service, store } = setup();
    store.createSend.mockResolvedValue(undefined);
    store.unsettledSendTo.mockResolvedValue(OPEN_ID);
    const error = await service.createSend(ACCOUNT, { destination: BOLT11_INVOICE }).catch((caught) => caught);
    expect((error as HttpException).getResponse()).toEqual({
      statusCode: 409,
      code: 'SparkInvoiceSendOpen',
      message: 'SparkInvoiceSendOpen',
      sendId: OPEN_ID,
    });
    expect(store.unsettledSendTo).toHaveBeenCalledWith(ACCOUNT, BOLT11_INVOICE);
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
    expect(store.unsettledSendTo).toHaveBeenCalledTimes(1);
  });

  it('answers what the destination of a send is, and when its invoice expires', async () => {
    const { service, store } = setup();
    const invoice = bolt11Invoice({ hrp: 'lnbc2500u', fields: [expiryField(600)] });
    store.send.mockResolvedValue({ ...sendRow, destination: invoice });
    await expect(service.send(ACCOUNT, ID)).resolves.toEqual({
      id: ID,
      destination: invoice,
      kind: 'bolt11',
      invoiceExpiresAt: new Date((BOLT11_TIMESTAMP + 600) * 1000).toISOString(),
      amountSats: 1000,
      amountFiat: null,
      rate: null,
      lnurl: null,
      clientRequestId: null,
      status: 'prepared',
      package: { type: 'transfer' },
      // Handed through as the sync service stored it; the device reads and checks it.
      signContext: { purpose: 'send', leaves: [{ leafId: 'a' }] },
      swap: null,
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'lightning' },
      paymentId: null,
      errorCode: null,
      createdAt: AT.toISOString(),
      preparedAt: AT.toISOString(),
      signedAt: null,
      publishedAt: null,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      updatedAt: AT.toISOString(),
    });
    store.send.mockResolvedValue({ ...sendRow, destination: VALID_SPARK_ADDRESS });
    await expect(service.send(ACCOUNT, ID)).resolves.toMatchObject({ kind: 'sparkAddress', invoiceExpiresAt: null });
    // An invoice stored before the decoder read tagged fields: still an invoice, its expiry not known.
    store.send.mockResolvedValue({ ...sendRow, destination: bech32String('lnbc', 200) });
    await expect(service.send(ACCOUNT, ID)).resolves.toMatchObject({ kind: 'bolt11', invoiceExpiresAt: null });
  });

  it('answers the fiat amount of a send and the price it was converted with', async () => {
    const { service, store } = setup();
    store.send.mockResolvedValue({
      ...sendRow,
      destination: VALID_SPARK_ADDRESS,
      amountSats: 14_480,
      clientRequestId: REQUEST_ID,
      fiat: { amount: '10.50', currency: 'chf', price: 72514.31, priceTime: QUOTE.sourceTime },
    });
    const view = await service.send(ACCOUNT, ID);
    expect(view).toMatchObject({
      amountSats: 14_480,
      amountFiat: { amount: '10.50', currency: 'chf' },
      rate: { currency: 'chf', price: 72514.31, time: QUOTE.sourceTime.toISOString() },
      clientRequestId: REQUEST_ID,
    });
    expect(view).not.toHaveProperty('fiat');
  });

  it('refuses an invoice that has expired before a request is stored', async () => {
    const { service, store, clock } = setup();
    const invoice = bolt11Invoice({ timestamp: NOW / 1000 - 3600 });
    expect(await code(service.createSend(ACCOUNT, { destination: invoice }))).toEqual({
      status: 410,
      code: 'SparkInvoiceExpired',
    });
    expect(await code(service.createSend(ACCOUNT, { destination: BOLT11_SPEC.coffee }))).toEqual({
      status: 410,
      code: 'SparkInvoiceExpired',
    });
    expect(store.createSend).not.toHaveBeenCalled();
    // One second earlier it is still taken.
    clock.now = NOW - 1000;
    store.createSend.mockResolvedValue({ row: { ...sendRow, destination: invoice }, created: true });
    await expect(service.createSend(ACCOUNT, { destination: invoice })).resolves.toMatchObject({ kind: 'bolt11' });
  });

  describe('with a request id', () => {
    const stored = { ...sendRow, destination: VALID_SPARK_ADDRESS, amountSats: 5, clientRequestId: REQUEST_ID };

    it('stores the send under the id of the device, in lower case', async () => {
      const { service, store } = setup();
      store.createSend.mockResolvedValue({ row: stored, created: true });
      await expect(
        service.createSend(ACCOUNT, {
          destination: VALID_SPARK_ADDRESS,
          amountSats: 5,
          clientRequestId: REQUEST_ID.toUpperCase(),
        }),
      ).resolves.toMatchObject({ id: ID, clientRequestId: REQUEST_ID });
      expect(store.sendByClientRequest).toHaveBeenCalledWith(ACCOUNT, REQUEST_ID);
      expect(store.createSend).toHaveBeenCalledWith(
        ACCOUNT,
        { destination: VALID_SPARK_ADDRESS, amountSats: 5, clientRequestId: REQUEST_ID, fiat: null, lnurl: null },
        SPARK_LIMITS.maxOpenRequests,
      );
    });

    it('answers the same send for the same request, whatever became of it, and stores nothing', async () => {
      const { service, store } = setup();
      for (const status of ['requested', 'prepared', 'published', 'failed', 'expired']) {
        store.sendByClientRequest.mockResolvedValue({ ...stored, status });
        await expect(
          service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 5, clientRequestId: REQUEST_ID }),
        ).resolves.toMatchObject({ id: ID, status, clientRequestId: REQUEST_ID });
      }
      expect(store.createSend).not.toHaveBeenCalled();
    });

    it('answers the same send for an invoice that has expired since, and for a fiat amount without a fresh price', async () => {
      const { service, store } = setup();
      const invoice = bolt11Invoice({ timestamp: NOW / 1000 - 3600 });
      store.sendByClientRequest.mockResolvedValue({ ...stored, destination: invoice, amountSats: null });
      await expect(
        service.createSend(ACCOUNT, { destination: invoice.toUpperCase(), clientRequestId: REQUEST_ID }),
      ).resolves.toMatchObject({ id: ID, destination: invoice });
      // The sats of a fiat amount were fixed by the first request: no price is read again.
      const fiat = { amount: '10.50', currency: 'chf', price: 72514.31, priceTime: QUOTE.sourceTime };
      store.sendByClientRequest.mockResolvedValue({ ...stored, amountSats: 14_480, fiat });
      for (const amount of ['10.5', '10.50']) {
        await expect(
          service.createSend(ACCOUNT, {
            destination: VALID_SPARK_ADDRESS,
            amountFiat: { amount, currency: 'chf' },
            clientRequestId: REQUEST_ID,
          }),
        ).resolves.toMatchObject({ id: ID, amountSats: 14_480, amountFiat: { amount: '10.50', currency: 'chf' } });
      }
      expect(store.quote).not.toHaveBeenCalled();
      expect(store.createSend).not.toHaveBeenCalled();
    });

    it.each([
      ['another destination', { destination: sparkAddress(KEY_2G), amountSats: 5 }, stored],
      ['another amount', { destination: VALID_SPARK_ADDRESS, amountSats: 6 }, stored],
      [
        'a fiat amount where sats were asked',
        { destination: VALID_SPARK_ADDRESS, amountFiat: { amount: '1', currency: 'chf' } },
        stored,
      ],
      [
        'no amount where one was asked',
        { destination: BOLT11_INVOICE },
        { ...stored, destination: BOLT11_INVOICE, amountSats: 5 },
      ],
      [
        'an amount where none was asked',
        { destination: BOLT11_INVOICE, amountSats: 5 },
        { ...stored, destination: BOLT11_INVOICE, amountSats: null },
      ],
      [
        'sats where a fiat amount was asked',
        { destination: VALID_SPARK_ADDRESS, amountSats: 14_480 },
        { ...stored, amountSats: 14_480, fiat: { amount: '10.50', currency: 'chf', price: 1, priceTime: AT } },
      ],
      [
        'another fiat amount',
        { destination: VALID_SPARK_ADDRESS, amountFiat: { amount: '10.51', currency: 'chf' } },
        { ...stored, amountSats: 14_480, fiat: { amount: '10.50', currency: 'chf', price: 1, priceTime: AT } },
      ],
      [
        'another currency',
        { destination: VALID_SPARK_ADDRESS, amountFiat: { amount: '10.50', currency: 'eur' } },
        { ...stored, amountSats: 14_480, fiat: { amount: '10.50', currency: 'chf', price: 1, priceTime: AT } },
      ],
    ])('answers 409 SparkRequestIdConflict for the same id with %s', async (_label, request, row) => {
      const { service, store } = setup();
      store.sendByClientRequest.mockResolvedValue(row);
      expect(await code(service.createSend(ACCOUNT, { ...request, clientRequestId: REQUEST_ID }))).toEqual({
        status: 409,
        code: 'SparkRequestIdConflict',
      });
      expect(store.createSend).not.toHaveBeenCalled();
    });

    it('answers the send of a request with the same id that was stored a moment before', async () => {
      const { service, store } = setup();
      // Not there at the lookup, there at the insert: the store answers the first request's row.
      store.createSend.mockResolvedValue({ row: stored, created: false });
      await expect(
        service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 5, clientRequestId: REQUEST_ID }),
      ).resolves.toMatchObject({ id: ID });
      expect(
        await code(
          service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 6, clientRequestId: REQUEST_ID }),
        ),
      ).toEqual({ status: 409, code: 'SparkRequestIdConflict' });
    });
  });

  describe('with an amount in fiat', () => {
    const request = { destination: VALID_SPARK_ADDRESS, amountFiat: { amount: '10.50', currency: 'chf' } };

    it('converts the amount to sats once, rounded up, and stores the amount and the price', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue(QUOTE);
      const fiat = { amount: '10.50', currency: 'chf', price: 72514.31, priceTime: QUOTE.sourceTime };
      store.createSend.mockResolvedValue({
        row: { ...sendRow, destination: VALID_SPARK_ADDRESS, amountSats: 14_480, fiat },
        created: true,
      });
      await expect(service.createSend(ACCOUNT, request)).resolves.toMatchObject({
        amountSats: 14_480,
        amountFiat: { amount: '10.50', currency: 'chf' },
        rate: { currency: 'chf', price: 72514.31, time: QUOTE.sourceTime.toISOString() },
      });
      expect(store.quote).toHaveBeenCalledWith('chf');
      // 10.50 / 72514.31 BTC = 14479.9... sats: 14480 cover the amount, 14479 would not.
      expect(store.createSend).toHaveBeenCalledWith(
        ACCOUNT,
        { destination: VALID_SPARK_ADDRESS, amountSats: 14_480, clientRequestId: null, fiat, lnurl: null },
        SPARK_LIMITS.maxOpenRequests,
      );
    });

    it('takes a fiat amount for an invoice without an amount, and as the amount a Spark address needs', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue(QUOTE);
      store.createSend.mockResolvedValue({ row: sendRow, created: true });
      await service.createSend(ACCOUNT, { destination: BOLT11_INVOICE, amountFiat: { amount: '1', currency: 'chf' } });
      expect(store.createSend).toHaveBeenLastCalledWith(
        ACCOUNT,
        expect.objectContaining({ destination: BOLT11_INVOICE, amountSats: 1380 }),
        SPARK_LIMITS.maxOpenRequests,
      );
    });

    it('answers 503 PricesNotSynced without a price, and once the price is older than 120 seconds', async () => {
      const { service, store, clock } = setup();
      expect(await code(service.createSend(ACCOUNT, request))).toEqual({ status: 503, code: 'PricesNotSynced' });
      store.quote.mockResolvedValue(QUOTE);
      clock.now = QUOTE.syncedAt.getTime() + QUOTE_FRESH_MS + 1;
      expect(await code(service.createSend(ACCOUNT, request))).toEqual({ status: 503, code: 'PricesNotSynced' });
      expect(store.createSend).not.toHaveBeenCalled();
      // At exactly 120 seconds the price still counts as fresh, as on GET /v1/wallet/prices.
      clock.now = QUOTE.syncedAt.getTime() + QUOTE_FRESH_MS;
      store.createSend.mockResolvedValue({ row: sendRow, created: true });
      await expect(service.createSend(ACCOUNT, request)).resolves.toMatchObject({ id: ID });
    });

    it('converts with a price from one answer of the source to the next behind the 60 s cache of the proxy', async () => {
      const { service, store, clock } = setup();
      store.quote.mockResolvedValue(QUOTE);
      store.createSend.mockResolvedValue({ row: sendRow, created: true });
      // The source answered at the sync time. The read 30 s later gets the cached answer and renews nothing; the read
      // at 90 s gets the next answer of the source and has until 120 s to store it. No refusal in between.
      for (const age of [0, 30_000, 60_000, 60_001, 90_000, 119_999]) {
        clock.now = QUOTE.syncedAt.getTime() + age;
        await expect(service.createSend(ACCOUNT, request)).resolves.toMatchObject({ id: ID });
      }
      // The next answer is stored: its sync time counts from then on.
      store.quote.mockResolvedValue({ ...QUOTE, syncedAt: new Date(QUOTE.syncedAt.getTime() + 90_000) });
      clock.now = QUOTE.syncedAt.getTime() + 90_000 + QUOTE_FRESH_MS;
      await expect(service.createSend(ACCOUNT, request)).resolves.toMatchObject({ id: ID });
    });

    it('answers 503 PricesNotSynced for a simulated price, however fresh, and still takes an amount in sats', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue({ ...QUOTE, simulated: true });
      store.createSend.mockResolvedValue({ row: sendRow, created: true });
      expect(await code(service.createSend(ACCOUNT, request))).toEqual({ status: 503, code: 'PricesNotSynced' });
      expect(store.createSend).not.toHaveBeenCalled();
      await service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountSats: 1000 });
      expect(store.createSend).toHaveBeenCalledTimes(1);
    });

    it('answers 400 SparkAmountConflict for an amount in sats and in fiat at once', async () => {
      const { service, store } = setup();
      expect(await code(service.createSend(ACCOUNT, { ...request, amountSats: 5 }))).toEqual({
        status: 400,
        code: 'SparkAmountConflict',
      });
      // Before anything is read, also for a request id the account used before.
      expect(
        await code(service.createSend(ACCOUNT, { ...request, amountSats: 5, clientRequestId: REQUEST_ID })),
      ).toEqual({ status: 400, code: 'SparkAmountConflict' });
      expect(store.sendByClientRequest).not.toHaveBeenCalled();
      expect(store.quote).not.toHaveBeenCalled();
    });

    it.each([
      ['a number as amount', { amount: 10.5, currency: 'chf' }],
      ['an amount of zero', { amount: '0.00', currency: 'chf' }],
      ['three decimal places', { amount: '1.005', currency: 'chf' }],
      ['a negative amount', { amount: '-1', currency: 'chf' }],
      ['an exponent', { amount: '1e3', currency: 'chf' }],
      ['ten digits before the point', { amount: '1000000000', currency: 'chf' }],
      ['a leading zero', { amount: '01', currency: 'chf' }],
      ['no amount', { currency: 'chf' }],
      ['an unknown currency', { amount: '1', currency: 'gbp' }],
      ['a currency in upper case', { amount: '1', currency: 'CHF' }],
      ['no currency', { amount: '1' }],
      ['an empty object', {}],
      ['null', null],
      ['a string', '10.50 chf'],
    ])('answers 400 SparkAmountInvalid for %s', async (_label, amountFiat) => {
      const { service, store } = setup();
      store.quote.mockResolvedValue(QUOTE);
      expect(await code(service.createSend(ACCOUNT, { destination: VALID_SPARK_ADDRESS, amountFiat }))).toEqual({
        status: 400,
        code: 'SparkAmountInvalid',
      });
      expect(store.quote).not.toHaveBeenCalled();
      expect(store.createSend).not.toHaveBeenCalled();
    });

    it('answers 400 SparkAmountInvalid when the amount is worth more than all bitcoin', async () => {
      const { service, store } = setup();
      store.quote.mockResolvedValue({ ...QUOTE, price: 0.01 });
      expect(
        await code(
          service.createSend(ACCOUNT, {
            destination: VALID_SPARK_ADDRESS,
            amountFiat: { amount: '999999999.99', currency: 'usd' },
          }),
        ),
      ).toEqual({ status: 400, code: 'SparkAmountInvalid' });
      expect(store.createSend).not.toHaveBeenCalled();
    });
  });

  // README.md "Swap": both positions of the switch `dfxSwap`, set by the tests themselves.
  describe('with the swap through DFX whose deposit it pays', () => {
    const SWAP = { orderUid: 'Q0000000000000201', targetAssetId: 'Ethereum:ETH', targetAmount: '0.0123' };
    const request = { destination: VALID_SPARK_ADDRESS, amountSats: 5 };
    const on = () => setup(undefined, featuresWith({ transactionPasskeyConfirmation: false, dfxSwap: true }));
    const off = () => setup(undefined, featuresWith({ transactionPasskeyConfirmation: false, dfxSwap: false }));
    const stored = { ...sendRow, destination: VALID_SPARK_ADDRESS, amountSats: 5, clientRequestId: REQUEST_ID };

    it('on: stores the swap with the send and answers it as dfxSwap, next to the leaf swap', async () => {
      const { service, store, targetDecimals } = on();
      store.createSend.mockResolvedValue({ row: { ...stored, dfxSwap: SWAP }, created: true });
      await expect(service.createSend(ACCOUNT, { ...request, swap: SWAP })).resolves.toMatchObject({
        dfxSwap: SWAP,
        swap: null,
      });
      expect(targetDecimals).toHaveBeenCalledWith('Ethereum:ETH');
      expect(store.createSend).toHaveBeenCalledWith(
        ACCOUNT,
        { ...request, clientRequestId: null, fiat: null, lnurl: null, dfxSwap: SWAP },
        SPARK_LIMITS.maxOpenRequests,
      );
      store.send.mockResolvedValue({ ...stored, dfxSwap: null });
      await expect(service.send(ACCOUNT, ID)).resolves.toMatchObject({ dfxSwap: null });
    });

    it('off: refuses a send with a swap before anything is read, and stores and answers any other as before', async () => {
      const { service, store, targetDecimals } = off();
      expect(await code(service.createSend(ACCOUNT, { ...request, swap: SWAP }))).toEqual({
        status: 403,
        code: 'WalletFeatureDisabled',
      });
      expect(await code(service.createSend(ACCOUNT, { ...request, swap: null }))).toEqual({
        status: 403,
        code: 'WalletFeatureDisabled',
      });
      expect(targetDecimals).not.toHaveBeenCalled();
      expect(store.createSend).not.toHaveBeenCalled();
      // A send of a swap that was started while the feature was on goes on: it is answered without its swap.
      store.createSend.mockResolvedValue({ row: { ...stored, dfxSwap: SWAP }, created: true });
      expect(await service.createSend(ACCOUNT, request)).not.toHaveProperty('dfxSwap');
      expect(store.createSend.mock.calls[0][1]).toEqual({
        ...request,
        clientRequestId: null,
        fiat: null,
        lnurl: null,
      });
      store.send.mockResolvedValue({ ...stored, dfxSwap: SWAP });
      expect(await service.send(ACCOUNT, ID)).not.toHaveProperty('dfxSwap');
      // Its repetition is the same send, though the request can not name the swap now.
      store.sendByClientRequest.mockResolvedValue({ ...stored, dfxSwap: SWAP });
      await expect(service.createSend(ACCOUNT, { ...request, clientRequestId: REQUEST_ID })).resolves.toMatchObject({
        id: ID,
      });
    });

    it.each([
      ['no object', 'Q0000000000000201'],
      ['null', null],
      ['a target DFX does not offer now', { ...SWAP, targetAssetId: 'Ethereum:USDT' }],
      ['more decimals than the target has', { ...SWAP, targetAssetId: 'Bitcoin:BTC', targetAmount: '0.000000001' }],
      ['the asset of the wallet itself as target', { ...SWAP, targetAssetId: 'Spark:BTC' }],
      ['an amount of zero', { ...SWAP, targetAmount: '0' }],
    ])('answers 400 SwapInvalid for %s and stores nothing', async (_label, swap) => {
      const { service, store } = on();
      expect(await code(service.createSend(ACCOUNT, { ...request, swap }))).toEqual({
        status: 400,
        code: 'SwapInvalid',
      });
      expect(store.createSend).not.toHaveBeenCalled();
    });

    it('on: answers the same send for the same swap, and 409 SparkRequestIdConflict for another or none', async () => {
      const { service, store, targetDecimals } = on();
      // The repetition of a send the wallet has started is the same send, also when DFX stopped offering its target.
      targetDecimals.mockResolvedValue(undefined);
      store.sendByClientRequest.mockResolvedValue({ ...stored, dfxSwap: SWAP });
      const again = { ...request, clientRequestId: REQUEST_ID };
      await expect(service.createSend(ACCOUNT, { ...again, swap: { ...SWAP } })).resolves.toMatchObject({ id: ID });
      for (const other of [again, { ...again, swap: { ...SWAP, orderUid: 'Q0000000000000202' } }]) {
        expect(await code(service.createSend(ACCOUNT, other))).toEqual({ status: 409, code: 'SparkRequestIdConflict' });
      }
      expect(store.createSend).not.toHaveBeenCalled();
    });
  });

  it('lists the sends that are not final and those that ended in the last 24 hours, each as GET send answers it', async () => {
    const { service, store } = setup();
    await expect(service.sends(ACCOUNT)).resolves.toEqual({ sends: [] });
    expect(store.listSends).toHaveBeenLastCalledWith(ACCOUNT, false, {
      unfinished: 50,
      final: 20,
      finalSeconds: 86_400,
    });
    const rows = [
      { ...sendRow, destination: VALID_SPARK_ADDRESS, clientRequestId: REQUEST_ID },
      { ...sendRow, id: OPEN_ID, destination: BOLT11_INVOICE, status: 'published', publishedAt: AT },
    ];
    store.listSends.mockResolvedValue(rows);
    store.send.mockResolvedValueOnce(rows[0]).mockResolvedValueOnce(rows[1]);
    const listed = await service.sends(ACCOUNT, true);
    expect(store.listSends).toHaveBeenLastCalledWith(ACCOUNT, true, {
      unfinished: 50,
      final: 20,
      finalSeconds: 86_400,
    });
    // The same shape as the single send, field for field.
    expect(listed).toEqual({ sends: [await service.send(ACCOUNT, ID), await service.send(ACCOUNT, OPEN_ID)] });
    expect(listed.sends[0]).toMatchObject({ id: ID, kind: 'sparkAddress', clientRequestId: REQUEST_ID, rate: null });
    expect(listed.sends[1]).toMatchObject({ id: OPEN_ID, kind: 'bolt11', status: 'published' });
    expect(SPARK_LIMITS).toMatchObject({
      maxListedUnfinishedSends: 50,
      maxListedFinalSends: 20,
      listedFinalSeconds: 86_400,
    });
  });

  describe('renewing a send', () => {
    const requested = {
      ...sendRow,
      destination: VALID_SPARK_ADDRESS,
      status: 'requested',
      package: null,
      amountSat: null,
      feeSat: null,
      target: null,
      preparedAt: null,
      expiresAt: null,
    };

    it('sends a prepared send back to be prepared again and answers it', async () => {
      const { service, store } = setup();
      store.send
        .mockResolvedValueOnce({ ...sendRow, destination: VALID_SPARK_ADDRESS })
        .mockResolvedValueOnce(requested);
      await expect(service.renewSend(ACCOUNT, ID)).resolves.toMatchObject({
        id: ID,
        status: 'requested',
        package: null,
        expiresAt: null,
      });
      expect(store.renewSend).toHaveBeenCalledWith(ACCOUNT, ID, SPARK_LIMITS.maxOpenRequests);
    });

    it.each([
      ['whose package has run out', { status: 'prepared', expiresAt: new Date(NOW - 1000) }],
      ['the sync service set expired', { status: 'expired', expiresAt: new Date(NOW - 1000) }],
      ['to an invoice that is still valid', { status: 'prepared', destination: BOLT11_INVOICE }],
    ])('renews a send %s', async (_label, row) => {
      const { service, store } = setup();
      store.send
        .mockResolvedValueOnce({ ...sendRow, destination: VALID_SPARK_ADDRESS, ...row })
        .mockResolvedValueOnce(requested);
      await expect(service.renewSend(ACCOUNT, ID)).resolves.toMatchObject({ status: 'requested' });
      expect(store.renewSend).toHaveBeenCalledTimes(1);
    });

    it('answers a send that is requested already as it is, so the request can be sent again', async () => {
      const { service, store } = setup();
      store.send.mockResolvedValue(requested);
      await expect(service.renewSend(ACCOUNT, ID)).resolves.toMatchObject({ id: ID, status: 'requested' });
      expect(store.renewSend).not.toHaveBeenCalled();
    });

    it('answers 404 SparkRequestNotFound for a send the account does not have', async () => {
      const { service, store } = setup();
      expect(await code(service.renewSend(ACCOUNT, ID))).toEqual({ status: 404, code: 'SparkRequestNotFound' });
      expect(store.renewSend).not.toHaveBeenCalled();
    });

    it.each([
      ['signed', { status: 'signed', signedAt: AT }],
      ['publishing', { status: 'publishing', signedAt: AT }],
      ['published', { status: 'published', signedAt: AT, publishedAt: AT }],
      ['unknown', { status: 'unknown', signedAt: AT }],
      ['failed', { status: 'failed', errorCode: 'insufficient-funds' }],
      ['refused', { status: 'refused', errorCode: 'user-declined' }],
      ['expired after its signature', { status: 'expired', signedAt: AT }],
    ])('answers 409 SparkRequestClosed for a send that is %s, and changes nothing', async (_label, row) => {
      const { service, store } = setup();
      store.send.mockResolvedValue({ ...sendRow, destination: VALID_SPARK_ADDRESS, ...row });
      expect(await code(service.renewSend(ACCOUNT, ID))).toEqual({ status: 409, code: 'SparkRequestClosed' });
      expect(store.renewSend).not.toHaveBeenCalled();
    });

    it('answers 410 SparkInvoiceExpired when the invoice itself has expired, from the second it does', async () => {
      const { service, store, clock } = setup();
      const invoice = bolt11Invoice({ timestamp: NOW / 1000 - 3600 });
      store.send.mockResolvedValue({ ...sendRow, destination: invoice, expiresAt: new Date(NOW - 1000) });
      expect(await code(service.renewSend(ACCOUNT, ID))).toEqual({ status: 410, code: 'SparkInvoiceExpired' });
      store.send.mockResolvedValue({ ...sendRow, destination: invoice, status: 'expired' });
      expect(await code(service.renewSend(ACCOUNT, ID))).toEqual({ status: 410, code: 'SparkInvoiceExpired' });
      expect(store.renewSend).not.toHaveBeenCalled();
      clock.now = NOW - 1000;
      store.send
        .mockResolvedValueOnce({ ...sendRow, destination: invoice })
        .mockResolvedValueOnce({ ...requested, destination: invoice });
      await expect(service.renewSend(ACCOUNT, ID)).resolves.toMatchObject({ status: 'requested', kind: 'bolt11' });
    });

    it.each([
      ['gone', undefined, { status: 404, code: 'SparkRequestNotFound' }],
      ['signed meanwhile', { ...sendRow, status: 'signed', signedAt: AT }, { status: 409, code: 'SparkRequestClosed' }],
      ['refused meanwhile', { ...sendRow, status: 'refused' }, { status: 409, code: 'SparkRequestClosed' }],
      [
        'expired after a signature',
        { ...sendRow, status: 'expired', signedAt: AT },
        { status: 409, code: 'SparkRequestClosed' },
      ],
    ])('names why a renewal changed nothing: %s', async (_label, after, expected) => {
      const { service, store } = setup();
      store.renewSend.mockResolvedValue(false);
      store.send.mockResolvedValueOnce({ ...sendRow, destination: VALID_SPARK_ADDRESS }).mockResolvedValue(after);
      expect(await code(service.renewSend(ACCOUNT, ID))).toEqual(expected);
    });

    it('answers the send when another request renewed it meanwhile', async () => {
      const { service, store } = setup();
      store.renewSend.mockResolvedValue(false);
      store.send.mockResolvedValueOnce({ ...sendRow, destination: VALID_SPARK_ADDRESS }).mockResolvedValue(requested);
      await expect(service.renewSend(ACCOUNT, ID)).resolves.toMatchObject({ status: 'requested' });
    });

    it('answers 409 SparkInvoiceSendOpen with the send that holds the invoice of an expired send by now', async () => {
      const { service, store } = setup();
      const expired = { ...sendRow, destination: BOLT11_INVOICE, status: 'expired' };
      store.renewSend.mockResolvedValue(false);
      store.send.mockResolvedValue(expired);
      store.unsettledSendTo.mockResolvedValue(OPEN_ID);
      const error = await service.renewSend(ACCOUNT, ID).catch((caught) => caught);
      expect((error as HttpException).getResponse()).toEqual({
        statusCode: 409,
        code: 'SparkInvoiceSendOpen',
        message: 'SparkInvoiceSendOpen',
        sendId: OPEN_ID,
      });
      expect(store.unsettledSendTo).toHaveBeenCalledWith(ACCOUNT, BOLT11_INVOICE);
    });

    it('answers 429 SparkTooManyOpenRequests for an expired send at the open cap', async () => {
      const { service, store } = setup();
      store.renewSend.mockResolvedValue(false);
      store.send.mockResolvedValue({ ...sendRow, destination: VALID_SPARK_ADDRESS, status: 'expired' });
      expect(await code(service.renewSend(ACCOUNT, ID))).toEqual({ status: 429, code: 'SparkTooManyOpenRequests' });
    });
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
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer' }, false, undefined);
  });

  it('stores a signature of 74,664 bytes, the size of an answer over 14 leaves', async () => {
    const { service, store } = setup();
    store.send.mockResolvedValue({ ...sendRow, status: 'signed', signedAt: AT });
    const signature = answerOfBytes(LEAF_SWAP_ANSWER_BYTES);
    await expect(service.signSend(ACCOUNT, ID, signature)).resolves.toMatchObject({ status: 'signed' });
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, signature, false, undefined);
  });

  it('stores a signature of exactly 512 KiB and refuses one byte more', async () => {
    const { service, store } = setup();
    store.send.mockResolvedValue({ ...sendRow, status: 'signed', signedAt: AT });
    const largest = answerOfBytes(ANSWER_LIMIT_BYTES);
    await expect(service.signSend(ACCOUNT, ID, largest)).resolves.toMatchObject({ status: 'signed' });
    expect(store.signSend).toHaveBeenCalledTimes(1);
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, largest, false, undefined);
    expect(await code(service.signSend(ACCOUNT, ID, answerOfBytes(ANSWER_LIMIT_BYTES + 1)))).toEqual({
      status: 413,
      code: 'SparkAnswerTooLarge',
    });
    expect(store.signSend).toHaveBeenCalledTimes(1);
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
    [
      'prepared without a package, waiting for its swap',
      { ...sendRow, package: null, signContext: null, swapSats: 1100 },
      { status: 409, code: 'SparkRequestClosed' },
    ],
  ])('names why a signature was not stored: %s', async (_label, row, expected) => {
    const { service, store } = setup();
    store.signSend.mockResolvedValue(false);
    store.send.mockResolvedValue(row);
    expect(await code(service.signSend(ACCOUNT, ID, {}))).toEqual(expected);
  });

  describe('a send that needs a leaf swap first', () => {
    const waiting = { ...sendRow, package: null, signContext: null, swapSats: 1100, confirmedAt: null };

    it('answers the swap the user confirms with amount and fee, and no package before it', async () => {
      const { service, store } = setup();
      store.send.mockResolvedValue(waiting);
      await expect(service.send(ACCOUNT, ID)).resolves.toMatchObject({
        status: 'prepared',
        package: null,
        signContext: null,
        amountSat: 1000,
        feeSat: 3,
        swap: { sats: 1100, confirmedAt: null },
      });
      const view = (await service.send(ACCOUNT, ID)) as Record<string, unknown>;
      // The row's own names for the swap are not answered next to `swap`.
      expect(Object.keys(view)).not.toEqual(expect.arrayContaining(['swapSats']));
      expect(Object.keys(view)).not.toEqual(expect.arrayContaining(['confirmedAt']));
    });

    it('stores the confirmation and answers the send with it', async () => {
      const { service, store } = setup();
      store.confirmSend.mockResolvedValue(true);
      store.send.mockResolvedValue({ ...waiting, confirmedAt: AT });
      await expect(service.confirmSend(ACCOUNT, ID)).resolves.toMatchObject({
        id: ID,
        swap: { sats: 1100, confirmedAt: AT.toISOString() },
      });
      expect(store.confirmSend.mock.calls).toEqual([[ACCOUNT, ID]]);
    });

    it('answers a send that is confirmed already as it is: the confirmation is stored once', async () => {
      const { service, store } = setup();
      store.confirmSend.mockResolvedValue(false);
      // Confirmed before, with or without its package by now.
      store.send.mockResolvedValue({ ...waiting, confirmedAt: AT });
      await expect(service.confirmSend(ACCOUNT, ID)).resolves.toMatchObject({
        package: null,
        swap: { sats: 1100, confirmedAt: AT.toISOString() },
      });
      store.send.mockResolvedValue({ ...sendRow, swapSats: 1100, confirmedAt: AT });
      await expect(service.confirmSend(ACCOUNT, ID)).resolves.toMatchObject({
        package: { type: 'transfer' },
        swap: { sats: 1100, confirmedAt: AT.toISOString() },
      });
    });

    it.each([
      ['unknown', undefined, { status: 404, code: 'SparkRequestNotFound' }],
      ['not prepared yet', { ...waiting, status: 'requested' }, { status: 409, code: 'SparkRequestClosed' }],
      ['failed', { ...waiting, status: 'failed' }, { status: 409, code: 'SparkRequestClosed' }],
      [
        'confirmed, then signed',
        { ...waiting, status: 'signed', confirmedAt: AT },
        { status: 409, code: 'SparkRequestClosed' },
      ],
      ['run out before the confirmation', waiting, { status: 410, code: 'SparkRequestExpired' }],
    ])('names why a confirmation was not stored: %s', async (_label, row, expected) => {
      const { service, store } = setup();
      store.confirmSend.mockResolvedValue(false);
      store.send.mockResolvedValue(row);
      expect(await code(service.confirmSend(ACCOUNT, ID))).toEqual(expected);
    });

    it('answers a prepared send with its package as it is: the device confirms every send before it signs', async () => {
      const { service, store } = setup();
      store.confirmSend.mockResolvedValue(false);
      store.send.mockResolvedValue(sendRow);
      await expect(service.confirmSend(ACCOUNT, ID)).resolves.toMatchObject({ id: ID, status: 'prepared' });
    });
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
