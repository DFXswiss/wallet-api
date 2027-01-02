import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PasswordConfirmations, TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, OutState } from '../../src/bitcoin/bitcoin-send.store';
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
import {
  ACCOUNT,
  CHANGE,
  MemorySendStore,
  OTHER_ACCOUNT,
  RECEIVE,
  prepareDto,
  sendSetup,
  signedHex,
} from './send.fixtures';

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
async function confirmationSetup(options: { on?: boolean; passwords?: PasswordConfirmations } = {}) {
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
    return { id, challenge, expiresAt: new Date(Date.now() + 300_000) };
  }) as never);
  const confirmations = new TransactionConfirmations(features, passkeys, options.passwords);
  const context = sendSetup({ features, confirmations });
  held.store = context.store;
  // The use of a confirmation reads the same passkeys as the check (`passkey_credential`).
  // A signature of an e-mail account (null) needs the account still without any passkey, as the SQL.
  context.store.passkeyActive = (walletAccountId, credentialId) =>
    credentialId === null
      ? !credentials.some((row) => row.walletAccountId === walletAccountId)
      : credentials.some(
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

  it('is the SHA-256 of the literal domain, blockchain, lower-case prepareId and lower-case txid, one per line', () => {
    const prepareId = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D';
    const txid = '0123456789ABCDEF'.repeat(4);
    const upper = { blockchain: REGTEST, prepareId, txid };
    const expected = createHash('sha256')
      .update(
        `dfx-wallet-transaction-confirmation:v1\nBitcoinRegtest\n${prepareId.toLowerCase()}\n${txid.toLowerCase()}`,
        'utf8',
      )
      .digest();
    expect(confirmationDigest(upper)).toEqual(expected);
    // The fixed vector the device side shares (README.md "Transaction confirmation"; the body of wallet-api #176).
    expect(confirmationDigest(upper).toString('hex')).toBe(
      '9f2307f743bd5cbae0912a283645efd3aba77c6cb1a564d0b81e6033b743689d',
    );
    expect(Buffer.from(confirmationChallenge(upper)).subarray(32)).toEqual(expected);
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

  // The speed-up of #172 (feature bitcoinSpeedUp): its prepared replacement is a row of bitcoin_prepared_payment and is
  // queued by POST submit, so it needs a confirmation of its own, begun for its prepareId and txid. A child that pays
  // for an incoming transaction is queued by the same submit.
  it('needs a confirmation of its own for a speed-up, bound to the replacement', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    await setup.service.submit(
      ACCOUNT,
      REGTEST,
      { prepareId: payment.prepareId, transactionHex, confirmation: await setup.confirm(passkey, target) } as never,
      SESSION,
    );
    const speedUp = await setup.service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    const submitSpeedUp = (confirmation: unknown) =>
      setup.service.submit(
        ACCOUNT,
        REGTEST,
        { prepareId: speedUp.prepareId, transactionHex: signedHex(speedUp), confirmation } as never,
        SESSION,
      );
    expect(await walletCodeAsync(() => submitSpeedUp(undefined))).toEqual({
      status: 403,
      code: 'TransactionConfirmationRequired',
    });
    // A confirmation bound to the payment does not confirm its replacement.
    const forPayment = await setup.confirm(passkey, target);
    expect(await walletCodeAsync(() => submitSpeedUp(forPayment))).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
    expect(setup.store.rowOf(speedUp.prepareId)).toBeUndefined();
    const speedUpTarget = await setup.service.confirmationTarget(ACCOUNT, REGTEST, speedUp.prepareId);
    expect(speedUpTarget).toEqual({ blockchain: REGTEST, prepareId: speedUp.prepareId, txid: speedUp.txid });
    await expect(submitSpeedUp(await setup.confirm(passkey, speedUpTarget))).resolves.toMatchObject({
      body: { txid: speedUp.txid, alreadySubmitted: false },
    });
  });

  it('needs a confirmation of its own for a child that pays for an incoming transaction', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    // A confirmation of another prepared payment, begun first (a later prepare would release the child).
    const { target } = await preparedPayment(setup);
    const forPayment = await setup.confirm(passkey, target);
    // An unconfirmed incoming transaction of 30,000 sat to RECEIVE that paid 100 sat for 200 vB.
    const output = setup.store.fund(30_000, '7', RECEIVE, false);
    const rawHex = setup.store.transactions.get(output.txid) as string;
    setup.store.parents.set(output.txid, { status: 'mempool', blockHeight: null, rawHex });
    setup.store.mempool.set(output.txid, { txid: output.txid, fee: 100, vsize: 200, parents: [] });
    const child = await setup.service.prepareChildPaysForParent(ACCOUNT, REGTEST, output.txid, {
      addresses: [RECEIVE],
      feeRateSatPerVb: 10,
    });
    const submitChild = (confirmation: unknown) =>
      setup.service.submit(
        ACCOUNT,
        REGTEST,
        { prepareId: child.prepareId, transactionHex: signedHex(child), confirmation } as never,
        SESSION,
      );
    expect(await walletCodeAsync(() => submitChild(undefined))).toEqual({
      status: 403,
      code: 'TransactionConfirmationRequired',
    });
    // A confirmation bound to another prepared payment does not confirm the child.
    expect(await walletCodeAsync(() => submitChild(forPayment))).toEqual({
      status: 400,
      code: 'TransactionConfirmationInvalid',
    });
    expect(setup.store.rowOf(child.prepareId)).toBeUndefined();
    const childTarget = await setup.service.confirmationTarget(ACCOUNT, REGTEST, child.prepareId);
    expect(childTarget).toEqual({ blockchain: REGTEST, prepareId: child.prepareId, txid: child.txid });
    await expect(submitChild(await setup.confirm(passkey, childTarget))).resolves.toMatchObject({
      body: { txid: child.txid, alreadySubmitted: false },
    });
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

  it('checks purpose, account and revocation in the assertion check itself, before the queue transaction', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    await setup.passkeyOf(OTHER_ACCOUNT);
    const { target } = await preparedPayment(setup);
    const invalid = { status: 400, code: 'TransactionConfirmationInvalid' };
    const verify = (confirmation: unknown) =>
      walletCodeAsync(() => setup.passkeys.verifyConfirmation(ACCOUNT, SESSION, target, confirmation));

    // Purpose: a step-up challenge of this account and session that carries the digest of exactly this payment.
    const stepUp = Buffer.from(confirmationChallenge(target)).toString('base64url');
    const stepUpId = randomUUID();
    setup.otherChallenges.push({
      id: stepUpId,
      challenge: stepUp,
      purpose: 'step-up',
      walletAccountId: ACCOUNT,
      sessionKey: SESSION,
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });
    expect(await verify({ challengeId: stepUpId, response: passkey.authenticate(stepUp) })).toEqual(invalid);

    // Account: a confirm challenge of this session and payment begun by another account, signed by this account's
    // passkey.
    const begunByOther = await setup.passkeys.beginConfirmation(OTHER_ACCOUNT, SESSION, null, target);
    expect(
      await verify({
        challengeId: begunByOther.challengeId,
        response: passkey.authenticate(begunByOther.options.challenge),
      }),
    ).toEqual(invalid);

    // Revocation: a valid confirmation whose passkey is revoked before the check.
    const confirmation = await setup.confirm(passkey, target);
    expect(await setup.passkeys.verifyConfirmation(ACCOUNT, SESSION, target, confirmation)).toMatchObject({
      challengeId: confirmation.challengeId,
    });
    for (const credential of setup.credentials.filter((row) => row.walletAccountId === ACCOUNT)) {
      credential.revokedAt = new Date();
    }
    expect(await verify(confirmation)).toEqual(invalid);
  });

  it('refuses an assertion of the account passkey made for another origin or another relying party', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const invalid = { status: 400, code: 'TransactionConfirmationInvalid' };
    for (const options of [{ origin: 'https://wallet.example' }, { rpId: 'other.localhost' }]) {
      const begun = await setup.passkeys.beginConfirmation(ACCOUNT, SESSION, null, target);
      const confirmation = {
        challengeId: begun.challengeId,
        response: passkey.authenticate(begun.options.challenge, options),
      };
      expect(
        await walletCodeAsync(() => setup.passkeys.verifyConfirmation(ACCOUNT, SESSION, target, confirmation)),
      ).toEqual(invalid);
      expect(
        await walletCodeAsync(() =>
          setup.service.submit(
            ACCOUNT,
            REGTEST,
            { prepareId: payment.prepareId, transactionHex, confirmation } as never,
            SESSION,
          ),
        ),
      ).toEqual(invalid);
    }
    expect(setup.store.outbox.size).toBe(0);
    // The same passkey for the configured origin and relying party is accepted.
    const begun = await setup.passkeys.beginConfirmation(ACCOUNT, SESSION, null, target);
    const own = { challengeId: begun.challengeId, response: passkey.authenticate(begun.options.challenge) };
    await expect(setup.passkeys.verifyConfirmation(ACCOUNT, SESSION, target, own)).resolves.toMatchObject({
      challengeId: begun.challengeId,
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

    // Without user verification: the passkey signs authenticator data whose flags say user present only (0x01), so the
    // signature is valid and only the verifier's user-verification check refuses it.
    const begunNoUv = await setup.passkeys.beginConfirmation(ACCOUNT, SESSION, null, target);
    const noUv = {
      challengeId: begunNoUv.challengeId,
      response: passkey.authenticate(begunNoUv.options.challenge, { userVerified: false }),
    };
    expect(await walletCodeAsync(() => setup.passkeys.verifyConfirmation(ACCOUNT, SESSION, target, noUv))).toEqual(
      invalid,
    );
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
    // Another device releases the payment after it was confirmed.
    await setup.service.cancel(ACCOUNT, REGTEST, payment.prepareId);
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

  it('begins and queues after any wait, and begins nothing once a coin of the payment is spent', async () => {
    const setup = await confirmationSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    // Prepared three days ago.
    setup.store.now = () => Date.now() - 3 * 24 * 60 * 60 * 1000;
    const { payment, transactionHex } = await preparedPayment(setup);
    setup.store.now = () => Date.now();
    const target = await setup.service.confirmationTarget(ACCOUNT, REGTEST, payment.prepareId);
    const confirmation = await setup.confirm(passkey, target);
    const result = await setup.service.submit(
      ACCOUNT,
      REGTEST,
      { prepareId: payment.prepareId, transactionHex, confirmation } as never,
      SESSION,
    );
    expect(result.body).toMatchObject({ txid: payment.txid, alreadySubmitted: false });

    // The same seed in another wallet spends the coin before the payment is confirmed.
    const other = await confirmationSetup();
    const next = await preparedPayment(other);
    other.store.outputs[0].spentBy = 'e'.repeat(64);
    const refusal = await other.service
      .confirmationTarget(ACCOUNT, REGTEST, next.payment.prepareId)
      .catch((error: { getResponse(): unknown }) => error.getResponse());
    expect(refusal).toMatchObject({ statusCode: 410, code: 'PrepareExpired', reason: 'inputsSpent' });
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
      isolatedConfig({ ENVIRONMENT: 'loc' }),
      store as unknown as BitcoinSendStore,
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

// An e-mail account (wallet-api#183) has no passkey: the provider #183 registers under PASSWORD_CONFIRMATIONS issues
// the challenge for the digest of the payment, verifies the device's signature with the account's stored public key
// and its throttle, and uses the confirmation up in the queue transaction. The fake below implements exactly that
// interface; its "signature" is a stand-in the fake checks against the challenge (the algorithm is the provider's). The
// kind of the account comes from the database (the provider and the passkey table), never from the request; a passkey
// account is checked with its bound assertion whatever the provider says.
describe('the confirmation of an e-mail account (PasswordConfirmations)', () => {
  type EmailBegin = { challenge: string; challengeId: string };
  const invalid = { status: 400, code: 'TransactionConfirmationInvalid' };

  /** A provider with exactly the interface of #176, over challenges in memory, with a throttle that only counts. */
  function emailProvider(accounts: string[], keyParameters?: Record<string, unknown>) {
    const challenges = new Map<
      string,
      { challenge: string; accountId: string; sessionKey: string; expiresAt: number; used: boolean }
    >();
    const failures: string[] = [];
    const runners: unknown[] = [];
    type BeginInput = Parameters<PasswordConfirmations['beginConfirmation']>[0];
    type VerifyInput = Parameters<PasswordConfirmations['verifyConfirmation']>[0];
    const provider: { [K in keyof PasswordConfirmations]: jest.Mock } = {
      isPasswordAccount: jest.fn(async (account: string) => accounts.includes(account)),
      beginConfirmation: jest.fn(async (input: BeginInput) => {
        const challengeId = randomUUID();
        const challenge = Buffer.concat([randomBytes(32), Buffer.from(input.digest)]).toString('base64url');
        challenges.set(challengeId, { challenge, ...input, expiresAt: Date.now() + 300_000, used: false });
        return { challengeId, challenge, ...(keyParameters ? { keyParameters } : {}) };
      }),
      verifyConfirmation: jest.fn(async (input: VerifyInput) => {
        const row = challenges.get(input.challengeId as string);
        if (
          !row ||
          row.used ||
          row.expiresAt <= Date.now() ||
          row.accountId !== input.accountId ||
          row.sessionKey !== input.sessionKey ||
          !Buffer.from(row.challenge, 'base64url').subarray(32).equals(Buffer.from(input.digest))
        ) {
          throw walletError(400, 'TransactionConfirmationInvalid');
        }
        if (input.signature !== sign(input.accountId, row.challenge)) {
          failures.push(input.accountId);
          throw walletError(400, 'TransactionConfirmationInvalid');
        }
        return {
          kind: 'password',
          challengeId: input.challengeId as string,
          walletAccountId: input.accountId,
          sessionKey: input.sessionKey,
        };
      }),
      useConfirmation: jest.fn(async (runner: unknown, confirmed: { challengeId: string }) => {
        const row = challenges.get(confirmed.challengeId);
        if (!row || row.used) {
          throw walletError(400, 'TransactionConfirmationInvalid');
        }
        runners.push(runner);
        row.used = true;
      }),
    };
    /** The device's answer: here a stand-in bound to the account and the challenge. */
    const sign = (account: string, challenge: string) => `signed:${account}:${challenge}`;
    return { provider, failures, runners, challenges, sign };
  }

  async function emailSetup(accounts = [ACCOUNT], keyParameters?: Record<string, unknown>) {
    const email = emailProvider(accounts, keyParameters);
    const setup = await confirmationSetup({ passwords: email.provider as unknown as PasswordConfirmations });
    const { payment, target, transactionHex } = await preparedPayment(setup);
    const submit = (confirmation: unknown, session = SESSION) =>
      setup.service.submit(
        ACCOUNT,
        REGTEST,
        { prepareId: payment.prepareId, transactionHex, confirmation } as never,
        session,
      );
    return { ...setup, ...email, payment, target, submit };
  }

  const code = (run: () => Promise<unknown>) => walletCodeAsync(run);

  it('confirms an e-mail payment with a signature over the challenge of its digest, used in the queue transaction', async () => {
    const setup = await emailSetup();
    const begun = await setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target);
    expect(begun).toEqual({ kind: 'password', challenge: expect.any(String), challengeId: expect.any(String) });
    // The provider got the digest of exactly this payment, the account and the session.
    expect(setup.provider.beginConfirmation).toHaveBeenCalledWith({
      accountId: ACCOUNT,
      sessionKey: SESSION,
      client: null,
      digest: confirmationDigest(setup.target),
    });
    const signature = setup.sign(ACCOUNT, (begun as EmailBegin).challenge);
    const confirmation = { challengeId: begun.challengeId, signature };
    const result = await setup.submit(confirmation);
    expect(result.body).toMatchObject({ txid: setup.payment.txid, alreadySubmitted: false });
    // Checked with the same digest, then used up by the provider with the runner of the transaction that queued it.
    expect(setup.provider.verifyConfirmation).toHaveBeenCalledWith({
      accountId: ACCOUNT,
      sessionKey: SESSION,
      challengeId: begun.challengeId,
      digest: confirmationDigest(setup.target),
      signature,
    });
    expect(setup.runners).toEqual([setup.store.spendRunner]);
    expect(setup.failures).toEqual([]);

    // Replayed for another payment: the challenge is used and bound to the first one.
    setup.store.fund(80_000, 'b');
    const second = await preparedPayment(setup);
    expect(
      await code(() =>
        setup.service.submit(
          ACCOUNT,
          REGTEST,
          { prepareId: second.payment.prepareId, transactionHex: second.transactionHex, confirmation } as never,
          SESSION,
        ),
      ),
    ).toEqual(invalid);
  });

  it('refuses a wrong signature and counts it in the throttle; the throttle refusal passes on', async () => {
    const setup = await emailSetup();
    const begun = (await setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target)) as EmailBegin;
    for (const signature of [setup.sign(OTHER_ACCOUNT, begun.challenge), 'AAAA', 7]) {
      expect(await code(() => setup.submit({ challengeId: begun.challengeId, signature }))).toEqual(invalid);
    }
    expect(setup.failures).toEqual([ACCOUNT, ACCOUNT, ACCOUNT]);
    expect(setup.store.outbox.size).toBe(0);
    expect(setup.provider.useConfirmation).not.toHaveBeenCalled();
    // The challenge stays usable until it expires: the right signature still confirms.
    setup.provider.verifyConfirmation.mockRejectedValueOnce(walletError(429, 'EmailLoginRateLimited'));
    const right = { challengeId: begun.challengeId, signature: setup.sign(ACCOUNT, begun.challenge) };
    expect(await code(() => setup.submit(right))).toEqual({ status: 429, code: 'EmailLoginRateLimited' });
    await expect(setup.submit(right)).resolves.toMatchObject({ body: { alreadySubmitted: false } });
  });

  it('refuses a signature of a challenge of another payment, session or account, or one that expired', async () => {
    const setup = await emailSetup([ACCOUNT, OTHER_ACCOUNT]);
    const signed = async (account: string, target: typeof setup.target, session = SESSION) => {
      const begun = (await setup.confirmations.begin(account, session, null, target)) as EmailBegin;
      return { challengeId: begun.challengeId, signature: setup.sign(account, begun.challenge) };
    };
    for (const other of [
      { ...setup.target, prepareId: randomUUID() },
      { ...setup.target, txid: 'e'.repeat(64) },
      { ...setup.target, blockchain: 'BitcoinTestnet4' },
    ]) {
      expect(await code(async () => setup.submit(await signed(ACCOUNT, other)))).toEqual(invalid);
    }
    expect(await code(async () => setup.submit(await signed(ACCOUNT, setup.target, OTHER_SESSION)))).toEqual(invalid);
    expect(await code(async () => setup.submit(await signed(OTHER_ACCOUNT, setup.target)))).toEqual(invalid);
    const expired = await signed(ACCOUNT, setup.target);
    (setup.challenges.get(expired.challengeId) as { expiresAt: number }).expiresAt = Date.now() - 1;
    expect(await code(() => setup.submit(expired))).toEqual(invalid);
    // None of these was a wrong signature: the throttle counted nothing, and nothing was used or queued.
    expect(setup.failures).toEqual([]);
    expect(setup.provider.useConfirmation).not.toHaveBeenCalled();
    expect(setup.store.outbox.size).toBe(0);
  });

  it('refuses a passkey-shaped answer of an e-mail account and a missing one', async () => {
    const setup = await emailSetup();
    const begun = (await setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target)) as EmailBegin;
    const signature = setup.sign(ACCOUNT, begun.challenge);
    for (const confirmation of [
      { challengeId: begun.challengeId, response: { id: 'x', response: {} } },
      { challengeId: begun.challengeId, signature, response: { id: 'x' } },
      [signature],
      'x',
    ]) {
      expect(await code(() => setup.submit(confirmation))).toEqual(invalid);
    }
    expect(await code(() => setup.submit(undefined))).toEqual({ status: 403, code: 'TransactionConfirmationRequired' });
    expect(setup.store.outbox.size).toBe(0);
    // Refused by their shape: none reached the provider's check or its throttle.
    expect(setup.provider.verifyConfirmation).not.toHaveBeenCalled();
  });

  it('checks a passkey account with its assertion whatever the provider says, and refuses a signature from it', async () => {
    // The provider calls ACCOUNT an e-mail account, but it has (had) a passkey: it is a passkey account.
    const setup = await emailSetup();
    const passkey = await setup.passkeyOf(ACCOUNT);
    const begun = await setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target);
    expect(begun.kind).toBe('passkey');
    expect(setup.provider.beginConfirmation).not.toHaveBeenCalled();
    const raw = Buffer.from(confirmationChallenge(setup.target)).toString('base64url');
    // A signature-shaped answer from a passkey account: refused, the provider is never asked.
    expect(
      await code(() => setup.submit({ challengeId: begun.challengeId, signature: setup.sign(ACCOUNT, raw) })),
    ).toEqual(invalid);
    expect(setup.provider.verifyConfirmation).not.toHaveBeenCalled();
    // Revoked, it stays a passkey account.
    setup.credentials[0].revokedAt = new Date();
    expect(await code(() => setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target))).toEqual({
      status: 404,
      code: 'PasskeyCredentialNotFound',
    });
    setup.credentials[0].revokedAt = null;
    await expect(setup.submit(await setup.confirm(passkey, setup.target))).resolves.toMatchObject({
      body: { alreadySubmitted: false },
    });
  });

  it('uses no signature of an account that got a passkey after the check', async () => {
    const setup = await emailSetup();
    const begun = (await setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target)) as EmailBegin;
    const confirmation = { challengeId: begun.challengeId, signature: setup.sign(ACCOUNT, begun.challenge) };
    const check = setup.confirmations.check.bind(setup.confirmations);
    jest.spyOn(setup.confirmations, 'check').mockImplementationOnce(async (...args) => {
      const confirmed = await check(...args);
      expect(confirmed).toMatchObject({ kind: 'password', walletAccountId: ACCOUNT });
      await setup.passkeyOf(ACCOUNT);
      return confirmed;
    });
    expect(await code(() => setup.submit(confirmation))).toEqual(invalid);
    expect(setup.provider.useConfirmation).not.toHaveBeenCalled();
    expect(setup.store.outbox.size).toBe(0);
  });

  it('hands the device what the provider answers with the challenge, if anything', async () => {
    const setup = await emailSetup([ACCOUNT], { kdf: { salt: 'c2FsdA' } });
    await expect(setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target)).resolves.toEqual({
      kind: 'password',
      challenge: expect.any(String),
      challengeId: expect.any(String),
      keyParameters: { kdf: { salt: 'c2FsdA' } },
    });
  });

  it('refuses a confirmation the provider answers for another account or session', async () => {
    const setup = await emailSetup();
    const begun = (await setup.confirmations.begin(ACCOUNT, SESSION, null, setup.target)) as EmailBegin;
    for (const other of [{ walletAccountId: OTHER_ACCOUNT }, { sessionKey: OTHER_SESSION }]) {
      setup.provider.verifyConfirmation.mockResolvedValueOnce({
        kind: 'password',
        challengeId: begun.challengeId,
        walletAccountId: ACCOUNT,
        sessionKey: SESSION,
        ...other,
      });
      const signature = setup.sign(ACCOUNT, begun.challenge);
      expect(await code(() => setup.submit({ challengeId: begun.challengeId, signature }))).toEqual(invalid);
    }
    expect(setup.provider.useConfirmation).not.toHaveBeenCalled();
  });

  it('checks every account as a passkey account without a provider', async () => {
    const setup = await confirmationSetup();
    const { target } = await preparedPayment(setup);
    // An account without a passkey cannot begin, and no signature confirms it.
    expect(await code(() => setup.confirmations.begin(ACCOUNT, SESSION, null, target))).toEqual({
      status: 404,
      code: 'PasskeyCredentialNotFound',
    });
    const signatureShaped = { challengeId: randomUUID(), signature: 'AAAA' };
    expect(await code(() => setup.confirmations.check(ACCOUNT, SESSION, target, signatureShaped))).toEqual(invalid);
  });

  it('reads nothing of the provider while the feature is off', async () => {
    const email = emailProvider([ACCOUNT]);
    const check = new TransactionConfirmations(
      featuresWith({ transactionPasskeyConfirmation: false }),
      { verifyConfirmation: jest.fn(), hasAnyCredential: jest.fn() } as never,
      email.provider as unknown as PasswordConfirmations,
    );
    const target = { blockchain: REGTEST, prepareId: randomUUID(), txid: 'c'.repeat(64) };
    await expect(check.check(ACCOUNT, SESSION, target, { challengeId: 'c', signature: 's' })).resolves.toBeNull();
    expect(email.provider.isPasswordAccount).not.toHaveBeenCalled();
  });

  it('counts an account as a passkey account once it has had any passkey, also a revoked one', async () => {
    const setup = await confirmationSetup();
    await expect(setup.passkeys.hasAnyCredential(ACCOUNT)).resolves.toBe(false);
    await setup.passkeyOf(ACCOUNT);
    await expect(setup.passkeys.hasAnyCredential(ACCOUNT)).resolves.toBe(true);
    setup.credentials[0].revokedAt = new Date();
    await expect(setup.passkeys.hasAnyCredential(ACCOUNT)).resolves.toBe(true);
    await expect(setup.passkeys.hasAnyCredential(OTHER_ACCOUNT)).resolves.toBe(false);
  });
});

// A retry whose earlier attempt queued the payment between its read of the outgoing row and its check is answered
// like a repeat (the interleaving on Postgres: confirmation-retry.http.db-spec.ts and ultra.db-spec.ts). Any other
// failure of the check is passed on without a second read.
describe('the check of a confirmation after a refusal', () => {
  const TARGET = { blockchain: REGTEST, prepareId: randomUUID(), txid: 'c'.repeat(64) };

  function serviceWith(failure: unknown, queued = true, out: OutState | null = null) {
    const outState = jest.fn(async () => out);
    const store = {
      outgoingOfPrepare: jest.fn(async () => (queued ? { status: 'queued' } : undefined)),
      underReadSnapshot: jest.fn((_blockchain: string, read: (tx: unknown) => unknown) => read({ outState })),
      outState,
    };
    const check = { check: jest.fn(async () => Promise.reject(failure)) };
    const service = new BitcoinSendService(
      isolatedConfig({ ENVIRONMENT: 'loc' }),
      store as unknown as BitcoinSendStore,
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
      // Its transaction is out, sent elsewhere: `confirm/begin` answers it as submitted, so it gets no confirmation.
      // How far it got is answered with it: queued through another prepared payment is not broadcast.
      for (const state of ['queued', 'broadcast'] as const) {
        const out = serviceWith(walletError(status, code), false, state);
        await expect(out.service.confirmationOrQueued(ACCOUNT, SESSION, TARGET, {})).resolves.toEqual({
          queued: true,
          out: state,
        });
        expect(out.store.outState).toHaveBeenCalledWith(TARGET.txid);
      }
      // Refused by the node through another prepare: this one is not on its way, so the refusal stands.
      const refused = serviceWith(walletError(status, code), false, 'rejected');
      expect(await walletCodeAsync(() => refused.service.confirmationOrQueued(ACCOUNT, SESSION, TARGET, {}))).toEqual({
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
