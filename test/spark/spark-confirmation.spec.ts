import { HttpException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { ConfirmationBegin, TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import {
  SPARK_CONFIRMATION_DOMAIN,
  SparkConfirmationTarget,
  challengeConfirms,
  confirmationChallenge,
  confirmationDigest,
} from '../../src/passkey/transaction-confirmation';
import { useTransactionConfirmation } from '../../src/passkey/transaction-confirmation-use';
import { SparkService } from '../../src/spark/spark.service';
import type { SendRow, SparkStore } from '../../src/spark/spark.store';
import { featuresWith } from '../wallet-features.fixtures';

// The passkey confirmation of a Spark send (feature `transactionPasskeyConfirmation`, README.md "Transaction
// confirmation", "Spark sends"): bound to the send, its request id, destination, amount, fee and leaf swap; checked and
// used up before the device signs anything; a signature only for a package confirmed with its amount and fee.

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000aa';
const ID = '00000000-0000-4000-8000-000000000002';
const OTHER_ID = '00000000-0000-4000-8000-000000000003';
const SESSION = 'session-key';
const CREDENTIAL = 'cred-of-the-account';
const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const AT = new Date(NOW - 1000);

function row(change: Partial<SendRow> = {}): SendRow {
  return {
    id: ID,
    destination: 'lnbcrt10u1example',
    amountSats: 1000,
    clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01',
    fiat: null,
    lnurl: null,
    dfxSwap: null,
    status: 'prepared',
    package: { type: 'transfer' },
    signContext: { purpose: 'send', leaves: [] },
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
    ...change,
  };
}

/**
 * The passkey side as `TransactionConfirmations` with `PasskeyService` does it, in memory: a begin stores a challenge
 * of the account and session that carries the digest of the target; a check accepts an assertion only of the account's
 * passkey, for an unused stored challenge of the same account and session whose digest is that of exactly the target
 * it is checked against. The use (`useTransactionConfirmation`) deletes the challenge.
 */
function fakeConfirmations() {
  const challenges = new Map<string, { challenge: string; accountId: string; sessionKey: string }>();
  let next = 0;
  const confirmations = {
    begin: jest.fn(async (accountId: string, sessionKey: string, _client: unknown, target: SparkConfirmationTarget) => {
      const challengeId = `challenge-${++next}`;
      const challenge = Buffer.from(confirmationChallenge(target)).toString('base64url');
      challenges.set(challengeId, { challenge, accountId, sessionKey });
      return { kind: 'passkey', challengeId, options: { challenge } } as unknown as ConfirmationBegin;
    }),
    check: jest.fn(
      async (accountId: string, sessionKey: string | undefined, target: SparkConfirmationTarget, body: unknown) => {
        if (body === undefined || body === null) {
          throw new HttpException({ code: 'TransactionConfirmationRequired' }, 403);
        }
        const payload = body as { challengeId?: string; response?: { id?: string } };
        const stored = challenges.get(payload.challengeId as string);
        if (
          !stored ||
          stored.accountId !== accountId ||
          stored.sessionKey !== sessionKey ||
          payload.response?.id !== CREDENTIAL ||
          !challengeConfirms(stored.challenge, target)
        ) {
          throw new HttpException({ code: 'TransactionConfirmationInvalid' }, 400);
        }
        return {
          challengeId: payload.challengeId as string,
          challenge: stored.challenge,
          walletAccountId: accountId,
          sessionKey,
          credentialId: CREDENTIAL,
        };
      },
    ),
  };
  // The use: the DELETE of the challenge as `useTransactionConfirmation` runs it, against the stored challenges.
  const tx = {
    query: jest.fn(async (_sql: string, params: unknown[]) => {
      const [challengeId, challenge] = params as [string, string];
      const stored = challenges.get(challengeId);
      if (!stored || stored.challenge !== challenge) {
        return [{ count: 0 }];
      }
      challenges.delete(challengeId);
      return [{ count: 1 }];
    }),
  };
  return { confirmations, tx, challenges };
}

function setup(features = featuresWith({}), withConfirmations = true) {
  let current: SendRow | undefined = row();
  const { confirmations, tx } = fakeConfirmations();
  const store = {
    send: jest.fn(async (accountId: string, id: string) =>
      accountId === ACCOUNT && id === current?.id ? current : undefined,
    ),
    confirmSendWith: jest.fn(
      async (
        _accountId: string,
        _id: string,
        target: { amountSat: number; feeSat: number },
        use: (runner: typeof tx) => Promise<void>,
      ) => {
        await use(tx);
        current = { ...(current as SendRow), passkeyConfirmation: { at: AT, ...target } };
      },
    ),
    confirmSend: jest.fn(async () => false),
    signSend: jest.fn(async (_accountId: string, _id: string, _signature: unknown, confirmed: boolean) => {
      const send = current as SendRow;
      const ok =
        !confirmed ||
        (send.passkeyConfirmation !== null &&
          send.passkeyConfirmation.amountSat === send.amountSat &&
          send.passkeyConfirmation.feeSat === send.feeSat);
      if (ok) current = { ...send, status: 'signed', signedAt: AT };
      return ok;
    }),
  };
  const service = new SparkService(
    store as unknown as SparkStore,
    features,
    () => NOW,
    undefined,
    withConfirmations ? (confirmations as unknown as Pick<TransactionConfirmations, 'begin' | 'check'>) : undefined,
  );
  return {
    store,
    service,
    confirmations,
    set: (change: Partial<SendRow>) => (current = { ...(current as SendRow), ...change }),
  };
}

async function code(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  const error = await promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(HttpException);
  return {
    status: (error as HttpException).getStatus(),
    code: ((error as HttpException).getResponse() as { code: string }).code,
  };
}

/** The begin, then the assertion the device makes for its challenge with the account's passkey. */
async function assertion(service: SparkService, id = ID, credential = CREDENTIAL) {
  const begun = (await service.beginConfirmation(ACCOUNT, SESSION, null, id)) as unknown as {
    challengeId: string;
    sendId: string;
  };
  return { challengeId: begun.challengeId, response: { id: credential } };
}

describe('the digest of a Spark send', () => {
  const target: SparkConfirmationTarget = {
    kind: 'spark-send',
    sendId: ID.toUpperCase(),
    clientRequestId: '0B9D0B1C-6C1F-4D6E-9D1E-0C5C7B6A5F01',
    destination: 'lnbcrt10u1example',
    amountSat: 1000,
    feeSat: 3,
    swapSats: null,
  };

  it('is SHA-256 of its domain and fields, one per line, as the device computes it', () => {
    const text = [
      SPARK_CONFIRMATION_DOMAIN,
      ID,
      target.clientRequestId?.toLowerCase(),
      target.destination,
      '1000',
      '3',
      '',
    ];
    const expected = createHash('sha256').update(text.join('\n')).digest();
    expect(confirmationDigest(target)).toEqual(expected);
    expect(SPARK_CONFIRMATION_DOMAIN).toBe('dfx-wallet-spark-send-confirmation:v1');
    const swap = { ...target, clientRequestId: null, swapSats: 16384 };
    const swapText = [SPARK_CONFIRMATION_DOMAIN, ID, '', target.destination, '1000', '3', '16384'];
    expect(confirmationDigest(swap)).toEqual(createHash('sha256').update(swapText.join('\n')).digest());
  });

  it('is never the digest of a Bitcoin payment', () => {
    const bitcoin = { blockchain: 'Bitcoin', prepareId: ID, txid: 'ab'.repeat(32) };
    expect(confirmationDigest(target)).not.toEqual(confirmationDigest(bitcoin));
  });

  it.each([
    ['another send', { sendId: OTHER_ID }],
    ['another request id', { clientRequestId: null }],
    ['another destination', { destination: 'lnbcrt10u1other' }],
    ['another amount', { amountSat: 1001 }],
    ['another fee', { feeSat: 4 }],
    ['a swap', { swapSats: 0 }],
  ])('changes with %s, so the challenge confirms no other send', (_label, change) => {
    const challenge = Buffer.from(confirmationChallenge(target)).toString('base64url');
    expect(challengeConfirms(challenge, target)).toBe(true);
    expect(challengeConfirms(challenge, { ...target, ...change })).toBe(false);
  });
});

describe('SparkService passkey confirmation of a send (transactionPasskeyConfirmation on)', () => {
  it('begins a challenge bound to the send as it is prepared now, with its id', async () => {
    const { service, confirmations } = setup();
    const begun = await service.beginConfirmation(ACCOUNT, SESSION, null, ID, 'https://app.dfx.swiss');
    expect(begun).toMatchObject({ kind: 'passkey', sendId: ID });
    expect(confirmations.begin).toHaveBeenCalledWith(
      ACCOUNT,
      SESSION,
      null,
      {
        kind: 'spark-send',
        sendId: ID,
        clientRequestId: row().clientRequestId,
        destination: row().destination,
        amountSat: 1000,
        feeSat: 3,
        swapSats: null,
      },
      'https://app.dfx.swiss',
    );
  });

  it('takes the confirmation, uses it up, and then stores the signature of exactly that package', async () => {
    const { service, store } = setup();
    const confirmation = await assertion(service);
    await expect(service.confirmSend(ACCOUNT, ID, SESSION, confirmation)).resolves.toMatchObject({ id: ID });
    expect(store.confirmSendWith).toHaveBeenCalledWith(
      ACCOUNT,
      ID,
      expect.objectContaining({ amountSat: 1000, feeSat: 3, swapSats: null }),
      expect.any(Function),
    );
    await expect(service.signSend(ACCOUNT, ID, { type: 'transfer' })).resolves.toMatchObject({ status: 'signed' });
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer' }, true, undefined);
  });

  it('answers a repeat of a taken confirmation (its answer was lost) without checking it again', async () => {
    const { service, confirmations } = setup();
    const confirmation = await assertion(service);
    await service.confirmSend(ACCOUNT, ID, SESSION, confirmation);
    await expect(service.confirmSend(ACCOUNT, ID, SESSION, confirmation)).resolves.toMatchObject({ id: ID });
    expect(confirmations.check).toHaveBeenCalledTimes(1);
  });

  describe('refuses before the device signs anything', () => {
    it('a confirmation that is missing: 403 TransactionConfirmationRequired', async () => {
      const { service, store } = setup();
      expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, undefined))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
      expect(store.confirmSendWith).not.toHaveBeenCalled();
    });

    it('an assertion of another passkey than the account holds: 400 TransactionConfirmationInvalid', async () => {
      const { service, store } = setup();
      const confirmation = await assertion(service, ID, 'cred-of-someone-else');
      expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, confirmation))).toEqual({
        status: 400,
        code: 'TransactionConfirmationInvalid',
      });
      expect(store.confirmSendWith).not.toHaveBeenCalled();
    });

    it('a confirmation of another session or account: 400 TransactionConfirmationInvalid', async () => {
      const { service } = setup();
      const confirmation = await assertion(service);
      expect(await code(service.confirmSend(ACCOUNT, ID, 'other-session', confirmation))).toEqual({
        status: 400,
        code: 'TransactionConfirmationInvalid',
      });
      expect(await code(service.confirmSend(OTHER_ACCOUNT, ID, SESSION, confirmation))).toEqual({
        status: 404,
        code: 'SparkRequestNotFound',
      });
    });

    it('a replayed confirmation: its challenge is used up once', async () => {
      const { service, set } = setup();
      const confirmation = await assertion(service);
      await service.confirmSend(ACCOUNT, ID, SESSION, confirmation);
      // The send is prepared anew (a renewal clears the confirmation) with the same amount and fee.
      set({ passkeyConfirmation: null });
      expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, confirmation))).toEqual({
        status: 400,
        code: 'TransactionConfirmationInvalid',
      });
    });

    it('a confirmation bound to another send: 400 TransactionConfirmationInvalid', async () => {
      const { service, set } = setup();
      // A challenge begun for another send of the account, answered and handed in for this one.
      set({ id: OTHER_ID });
      const other = await assertion(service, OTHER_ID);
      set({ id: ID });
      expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, other))).toEqual({
        status: 400,
        code: 'TransactionConfirmationInvalid',
      });
    });

    it('a confirmation after the fee changed: 400 TransactionConfirmationInvalid, and no signature', async () => {
      const { service, set, store } = setup();
      const confirmation = await assertion(service);
      // The send was prepared anew with a higher fee after the challenge was begun.
      set({ feeSat: 9 });
      expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, confirmation))).toEqual({
        status: 400,
        code: 'TransactionConfirmationInvalid',
      });
      expect(await code(service.signSend(ACCOUNT, ID, { type: 'transfer' }))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
      expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer' }, true, undefined);
    });

    it('a signature of a package whose fee changed after the confirmation: 403 TransactionConfirmationRequired', async () => {
      const { service, set } = setup();
      await service.confirmSend(ACCOUNT, ID, SESSION, await assertion(service));
      set({ feeSat: 9 });
      expect(await code(service.signSend(ACCOUNT, ID, { type: 'transfer' }))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
    });

    it('everything while the service has no confirmations: it fails closed', async () => {
      const { service } = setup(featuresWith({}), false);
      expect(await code(service.beginConfirmation(ACCOUNT, SESSION, null, ID))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
      expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, { challengeId: 'x' }))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
    });
  });

  it.each([
    ['an unknown send', { id: OTHER_ID }, 404, 'SparkRequestNotFound'],
    ['a send that is not prepared', { status: 'signed' }, 409, 'SparkRequestClosed'],
    ['a send without amount and fee', { status: 'prepared', amountSat: null, feeSat: null }, 409, 'SparkRequestClosed'],
    ['a prepared send that ran out', { expiresAt: new Date(NOW - 1) }, 410, 'SparkRequestExpired'],
  ])('refuses the begin and the confirmation of %s', async (_label, change, status, expected) => {
    const { service, set } = setup();
    set(change as Partial<SendRow>);
    expect(await code(service.beginConfirmation(ACCOUNT, SESSION, null, ID))).toEqual({ status, code: expected });
    expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, { challengeId: 'x' }))).toEqual({
      status,
      code: expected,
    });
  });

  it('refuses with 403 and marks nothing when the check answers no confirmation while the feature is on', async () => {
    // The check answers null only while its own switch is off (TransactionConfirmations.check); the switch can change
    // between the service's read and the check's. A send this service holds to a confirmation is never confirmed
    // without one.
    const { service, store, confirmations } = setup();
    const confirmation = await assertion(service);
    confirmations.check.mockResolvedValueOnce(null as never);
    expect(await code(service.confirmSend(ACCOUNT, ID, SESSION, confirmation))).toEqual({
      status: 403,
      code: 'TransactionConfirmationRequired',
    });
    expect(store.confirmSendWith).not.toHaveBeenCalled();
    expect(await code(service.signSend(ACCOUNT, ID, { signature: 'x' }))).toEqual({
      status: 403,
      code: 'TransactionConfirmationRequired',
    });
    // The real confirmation still confirms the send afterwards.
    await service.confirmSend(ACCOUNT, ID, SESSION, confirmation);
    expect(store.confirmSendWith).toHaveBeenCalledTimes(1);
  });
});

describe('SparkService confirmation while transactionPasskeyConfirmation is off', () => {
  const OFF = featuresWith({ transactionPasskeyConfirmation: false });

  it('answers a prepared send with its package as it is, ignores a confirmation and signs as before', async () => {
    const { service, store, confirmations } = setup(OFF);
    await expect(service.confirmSend(ACCOUNT, ID, SESSION, { challengeId: 'x' })).resolves.toMatchObject({ id: ID });
    expect(confirmations.check).not.toHaveBeenCalled();
    await expect(service.signSend(ACCOUNT, ID, { type: 'transfer' })).resolves.toMatchObject({ status: 'signed' });
    expect(store.signSend).toHaveBeenCalledWith(ACCOUNT, ID, { type: 'transfer' }, false, undefined);
  });

  it('refuses a send that is neither waiting for its swap nor holding a package', async () => {
    const { service, set } = setup(OFF);
    set({ package: null });
    expect(await code(service.confirmSend(ACCOUNT, ID))).toEqual({ status: 409, code: 'SparkRequestClosed' });
  });
});

describe('useTransactionConfirmation', () => {
  it('changes nothing for null and refuses a challenge that is gone', async () => {
    const runner = { query: jest.fn(async () => [{ count: 0 }]) };
    await expect(useTransactionConfirmation(runner, null)).resolves.toBeUndefined();
    expect(runner.query).not.toHaveBeenCalled();
    const confirmation = {
      challengeId: 'c',
      challenge: 'x',
      walletAccountId: ACCOUNT,
      sessionKey: SESSION,
      credentialId: 'k',
    };
    expect(await code(useTransactionConfirmation(runner, confirmation))).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
  });

  it("uses an e-mail account's confirmation through its provider only while the account has no passkey", async () => {
    const use = jest.fn(async () => undefined);
    const none = { query: jest.fn(async () => []) };
    await useTransactionConfirmation(none, { kind: 'password', walletAccountId: ACCOUNT, use });
    expect(use).toHaveBeenCalledWith(none);
    const withPasskey = { query: jest.fn(async () => [{ '?column?': 1 }]) };
    expect(
      await code(useTransactionConfirmation(withPasskey, { kind: 'password', walletAccountId: ACCOUNT, use })),
    ).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
  });
});
