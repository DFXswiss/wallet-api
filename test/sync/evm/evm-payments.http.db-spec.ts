import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { WalletNetworks } from '../../../src/config/wallet-networks';
import { emailConfirmationMessage } from '../../../src/email-login/email-confirmation';
import { registerEvmAddress } from '../../../src/evm/evm-address-requests';
import type { EvmPayment } from '../../../src/evm/evm-api.types';
import { confirmationDigest } from '../../../src/passkey/transaction-confirmation';
import type { SyncDatabase } from '../../../src/sync/database';
import { TestAuthenticator } from '../../architecture/test-authenticator';
import { confirmPublicKey, confirmSignature, emailLoginConfig, proof } from '../../email-login/fixtures';
import { b64, kdf } from '../../encrypted-secret/fixtures';
import { TestKey, recipientOf, startSimulator } from '../../evm/support/evm.fixtures';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { featuresWith } from '../../wallet-features.fixtures';
import { networksWith } from '../../wallet-networks.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { paymentNetwork, signPayment } from './support/payments.fixtures';

/**
 * Sending on an EVM network over HTTP on Postgres, with the whole AppModule and the confirmation of every payment on,
 * for the three kinds of account: one whose seed the PRF of its passkey protects, one whose seed a personal password
 * protects (CONTRIBUTING.md, "Password accounts are equal to PRF accounts"), and an e-mail account. The jobs of the sync
 * service run against the simulator.
 */

const ORIGIN = 'http://localhost:3000';
const EVM = '/v1/wallet/evm/Base';
const KINDS = ['prf', 'password', 'email'] as const;
type Kind = (typeof KINDS)[number];
type Account = { id: string; session: string; key: TestKey; confirm(begun: any): object };

describe('sending on an EVM network with the confirmation of each payment (Postgres, HTTP)', () => {
  let owner: DataSource;
  let db: SyncDatabase;
  let started: Awaited<ReturnType<typeof startSimulator>>;
  let net: ReturnType<typeof paymentNetwork>;
  let app: INestApplication;
  let baseUrl: string;
  let seed = 90;

  beforeAll(async () => {
    owner = await freshSchema();
    db = syncDatabase();
    started = await startSimulator();
    net = paymentNetwork('Base', started, db);
    Object.assign(process.env, {
      ...emailLoginConfig(),
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
    });
    const { AppModule } = await import('../../../src/app.module');
    const { configureWalletApp } = await import('../../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      .overrideProvider(WalletFeatures)
      .useValue(featuresWith({ transactionPasskeyConfirmation: true }))
      .overrideProvider(WalletNetworks)
      .useValue(networksWith())
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await started?.simulator.close();
    await db?.close();
    await owner?.destroy();
  });

  async function call(method: string, path: string, session?: string, json?: unknown) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(session ? { authorization: `Bearer ${session}` } : {}),
        ...(json === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as any };
  }

  /** Signs an account up; `confirm` is what its device answers to a begun confirmation. */
  async function signUp(kind: Kind): Promise<Omit<Account, 'key'>> {
    if (kind === 'email') {
      const { status, body } = await call('POST', '/v1/wallet/email/register', undefined, {
        email: `${seed}@example.com`,
        kdf: kdf({ salt: b64(16, 21) }),
        loginProof: proof(1),
        confirmPublicKey: confirmPublicKey(1),
      });
      expect(status).toBe(200);
      return {
        id: body.accountId,
        session: body.token,
        confirm: ({ challengeId, challenge }) => ({
          challengeId,
          signature: confirmSignature(emailConfirmationMessage(Buffer.from(challenge, 'base64url')), 1),
        }),
      };
    }
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const begin = await call('POST', '/v1/wallet/register/begin', undefined, {});
    const { status, body } = await call('POST', '/v1/wallet/register/finish', undefined, {
      challengeId: begin.body.challengeId,
      response: passkey.register(begin.body.challenge),
      ...(kind === 'password' ? { seedProtection: kind } : {}),
    });
    expect(status).toBe(200);
    return {
      id: body.accountId,
      session: body.token,
      confirm: ({ challengeId, challenge }) => ({ challengeId, response: passkey.authenticate(challenge) }),
    };
  }

  /** An account with an address that holds the start balance of the simulator and is read. */
  async function account(kind: Kind): Promise<Account> {
    const key = new TestKey((seed += 1));
    const signedUp = await signUp(kind);
    await registerEvmAddress(owner, signedUp.id, key.address);
    // The job looks for new addresses once a minute without the notification.
    const jobs = paymentNetwork('Base', started, db);
    net.chain.mine(2);
    await jobs.round();
    net.chain.mine(1);
    await jobs.round();
    return { ...signedUp, key };
  }

  async function prepare({ session }: Account, rest: object = {}): Promise<EvmPayment> {
    const dto = { assetId: 'Base:USDC', recipient: recipientOf('aaaaaa'), amount: '1000000', fee: 'normal', ...rest };
    const asked = await call('POST', `${EVM}/prepare`, session, dto);
    expect(asked).toMatchObject({ status: 202, body: { state: 'estimating' } });
    await net.estimates.run();
    return (await call('GET', `${EVM}/payments/${asked.body.prepareId}`, session)).body;
  }

  const begin = ({ session }: Account, { prepareId }: EvmPayment) =>
    call('POST', `${EVM}/prepare/${prepareId}/confirm/begin`, session);
  const submit = ({ session, key }: Account, payment: EvmPayment, confirmation?: unknown) =>
    call('POST', `${EVM}/submit`, session, {
      prepareId: payment.prepareId,
      transaction: signPayment(key, payment),
      confirmation,
    });

  it.each(KINDS)(
    'a %s account confirms and sends a payment, speeds it up, and sees it in its account',
    async (kind) => {
      const own = await account(kind);
      const payment = await prepare(own, { recipient: recipientOf('c0de01') });
      expect(payment.state).toBe('prepared');
      expect(await submit(own, payment)).toMatchObject({
        status: 403,
        body: { code: 'TransactionConfirmationRequired' },
      });
      const begun = await begin(own, payment);
      expect(begun).toMatchObject({
        status: 200,
        body: { kind: kind === 'email' ? 'password' : 'passkey', prepareId: payment.prepareId },
      });
      expect(Buffer.from(begun.body.challenge, 'base64url').subarray(32)).toEqual(
        confirmationDigest({
          kind: 'evm-payment',
          network: 'Base',
          prepareId: payment.prepareId,
          signingHash: payment.signing.signingHash,
        }),
      );
      const confirmation = own.confirm(begun.body);
      const sent = await submit(own, payment, confirmation);
      expect(sent).toMatchObject({ status: 202, body: { state: 'queued' } });
      // The same submit again, whose confirmation is used up.
      expect(await submit(own, payment, confirmation)).toEqual(sent);
      expect((await call('GET', `${EVM}/account?refresh=false`, own.session)).body).toMatchObject({
        unresolved: true,
        outgoing: [{ prepareId: payment.prepareId, state: 'queued' }],
      });
      await net.broadcast.run();

      const asked = await call('POST', `${EVM}/payments/${payment.prepareId}/speed-up`, own.session, { fee: 'fast' });
      expect(asked.status).toBe(202);
      await net.estimates.run();
      const faster = (await call('GET', `${EVM}/payments/${asked.body.prepareId}`, own.session)).body as EvmPayment;
      expect(await submit(own, faster, confirmation)).toMatchObject({
        status: 400,
        body: { code: 'TransactionConfirmationInvalid' },
      });
      const again = await submit(own, faster, own.confirm((await begin(own, faster)).body));
      expect(again).toMatchObject({ status: 202, body: { kind: 'speedUp', replaces: payment.prepareId } });
      await net.broadcast.run();
      net.chain.mine(1);
      await net.round();
      expect((await call('GET', `${EVM}/account?refresh=false`, own.session)).body).toMatchObject({
        unresolved: false,
        outgoing: [
          { prepareId: faster.prepareId, state: 'broadcast', confirmations: 1 },
          { prepareId: payment.prepareId, state: 'broadcast', confirmations: 0 },
        ],
      });
    },
  );

  it('a confirmation of one payment confirms no other', async () => {
    const own = await account('prf');
    const first = await prepare(own);
    const confirmation = own.confirm((await begin(own, first)).body);
    const second = await prepare(own, { amount: '2000000' });
    expect(await submit(own, second, confirmation)).toMatchObject({
      status: 400,
      body: { code: 'TransactionConfirmationInvalid' },
    });
    const other = await account('prf');
    expect(await begin(other, second)).toMatchObject({ status: 404, body: { code: 'PrepareNotFound' } });
  });

  it('a refusal for missing funds names the asset and the amount, with a sentence for the user', async () => {
    const own = await account('password');
    const dto = { assetId: 'Base:USDC', recipient: recipientOf('aaaaaa'), amount: '250000002', fee: 'normal' };
    const refused = await call('POST', `${EVM}/prepare`, own.session, dto);
    expect(refused).toMatchObject({
      status: 422,
      body: { code: 'InsufficientFunds', assetId: 'Base:USDC', missing: '2', userMessage: expect.any(String) },
    });
    const poor = await prepare(own, { assetId: 'Base:ETH', amount: (2n * 10n ** 18n + 10n ** 16n).toString() });
    expect(poor).toMatchObject({
      state: 'refused',
      refusal: { code: 'InsufficientFundsForFee', assetId: 'Base:ETH', missing: poor.fee.ceiling },
    });
  });
});
