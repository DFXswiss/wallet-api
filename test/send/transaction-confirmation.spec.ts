import { randomBytes, randomUUID } from 'node:crypto';
import { PasswordConfirmations, TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { walletError } from '../../src/common/wallet-error';
import { PasskeyService } from '../../src/passkey/passkey.service';
import {
  CONFIRMATION_DOMAIN,
  ConfirmationTarget,
  challengeConfirms,
  confirmationChallenge,
  confirmationDigest,
} from '../../src/passkey/transaction-confirmation';
import { SimpleWebAuthnVerifier } from '../../src/passkey/webauthn.verifier';
import { TestAuthenticator } from '../architecture/test-authenticator';
import { isolatedConfig, walletCodeAsync } from '../bitcoin-fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { ACCOUNT, CHANGE, MemorySendStore, OTHER_ACCOUNT, prepareDto, sendSetup, signedHex } from './send.fixtures';

const REGTEST = 'BitcoinRegtest';
const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3001';
const SESSION = 'a'.repeat(64);
const OTHER_SESSION = 'b'.repeat(64);

type Row = Record<string, unknown>;

/** A repository over rows in memory: `findOneBy` and `findBy` with equality on every named column. */
function memoryRepository(rows: () => Row[]) {
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value);
  return {
    findOneBy: async (where: Row) => rows().find((row) => matches(row, where)) ?? null,
    findBy: async (where: Row) => rows().filter((row) => matches(row, where)),
  };
}

/**
 * The passkey confirmation of a payment end to end below the HTTP layer: the real PasskeyService with the real WebAuthn
 * verifier and software passkeys, the real check (TransactionConfirmations), and BitcoinSendService over the memory
 * store, whose `confirmations` are the live `confirm` rows of `passkey_challenge`.
 */
async function confirmationSetup(options: { on?: boolean } = {}) {
  const verifier = new SimpleWebAuthnVerifier();
  const features = featuresWith({ transactionPasskeyConfirmation: options.on !== false });
  const credentials: Row[] = [];
  // The challenge rows other than the `confirm` ones of the memory store (a login challenge, for one test).
  const otherChallenges: Row[] = [];
  // The memory store of sendSetup below; the repositories read it only once the setup is done.
  const held = {} as { store: MemorySendStore };
  const challengeRows = (): Row[] => [
    ...otherChallenges,
    ...[...held.store.confirmations].map(([id, row]) => ({
      id,
      challenge: row.challenge,
      purpose: 'confirm',
      walletAccountId: row.walletAccountId,
      sessionKey: row.sessionKey,
      expiresAt: new Date(row.expiresAt),
      usedAt: null,
    })),
  ];
  const passkeys = new PasskeyService(
    memoryRepository(() => credentials) as never,
    memoryRepository(challengeRows) as never,
    { assertConfigured: () => ({ rpId: RP_ID, origin: ORIGIN }) } as never,
    {} as never,
    {} as never,
    verifier,
    features,
  );
  // The begin stores its challenge as the database would (one live row, account and session bound).
  jest.spyOn(passkeys as never, 'storeChallenge').mockImplementation((async (
    challenge: string,
    purpose: string,
    walletAccountId: string,
    _client: unknown,
    id: string,
    sessionKey: string,
  ) => {
    expect(purpose).toBe('confirm');
    held.store.confirmations.set(id, { challenge, walletAccountId, sessionKey, expiresAt: Date.now() + 300_000 });
    return { id, challenge };
  }) as never);
  const confirmations = new TransactionConfirmations(features, passkeys);
  const context = sendSetup({ features, confirmations });
  held.store = context.store;
  // The use of a confirmation reads the same passkeys as the check (`passkey_credential`).
  context.store.passkeyActive = (walletAccountId, credentialId) =>
    credentials.some(
      (row) => row.walletAccountId === walletAccountId && row.credentialId === credentialId && !row.revokedAt,
    );
  context.store.fund(100_000, 'a');
  context.store.synced(CHANGE);

  /** A software passkey registered for `account`, verified by the real verifier as register/finish would. */
  async function passkeyOf(account: string): Promise<TestAuthenticator> {
    const authenticator = new TestAuthenticator(RP_ID, ORIGIN);
    const challenge = randomBytes(32).toString('base64url');
    const registered = await verifier.verifyRegistration({
      response: authenticator.register(challenge) as never,
      expectedChallenge: challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
    });
    credentials.push({
      id: randomUUID(),
      walletAccountId: account,
      credentialId: registered.credentialId,
      publicKey: registered.publicKey,
      transports: '[]',
      backedUp: false,
      revokedAt: null,
    });
    return authenticator;
  }

  /** begin for the prepared payment, then the passkey's assertion of its challenge: the body field `confirmation`. */
  async function confirm(authenticator: TestAuthenticator, target: ConfirmationTarget, session = SESSION) {
    const begun = await passkeys.beginConfirmation(ACCOUNT, session, null, target);
    return { challengeId: begun.challengeId, response: authenticator.authenticate(begun.options.challenge) };
  }

  return { ...context, passkeys, confirmations, credentials, otherChallenges, passkeyOf, confirm };
}

async function preparedPayment(setup: Awaited<ReturnType<typeof confirmationSetup>>) {
  const payment = await setup.service.prepare(ACCOUNT, REGTEST, prepareDto());
  const target = await setup.service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId);
  return { payment, target, transactionHex: signedHex(payment) };
}

describe('the binding of a confirmation challenge', () => {
  const target = { blockchain: REGTEST, prepareId: randomUUID(), txid: 'c'.repeat(64) };

  it('is 32 random bytes and the SHA-256 of the domain, the blockchain, the prepareId and the txid', () => {
    const one = Buffer.from(confirmationChallenge(target));
    const two = Buffer.from(confirmationChallenge(target));
    expect(one).toHaveLength(64);
    expect(one.subarray(0, 32).equals(two.subarray(0, 32))).toBe(false);
    expect(one.subarray(32)).toEqual(confirmationDigest(target));
    expect(CONFIRMATION_DOMAIN).toBe('dfx-wallet-transaction-confirmation:v1');
    // A given random part must have exactly 32 bytes.
    const nonce = randomBytes(32);
    expect(Buffer.from(confirmationChallenge(target, nonce)).subarray(0, 32)).toEqual(nonce);
    expect(() => confirmationChallenge(target, randomBytes(31))).toThrow('A confirmation nonce has 32 bytes');
  });

  it('confirms exactly its own target', () => {
    const stored = Buffer.from(confirmationChallenge(target)).toString('base64url');
    expect(challengeConfirms(stored, target)).toBe(true);
    expect(challengeConfirms(stored, { ...target, prepareId: target.prepareId.toUpperCase() })).toBe(true);
    for (const other of [
      { ...target, prepareId: randomUUID() },
      { ...target, txid: 'd'.repeat(64) },
      { ...target, blockchain: 'Bitcoin' },
    ]) {
      expect(challengeConfirms(stored, other)).toBe(false);
    }
    // A login challenge (32 random bytes) or any other length is never a confirmation.
    expect(challengeConfirms(randomBytes(32).toString('base64url'), target)).toBe(false);
    expect(challengeConfirms(randomBytes(64).toString('base64url'), target)).toBe(false);
  });
});

describe('the passkey confirmation of a payment (feature transactionPasskeyConfirmation)', () => {
  it('queues a payment that a passkey of the account confirmed in this session, and uses the confirmation up', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    expect(target).toEqual({ blockchain: REGTEST, prepareId: payment.prepareId, txid: payment.txid });
    const confirmation = await setup.confirm(passkey, target);
    const result = await setup.service.submit(
      ACCOUNT,
      REGTEST,
      { prepareId: payment.prepareId, transactionHex, confirmation } as never,
      SESSION,
    );
    expect(result.body).toMatchObject({ txid: payment.txid, status: 'broadcast', alreadySubmitted: false });
    expect(setup.store.confirmations.size).toBe(0);
    expect(setup.store.notifications).toEqual([REGTEST]);
  });

  it('queues nothing when the passkey is revoked between the check and the queue', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const confirmation = await setup.confirm(passkey, target);
    const check = setup.confirmations.check.bind(setup.confirmations);
    // The check passes; the revocation lands right after it, before the spend lock.
    jest.spyOn(setup.confirmations, 'check').mockImplementationOnce(async (...args) => {
      const confirmed = await check(...args);
      expect(confirmed?.credentialId).toBe(setup.credentials[0].credentialId);
      setup.credentials[0].revokedAt = new Date();
      return confirmed;
    });
    expect(
      await walletCodeAsync(() =>
        setup.service.submit(
          ACCOUNT,
          REGTEST,
          { prepareId: payment.prepareId, transactionHex, confirmation } as never,
          SESSION,
        ),
      ),
    ).toEqual({ status: 400, code: 'TransactionConfirmationInvalid' });
    expect(setup.store.outbox.size).toBe(0);
    expect(setup.store.notifications).toEqual([]);
    expect(setup.store.confirmations.size).toBe(1);
  });

  it('refuses a signed submit without a confirmation with 403 and queues nothing (no signature reaches the outbox)', async () => {
    const setup = await confirmationSetup();
    const { payment, transactionHex } = await preparedPayment(setup);
    for (const confirmation of [undefined, null]) {
      expect(
        await walletCodeAsync(() =>
          setup.service.submit(
            ACCOUNT,
            REGTEST,
            { prepareId: payment.prepareId, transactionHex, confirmation } as never,
            SESSION,
          ),
        ),
      ).toEqual({ status: 403, code: 'TransactionConfirmationRequired' });
    }
    expect(setup.store.outbox.size).toBe(0);
    expect(setup.store.notifications).toEqual([]);
    expect(setup.store.prepared.get(payment.prepareId)?.submittedAt ?? null).toBeNull();
  });

  it('refuses a confirmation for another prepared payment, txid or blockchain', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    for (const other of [
      { ...target, prepareId: randomUUID() },
      { ...target, txid: 'e'.repeat(64) },
      { ...target, blockchain: 'BitcoinTestnet4' },
    ]) {
      const confirmation = await setup.confirm(passkey, other);
      expect(
        await walletCodeAsync(() =>
          setup.service.submit(
            ACCOUNT,
            REGTEST,
            { prepareId: payment.prepareId, transactionHex, confirmation } as never,
            SESSION,
          ),
        ),
      ).toEqual({ status: 400, code: 'TransactionConfirmationInvalid' });
    }
    expect(setup.store.outbox.size).toBe(0);
  });

  it('refuses a replayed confirmation: one confirmation queues one payment', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const first = await preparedPayment(setup);
    const confirmation = await setup.confirm(passkey, first.target);
    await setup.service.submit(
      ACCOUNT,
      REGTEST,
      { prepareId: first.payment.prepareId, transactionHex: first.transactionHex, confirmation } as never,
      SESSION,
    );
    // A second payment with the first one's confirmation: the challenge is gone and was bound to the first one.
    setup.store.fund(80_000, 'b');
    const second = await preparedPayment(setup);
    expect(
      await walletCodeAsync(() =>
        setup.service.submit(
          ACCOUNT,
          REGTEST,
          { prepareId: second.payment.prepareId, transactionHex: second.transactionHex, confirmation } as never,
          SESSION,
        ),
      ),
    ).toEqual({ status: 400, code: 'TransactionConfirmationInvalid' });
  });

  it('refuses an expired confirmation', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const confirmation = await setup.confirm(passkey, target);
    const row = setup.store.confirmations.get(confirmation.challengeId) as { expiresAt: number };
    row.expiresAt = Date.now() - 1;
    expect(
      await walletCodeAsync(() =>
        setup.service.submit(
          ACCOUNT,
          REGTEST,
          { prepareId: payment.prepareId, transactionHex, confirmation } as never,
          SESSION,
        ),
      ),
    ).toEqual({ status: 400, code: 'TransactionConfirmationInvalid' });
    expect(setup.store.outbox.size).toBe(0);
  });

  it('refuses a confirmation signed by a passkey of another account, or begun by another account', async () => {
    const setup = await confirmationSetup();
    await setup.passkeyOf(ACCOUNT);
    const stranger = await setup.passkeyOf(OTHER_ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const signedByStranger = await setup.confirm(stranger, target);
    const begunByStranger = await setup.passkeys.beginConfirmation(OTHER_ACCOUNT, SESSION, null, target);
    const ownPasskeyOfStranger = {
      challengeId: begunByStranger.challengeId,
      response: stranger.authenticate(begunByStranger.options.challenge),
    };
    for (const confirmation of [signedByStranger, ownPasskeyOfStranger]) {
      expect(
        await walletCodeAsync(() =>
          setup.service.submit(
            ACCOUNT,
            REGTEST,
            { prepareId: payment.prepareId, transactionHex, confirmation } as never,
            SESSION,
          ),
        ),
      ).toEqual({ status: 400, code: 'TransactionConfirmationInvalid' });
    }
    expect(setup.store.outbox.size).toBe(0);
  });

  it('refuses a confirmation of another session, and a submit without a session key', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const confirmation = await setup.confirm(passkey, target, OTHER_SESSION);
    for (const session of [SESSION, undefined]) {
      expect(
        await walletCodeAsync(() =>
          setup.service.submit(
            ACCOUNT,
            REGTEST,
            { prepareId: payment.prepareId, transactionHex, confirmation } as never,
            session,
          ),
        ),
      ).toEqual({ status: 400, code: 'TransactionConfirmationInvalid' });
    }
  });

  it('checks the session in the assertion check itself, before the queue transaction checks it again', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { target } = await preparedPayment(setup);
    const confirmation = await setup.confirm(passkey, target, OTHER_SESSION);
    expect(
      await walletCodeAsync(() => setup.passkeys.verifyConfirmation(ACCOUNT, SESSION, target, confirmation)),
    ).toEqual({ status: 400, code: 'TransactionConfirmationInvalid' });
    expect(await setup.passkeys.verifyConfirmation(ACCOUNT, OTHER_SESSION, target, confirmation)).toMatchObject({
      challengeId: confirmation.challengeId,
      walletAccountId: ACCOUNT,
      sessionKey: OTHER_SESSION,
    });
  });

  it('refuses an assertion without user verification, with PRF results, of a revoked passkey, or of a login challenge', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const submitWith = (confirmation: unknown) =>
      walletCodeAsync(() =>
        setup.service.submit(
          ACCOUNT,
          REGTEST,
          { prepareId: payment.prepareId, transactionHex, confirmation } as never,
          SESSION,
        ),
      );
    const invalid = { status: 400, code: 'TransactionConfirmationInvalid' };

    // Without user verification: the flags byte of the authenticator data says user present only.
    const noUv = await setup.confirm(passkey, target);
    const response = noUv.response as { response: { authenticatorData: string } };
    const data = Buffer.from(response.response.authenticatorData, 'base64url');
    data[32] = 0x01;
    response.response.authenticatorData = data.toString('base64url');
    expect(await submitWith(noUv)).toEqual(invalid);

    const withPrf = await setup.confirm(passkey, target);
    (withPrf.response as { clientExtensionResults: unknown }).clientExtensionResults = {
      prf: { results: { first: 'AAAA' } },
    };
    expect(await submitWith(withPrf)).toEqual(invalid);

    // A login challenge of the same session and account cannot stand in for a confirmation.
    const login = randomBytes(32).toString('base64url');
    const loginId = randomUUID();
    setup.otherChallenges.push({
      id: loginId,
      challenge: login,
      purpose: 'authenticate',
      walletAccountId: ACCOUNT,
      sessionKey: SESSION,
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });
    expect(await submitWith({ challengeId: loginId, response: passkey.authenticate(login) })).toEqual(invalid);

    for (const malformed of ['x', 1, [], {}, { challengeId: 'c' }, { response: {} }]) {
      expect(await submitWith(malformed)).toEqual(invalid);
    }

    // A verifier that answers "not verified" instead of throwing refuses the same way.
    const unverified = await setup.confirm(passkey, target);
    jest
      .spyOn(SimpleWebAuthnVerifier.prototype, 'verifyAuthentication')
      .mockResolvedValueOnce({ verified: false } as never);
    expect(await submitWith(unverified)).toEqual(invalid);

    const revoked = await setup.confirm(passkey, target);
    for (const credential of setup.credentials) {
      credential.revokedAt = new Date();
    }
    expect(await submitWith(revoked)).toEqual(invalid);
    expect(setup.store.outbox.size).toBe(0);
  });

  it('answers a retry of a queued payment and the outcome query without a second ceremony', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const confirmation = await setup.confirm(passkey, target);
    await setup.service.submit(
      ACCOUNT,
      REGTEST,
      { prepareId: payment.prepareId, transactionHex, confirmation } as never,
      SESSION,
    );
    // The client lost the answer: it sends the same signed payment again, with the used confirmation or without one.
    for (const again of [confirmation, undefined]) {
      const retry = await setup.service.submit(
        ACCOUNT,
        REGTEST,
        { prepareId: payment.prepareId, transactionHex, confirmation: again } as never,
        SESSION,
      );
      expect(retry.body).toMatchObject({ txid: payment.txid, alreadySubmitted: true });
    }
    const outcome = await setup.service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId }, SESSION);
    expect(outcome.body).toMatchObject({ txid: payment.txid, alreadySubmitted: true });
    expect(setup.store.outbox.size).toBe(1);
  });

  it('asks the cancelling replacement of a payment for its own confirmation', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const sent = await setup.confirm(passkey, target);
    await setup.service.submit(
      ACCOUNT,
      REGTEST,
      { prepareId: payment.prepareId, transactionHex, confirmation: sent } as never,
      SESSION,
    );
    const cancel = await setup.service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    const cancelTarget = await setup.service.confirmationTarget(ACCOUNT, REGTEST, cancel.prepareId);
    expect(cancelTarget).toEqual({ blockchain: REGTEST, prepareId: cancel.prepareId, txid: cancel.txid });
    const submitCancel = (confirmation: unknown) =>
      setup.service.submit(
        ACCOUNT,
        REGTEST,
        { prepareId: cancel.prepareId, transactionHex: signedHex(cancel), confirmation } as never,
        SESSION,
      );
    expect(await walletCodeAsync(() => submitCancel(undefined))).toEqual({
      status: 403,
      code: 'TransactionConfirmationRequired',
    });
    // The confirmation of the payment does not confirm its cancellation.
    expect(await walletCodeAsync(() => submitCancel(sent))).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
    const result = await submitCancel(await setup.confirm(passkey, cancelTarget));
    expect(result.body).toMatchObject({ txid: cancel.txid, alreadySubmitted: false });
  });

  it('keeps the confirmation when the payment is refused under the lock', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const confirmation = await setup.confirm(passkey, target);
    const row = setup.store.prepared.get(payment.prepareId) as { expiresAt: Date };
    row.expiresAt = new Date(Date.now() - 1);
    expect(
      await walletCodeAsync(() =>
        setup.service.submit(
          ACCOUNT,
          REGTEST,
          { prepareId: payment.prepareId, transactionHex, confirmation } as never,
          SESSION,
        ),
      ),
    ).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(setup.store.confirmations.has(confirmation.challengeId)).toBe(true);
  });

  it('begins only for a live, unsubmitted prepared payment of the account', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    expect(
      await walletCodeAsync(() => setup.service.confirmationTarget(OTHER_ACCOUNT, REGTEST, payment.prepareId)),
    ).toEqual({ status: 404, code: 'PrepareNotFound' });
    expect(await walletCodeAsync(() => setup.service.confirmationTarget(ACCOUNT, REGTEST, 'x'))).toEqual({
      status: 404,
      code: 'PrepareNotFound',
    });
    const confirmation = await setup.confirm(passkey, target);
    await setup.service.submit(
      ACCOUNT,
      REGTEST,
      { prepareId: payment.prepareId, transactionHex, confirmation } as never,
      SESSION,
    );
    expect(await walletCodeAsync(() => setup.service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId))).toEqual({
      status: 409,
      code: 'PrepareAlreadySubmitted',
    });
    setup.store.fund(80_000, 'b');
    const released = await preparedPayment(setup);
    await setup.service.cancel(ACCOUNT, REGTEST, released.payment.prepareId);
    expect(
      await walletCodeAsync(() => setup.service.confirmationTarget(ACCOUNT, REGTEST, released.payment.prepareId)),
    ).toEqual({ status: 410, code: 'PrepareExpired' });
  });
});

describe('the passkey confirmation while transactionPasskeyConfirmation is off', () => {
  it('queues a signed payment without a confirmation and ignores any value of the field', async () => {
    for (const confirmation of [undefined, null, 'x', { challengeId: 'c', response: {} }]) {
      const setup = await confirmationSetup({ on: false });
      const { payment, transactionHex } = await preparedPayment(setup);
      const result = await setup.service.submit(
        ACCOUNT,
        REGTEST,
        { prepareId: payment.prepareId, transactionHex, confirmation } as never,
        SESSION,
      );
      expect(result.body).toMatchObject({ txid: payment.txid, alreadySubmitted: false });
    }
  });

  it('answers null from the check without reading anything', async () => {
    const passkeys = { verifyConfirmation: jest.fn() };
    const check = new TransactionConfirmations(
      featuresWith({ transactionPasskeyConfirmation: false }),
      passkeys as never,
    );
    expect(await check.check(ACCOUNT, SESSION, { blockchain: REGTEST, prepareId: 'p', txid: 't' }, 'x')).toBeNull();
    expect(passkeys.verifyConfirmation).not.toHaveBeenCalled();
  });
});

describe('a send service without the check', () => {
  it('refuses every signed submit while the feature is on, so the check cannot be left out', async () => {
    const store = new MemorySendStore();
    const service = new BitcoinSendService(
      isolatedConfig({ ENVIRONMENT: 'stg' }),
      store as unknown as BitcoinSendStore,
      { waitMs: 50, pollMs: 5 },
      featuresWith({ transactionPasskeyConfirmation: true }),
    );
    store.fund(100_000, 'a');
    store.synced(CHANGE);
    const payment = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    const submit = (confirmation: unknown) =>
      walletCodeAsync(() =>
        service.submit(
          ACCOUNT,
          REGTEST,
          { prepareId: payment.prepareId, transactionHex: signedHex(payment), confirmation } as never,
          SESSION,
        ),
      );
    expect(await submit(undefined)).toEqual({ status: 403, code: 'TransactionConfirmationRequired' });
    expect(await submit({ challengeId: randomUUID(), response: {} })).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
    expect(store.outbox.size).toBe(0);
  });
});

// An e-mail account (wallet-api#183) has no passkey: it confirms with its login proof, checked against its verifier by
// the provider #183 registers. The kind of the account comes from the database (the provider and the passkey table),
// never from the request; a passkey account is checked with its bound assertion whatever the provider says.
describe('the confirmation of an e-mail account (PasswordConfirmations)', () => {
  const TARGET = { blockchain: REGTEST, prepareId: randomUUID(), txid: 'c'.repeat(64) };
  const PROOF = 'A'.repeat(43);
  const PASSKEY_CONFIRMATION = { challengeId: 'c', response: { id: 'x' } };
  const VERIFIED = { challengeId: 'c', challenge: 'x', walletAccountId: ACCOUNT, sessionKey: SESSION, credentialId: 'k' };

  function checkWith(options: { emailAccount: boolean; hasPasskey: boolean; proofValid?: boolean; provider?: boolean }) {
    const passkeys = {
      verifyConfirmation: jest.fn(async () => VERIFIED),
      hasAnyCredential: jest.fn(async () => options.hasPasskey),
    };
    const passwords = {
      isPasswordAccount: jest.fn(async () => options.emailAccount),
      verifyLoginProof: jest.fn(async () => options.proofValid !== false),
    };
    const check = new TransactionConfirmations(
      featuresWith({ transactionPasskeyConfirmation: true }),
      passkeys as never,
      options.provider === false ? undefined : (passwords as PasswordConfirmations),
    );
    return { check, passkeys, passwords };
  }

  const code = (run: () => Promise<unknown>) => walletCodeAsync(run);

  it('counts an account as a passkey account once it has had any passkey, also a revoked one', async () => {
    const setup = await confirmationSetup();
    await expect(setup.passkeys.hasAnyCredential(ACCOUNT)).resolves.toBe(false);
    await setup.passkeyOf(ACCOUNT);
    await expect(setup.passkeys.hasAnyCredential(ACCOUNT)).resolves.toBe(true);
    setup.credentials[0].revokedAt = new Date();
    await expect(setup.passkeys.hasAnyCredential(ACCOUNT)).resolves.toBe(true);
    await expect(setup.passkeys.hasAnyCredential(OTHER_ACCOUNT)).resolves.toBe(false);
  });

  it('accepts the login proof of an e-mail account and uses nothing up', async () => {
    const { check, passkeys, passwords } = checkWith({ emailAccount: true, hasPasskey: false });
    await expect(check.check(ACCOUNT, SESSION, TARGET, { loginProof: PROOF })).resolves.toBeNull();
    expect(passwords.verifyLoginProof).toHaveBeenCalledWith(ACCOUNT, PROOF);
    expect(passkeys.verifyConfirmation).not.toHaveBeenCalled();
  });

  it('refuses an e-mail account without a valid login proof', async () => {
    const wrong = checkWith({ emailAccount: true, hasPasskey: false, proofValid: false });
    expect(await code(() => wrong.check.check(ACCOUNT, SESSION, TARGET, { loginProof: PROOF }))).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
    const { check, passwords } = checkWith({ emailAccount: true, hasPasskey: false });
    for (const confirmation of [PASSKEY_CONFIRMATION, { loginProof: '' }, { loginProof: 'x'.repeat(257) }, { loginProof: 42 }, 'x']) {
      expect(await code(() => check.check(ACCOUNT, SESSION, TARGET, confirmation))).toEqual({
        status: 400,
        code: 'TransactionConfirmationInvalid',
      });
    }
    expect(passwords.verifyLoginProof).not.toHaveBeenCalled();
    for (const missing of [undefined, null]) {
      expect(await code(() => check.check(ACCOUNT, SESSION, TARGET, missing))).toEqual({
        status: 403,
        code: 'TransactionConfirmationRequired',
      });
    }
    expect(await code(() => check.check(ACCOUNT, undefined, TARGET, { loginProof: PROOF }))).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
  });

  it('checks a passkey account with its bound assertion, also when the provider calls it an e-mail account', async () => {
    for (const options of [
      { emailAccount: false, hasPasskey: true },
      { emailAccount: true, hasPasskey: true },
      { emailAccount: false, hasPasskey: false },
      { emailAccount: true, hasPasskey: false, provider: false },
    ]) {
      const { check, passkeys, passwords } = checkWith(options);
      await expect(check.check(ACCOUNT, SESSION, TARGET, PASSKEY_CONFIRMATION)).resolves.toBe(VERIFIED);
      expect(passkeys.verifyConfirmation).toHaveBeenCalledWith(ACCOUNT, SESSION, TARGET, PASSKEY_CONFIRMATION);
      // A login proof never replaces the assertion of a passkey account.
      passkeys.verifyConfirmation.mockRejectedValueOnce(walletError(400, 'TransactionConfirmationInvalid'));
      expect(await code(() => check.check(ACCOUNT, SESSION, TARGET, { loginProof: PROOF }))).toEqual({
        status: 400,
        code: 'TransactionConfirmationInvalid',
      });
      expect(passwords.verifyLoginProof).not.toHaveBeenCalled();
    }
  });

  it('reads nothing while the feature is off', async () => {
    const passwords = { isPasswordAccount: jest.fn(), verifyLoginProof: jest.fn() };
    const check = new TransactionConfirmations(
      featuresWith({ transactionPasskeyConfirmation: false }),
      { verifyConfirmation: jest.fn(), hasAnyCredential: jest.fn() } as never,
      passwords as PasswordConfirmations,
    );
    await expect(check.check(ACCOUNT, SESSION, TARGET, { loginProof: PROOF })).resolves.toBeNull();
    expect(passwords.isPasswordAccount).not.toHaveBeenCalled();
  });
});

// A retry whose earlier attempt queued the payment between its read of the outgoing row and its check is answered
// like a repeat (the interleaving on Postgres: confirmation-retry.http.db-spec.ts and ultra.db-spec.ts). Any other
// failure of the check is passed on without a second read.
describe('the check of a confirmation after a refusal', () => {
  const TARGET = { blockchain: REGTEST, prepareId: randomUUID(), txid: 'c'.repeat(64) };

  function serviceWith(failure: unknown, queued = true) {
    const store = { outgoingOfPrepare: jest.fn(async () => (queued ? { status: 'queued' } : undefined)) };
    const check = { check: jest.fn(async () => Promise.reject(failure)) };
    const service = new BitcoinSendService(
      isolatedConfig({ ENVIRONMENT: 'stg' }),
      store as unknown as BitcoinSendStore,
      { waitMs: 50, pollMs: 5 },
      featuresWith({ transactionPasskeyConfirmation: true }),
      undefined,
      check as unknown as TransactionConfirmations,
    );
    return { service, store };
  }

  it('answers queued when the payment has a row after a refused confirmation, and refuses without one', async () => {
    for (const [status, code] of [
      [400, 'TransactionConfirmationInvalid'],
      [403, 'TransactionConfirmationRequired'],
    ] as const) {
      const { service, store } = serviceWith(walletError(status, code));
      await expect(service.confirmationOrQueued(ACCOUNT, SESSION, TARGET, {})).resolves.toEqual({ queued: true });
      expect(store.outgoingOfPrepare).toHaveBeenCalledWith(REGTEST, TARGET.prepareId, ACCOUNT);
      const none = serviceWith(walletError(status, code), false);
      expect(await walletCodeAsync(() => none.service.confirmationOrQueued(ACCOUNT, SESSION, TARGET, {}))).toEqual({
        status,
        code,
      });
    }
  });

  it('passes every other failure on without reading the row', async () => {
    for (const failure of [walletError(503, 'ChallengeLockBusy'), new Error('database gone')]) {
      const { service, store } = serviceWith(failure);
      await expect(service.confirmationOrQueued(ACCOUNT, SESSION, TARGET, {})).rejects.toBe(failure);
      expect(store.outgoingOfPrepare).not.toHaveBeenCalled();
    }
  });
});
