import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { configureWalletApp } from '../../src/app-setup';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { ConfirmationBeginLimiter } from '../../src/bitcoin/confirmation-begin-limiter';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../../src/bitcoin/submit-limiter';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { ClientKeyService } from '../../src/common/client-key.service';
import { walletError } from '../../src/common/wallet-error';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { EvmConfirmationController } from '../../src/evm/evm-confirmation.controller';
import { EvmNetworkGuard } from '../../src/evm/evm-network.guard';
import { EvmPaymentController } from '../../src/evm/evm-payment.controller';
import { EvmPayments } from '../../src/evm/evm-payments';
import { confirmationDigest } from '../../src/passkey/transaction-confirmation';
import { errorBody } from '../wallet-error.fixtures';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { recipientOf } from './support/evm.fixtures';

// The routes alone, with a stub of the payments: what these do is in test/sync/evm/evm-payments.db-spec.ts.

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const ID = '00000000-0000-4000-8000-0000000000f1';
const PREPARE = { assetId: 'Base:ETH', recipient: recipientOf('aaaaaa'), amount: '5', fee: 'normal' };
const SUBMIT = { prepareId: ID, transaction: '0x02aA' };

const ROUTES: [string, string, unknown][] = [
  ['POST', 'prepare', PREPARE],
  ['GET', `payments/${ID}`, undefined],
  ['POST', `prepare/${ID}/cancel`, undefined],
  ['POST', `prepare/${ID}/confirm/begin`, undefined],
  ['POST', 'submit', SUBMIT],
  ['POST', `payments/${ID}/speed-up`, { fee: 'fast' }],
  ['POST', `payments/${ID}/cancel`, undefined],
];

type Answer = { status: number; body: any; headers: Headers };
type App = {
  call: (method: string, path: string, json?: unknown, session?: boolean) => Promise<Answer>;
  payments: Record<'prepareTransfer' | 'replace' | 'payment' | 'release' | 'submit' | 'confirmationTarget', jest.Mock>;
  begin: jest.Mock;
  requireAccountId: jest.Mock;
};

async function withApp(
  options: { families?: WalletFamilies; features?: WalletFeatures; networks?: Parameters<typeof networksWith>[0] },
  run: (app: App) => Promise<void>,
) {
  const families = options.families ?? allFamiliesOn();
  const features = options.features ?? featuresWith({});
  const payments = {
    prepareTransfer: jest.fn(async () => ({ state: 'estimating' })),
    replace: jest.fn(async () => ({ state: 'estimating' })),
    payment: jest.fn(async () => ({ state: 'prepared' })),
    release: jest.fn(async () => undefined),
    submit: jest.fn(async () => ({ httpStatus: 202, body: { state: 'queued' } })),
    confirmationTarget: jest.fn(async () => ({
      kind: 'evm-payment',
      network: 'Base',
      prepareId: ID,
      signingHash: '0x0a',
    })),
  };
  const begin = jest.fn(async (): Promise<object> => ({
    kind: 'passkey',
    options: { challenge: 'c', rpId: 'localhost' },
    challengeId: 'id',
  }));
  const requireAccountId = jest.fn(async () => ACCOUNT);
  const moduleRef = await Test.createTestingModule({
    controllers: [EvmPaymentController, EvmConfirmationController],
    providers: [
      { provide: WalletFamilies, useValue: families },
      { provide: WalletFeatures, useValue: features },
      { provide: WalletNetworks, useValue: networksWith(options.networks, { families }) },
      { provide: SessionAccountService, useValue: { requireAccountId } },
      { provide: EvmPayments, useValue: payments },
      { provide: TransactionConfirmations, useValue: { begin } },
      { provide: ClientKeyService, useValue: { keysOf: () => null } },
      PrepareLimiter,
      SubmitLimiter,
      ConfirmationBeginLimiter,
      EvmNetworkGuard,
      WalletFeatureGuard,
      SessionGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'loc', undefined);
  await app.listen(0, '127.0.0.1');
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const call: App['call'] = async (method, path, json, session = true) => {
    const response = await fetch(`${baseUrl}/v1/wallet/evm/${path}`, {
      method,
      headers: {
        ...(session ? { authorization: 'Bearer token' } : {}),
        ...(json === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, headers: response.headers };
  };
  try {
    await run({ call, payments: payments as unknown as App['payments'], begin, requireAccountId });
  } finally {
    await app.close();
  }
}

describe('the switches of sending on the EVM networks', () => {
  it.each(ROUTES)('%s %s answers 403 while evm is off, before the session, the body and the service', (method, path) =>
    withApp({ families: launchFamilies() }, async ({ call, payments, begin, requireAccountId }) => {
      for (const network of ['Base', 'Litecoin']) {
        for (const session of [true, false]) {
          expect(await call(method, `${network}/${path}`, method === 'GET' ? undefined : {}, session)).toMatchObject({
            status: 403,
            body: errorBody(403, 'WalletFamilyDisabled'),
          });
        }
      }
      for (const work of [...Object.values(payments), begin, requireAccountId]) {
        expect(work).not.toHaveBeenCalled();
      }
    }),
  );

  it.each(ROUTES)('%s %s answers for a network that is on only, and with a session only', (method, path, json) =>
    withApp({ networks: { Polygon: false } }, async ({ call }) => {
      expect((await call(method, `Base/${path}`, json)).status).toBeLessThan(300);
      const cases: [string, boolean, number, string][] = [
        ['Polygon', true, 403, 'WalletNetworkDisabled'],
        ['Bitcoin', true, 404, 'EvmNetworkUnknown'],
        ['Base', false, 401, 'SessionRequired'],
      ];
      for (const [network, session, status, code] of cases) {
        expect(await call(method, `${network}/${path}`, json, session)).toMatchObject({
          status,
          body: errorBody(status, code),
        });
      }
    }),
  );

  it('begins a confirmation only while its feature is on, before the session', () =>
    withApp({ features: featuresWith({ transactionPasskeyConfirmation: false }) }, async ({ call, payments }) => {
      const answer = await call('POST', `Base/prepare/${ID}/confirm/begin`, undefined, false);
      expect(answer).toMatchObject({ status: 403, body: errorBody(403, 'WalletFeatureDisabled') });
      expect(payments.confirmationTarget).not.toHaveBeenCalled();
      expect((await call('POST', 'Base/submit', SUBMIT)).status).toBe(202);
    }));
});

describe('the routes of a payment', () => {
  it('give the service the account, the network and the checked body', () =>
    withApp({}, async ({ call, payments }) => {
      const expectAnswer = async (work: Promise<Answer>, status: number, body: unknown) => {
        const answer = await work;
        expect({ status: answer.status, body: answer.body }).toEqual({ status, body });
        expect([answer.headers.get('cache-control'), body]).toEqual([body === undefined ? null : 'no-store', body]);
      };
      await expectAnswer(call('POST', 'Base/prepare', { ...PREPARE, other: 1 }), 202, { state: 'estimating' });
      expect(payments.prepareTransfer.mock.calls).toEqual([[ACCOUNT, 'Base', PREPARE]]);
      await expectAnswer(call('GET', `Base/payments/${ID}`), 200, { state: 'prepared' });
      expect(payments.payment.mock.calls).toEqual([[ACCOUNT, 'Base', ID]]);
      await expectAnswer(call('POST', `Base/prepare/${ID}/cancel`), 204, undefined);
      expect(payments.release.mock.calls).toEqual([[ACCOUNT, 'Base', ID]]);
      await expectAnswer(call('POST', 'Base/submit', { ...SUBMIT, confirmation: { a: 1 } }), 202, { state: 'queued' });
      expect(payments.submit.mock.calls).toEqual([
        [ACCOUNT, 'Base', { ...SUBMIT, confirmation: { a: 1 } }, expect.stringMatching(/^[0-9a-f]{64}$/)],
      ]);
      payments.submit.mockResolvedValueOnce({ httpStatus: 200, body: { state: 'confirmed' } });
      await expectAnswer(call('POST', 'Base/submit', { prepareId: ID }), 200, { state: 'confirmed' });
      await expectAnswer(call('POST', `Base/payments/${ID}/speed-up`, { fee: 'slow' }), 202, { state: 'estimating' });
      await expectAnswer(call('POST', `Base/payments/${ID}/cancel`), 202, { state: 'estimating' });
      expect(payments.replace.mock.calls).toEqual([
        [ACCOUNT, 'Base', ID, 'speedUp', 'slow'],
        [ACCOUNT, 'Base', ID, 'cancel', 'fast'],
      ]);
    }));

  it.each<[string, unknown]>([
    ['prepare', {}],
    ['prepare', { ...PREPARE, assetId: 5 }],
    ['prepare', { ...PREPARE, assetId: 'B'.repeat(82) }],
    ['prepare', { ...PREPARE, recipient: 'a'.repeat(65) }],
    ['prepare', { ...PREPARE, amount: 5 }],
    ['prepare', { ...PREPARE, amount: '1'.repeat(79) }],
    ['prepare', { ...PREPARE, max: 'true' }],
    ['prepare', { ...PREPARE, fee: 'instant' }],
    ['prepare', { ...PREPARE, allowOwnDestination: 1 }],
    ['submit', { transaction: '0x02' }],
    ['submit', { ...SUBMIT, transaction: '02' }],
    ['submit', { ...SUBMIT, transaction: '0x0' }],
    ['submit', { ...SUBMIT, transaction: '0x' }],
    [`payments/${ID}/speed-up`, {}],
  ])('POST %s answers 400 to %j', (path, json) =>
    withApp({}, async ({ call, payments }) => {
      expect(await call('POST', `Base/${path}`, json)).toMatchObject({ status: 400, body: { code: 'BadRequest' } });
      for (const work of [payments.prepareTransfer, payments.submit, payments.replace]) {
        expect(work).not.toHaveBeenCalled();
      }
    }),
  );

  it('say when to come back for what passes by itself, and only then', () =>
    withApp({}, async ({ call, payments }) => {
      const services = {
        prepare: payments.prepareTransfer,
        submit: payments.submit,
        [`payments/${ID}`]: payments.payment,
        [`prepare/${ID}/cancel`]: payments.release,
        [`payments/${ID}/speed-up`]: payments.replace,
        [`payments/${ID}/cancel`]: payments.replace,
      };
      for (const [method, path, json] of ROUTES.filter(([, name]) => !name.endsWith('begin'))) {
        for (const [status, code, waits] of [
          [503, 'ChainSyncStale', true],
          [409, 'NonceTaken', false],
        ] as const) {
          services[path].mockRejectedValueOnce(walletError(status, code));
          const answer = await call(method, `Base/${path}`, json);
          expect(answer).toMatchObject({ status, body: { code } });
          expect([path, code, answer.headers.has('retry-after')]).toEqual([path, code, waits]);
        }
      }
    }));

  it('share ten prepares a minute, and the submits and the begins have a budget of their own', () =>
    withApp({}, async ({ call, payments }) => {
      const prepares = ROUTES.filter(([, path]) => path === 'prepare' || path.startsWith(`payments/${ID}/`));
      for (let count = 0; count < 10; count += 1) {
        const [method, path, json] = prepares[count % prepares.length];
        expect((await call(method, `Base/${path}`, json)).status).toBe(202);
      }
      for (const [method, path, json] of prepares) {
        expect(await call(method, `Base/${path}`, json)).toMatchObject({
          status: 429,
          body: { code: 'PrepareRateLimited' },
        });
      }
      const count = async (path: string, json?: unknown) => {
        let answers = 0;
        while ((await call('POST', `Base/${path}`, json)).status !== 429) {
          answers += 1;
        }
        return answers;
      };
      expect(await count('submit', SUBMIT)).toBe(30);
      expect(await count(`prepare/${ID}/confirm/begin`)).toBe(10);
      expect(payments.submit).toHaveBeenCalledTimes(30);
    }));
});

describe('the begin of a confirmation', () => {
  const path = `Base/prepare/${ID}/confirm/begin`;

  it('answers a passkey account the options of its passkeys', () =>
    withApp({}, async ({ call, begin }) => {
      expect(await call('POST', path)).toMatchObject({
        status: 200,
        body: { kind: 'passkey', challenge: 'c', rpId: 'localhost', challengeId: 'id', prepareId: ID },
      });
      const target = { kind: 'evm-payment', network: 'Base', prepareId: ID, signingHash: '0x0a' };
      expect(begin.mock.calls).toEqual([[ACCOUNT, expect.stringMatching(/^[0-9a-f]{64}$/), null, target, undefined]]);
    }));

  it.each([[{ algorithm: 'Ed25519' }], [undefined]])('answers a password account its challenge, with keys %j', (keys) =>
    withApp({}, async ({ call, begin }) => {
      begin.mockResolvedValueOnce({ kind: 'password', challenge: 'c', challengeId: 'id', keyParameters: keys });
      expect((await call('POST', path)).body).toEqual({
        kind: 'password',
        challenge: 'c',
        challengeId: 'id',
        prepareId: ID,
        ...(keys ? { keyParameters: keys } : {}),
      });
    }),
  );

  it('says when to come back while another begin holds the challenges', () =>
    withApp({}, async ({ call, begin }) => {
      begin.mockRejectedValueOnce(walletError(503, 'ChallengeLockBusy'));
      const answer = await call('POST', path);
      expect([answer.status, answer.headers.has('retry-after')]).toEqual([503, true]);
    }));

  it('is bound to the network, the payment and its signing hash, and to nothing of another chain', () => {
    const target = {
      kind: 'evm-payment' as const,
      network: 'Base',
      prepareId: ID,
      signingHash: `0x${'ab'.repeat(32)}`,
    };
    const digest = (rest: object = {}) => confirmationDigest({ ...target, ...rest }).toString('hex');
    const others = [
      digest({ network: 'Optimism' }),
      digest({ prepareId: ACCOUNT }),
      digest({ signingHash: `0x${'cd'.repeat(32)}` }),
      confirmationDigest({ blockchain: 'Base', prepareId: ID, txid: target.signingHash }).toString('hex'),
    ];
    expect(new Set([digest(), ...others]).size).toBe(5);
    expect(digest({ prepareId: ID.toUpperCase(), signingHash: `0x${'AB'.repeat(32)}` })).toBe(digest());
  });
});
