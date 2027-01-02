import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../../src/bitcoin/submit-limiter';
import { walletError } from '../../src/common/wallet-error';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletNetwork, WalletNetworks } from '../../src/config/wallet-networks';
import {
  OPEN_CRYPTO_PAY_REQUESTS_PER_WINDOW,
  OpenCryptoPayController,
  OpenCryptoPayLimiter,
  OpenCryptoPayNetworksGuard,
} from '../../src/open-crypto-pay/open-crypto-pay.controller';
import { OpenCryptoPayModule } from '../../src/open-crypto-pay/open-crypto-pay.module';
import { OpenCryptoPayService } from '../../src/open-crypto-pay/open-crypto-pay.service';
import { LINK } from '../lnurl/lnurl.fixtures';
import { allFamiliesOff, allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const ID = '00000000-0000-4000-8000-0000000000e3';
const PREPARE = '00000000-0000-4000-8000-0000000000e4';

const PREPARE_BODY = { addresses: ['bc1qone'], changeAddress: 'bc1qtwo', feeRate: 'normal' };
const RECOVER_BODY = { changeAddress: 'bc1qtwo', feeRateSatPerVb: 3 };
const SUBMIT_BODY = { prepareId: PREPARE, transactionHex: '00' };
const EVM_PREPARE_BODY = { fee: 'normal' };
const EVM_SUBMIT_BODY = { prepareId: PREPARE, transaction: '0x02ab' };

/** Every route with a valid request and the status of its answer. */
const ROUTES = [
  ['POST', '', { input: LINK }, 201],
  ['GET', `/${ID}`, undefined, 200],
  ['POST', `/${ID}/renew`, undefined, 201],
  ['POST', `/${ID}/select`, { methodId: 'Bitcoin:BTC' }, 200],
  ['POST', `/${ID}/prepare`, PREPARE_BODY, 201],
  ['POST', `/${ID}/submit`, SUBMIT_BODY, 202],
  ['POST', `/${ID}/recover/prepare`, RECOVER_BODY, 201],
  ['POST', `/${ID}/recover/submit`, SUBMIT_BODY, 202],
  ['POST', `/${ID}/evm/prepare`, EVM_PREPARE_BODY, 202],
  ['POST', `/${ID}/evm/submit`, EVM_SUBMIT_BODY, 202],
] as const;

async function start(
  options: {
    feature?: boolean;
    families?: WalletFamilies;
    networks?: Partial<Record<WalletNetwork, boolean>>;
    /** The EVM networks that pay a link in the environment of the service; none by default. */
    evmNetworks?: readonly WalletNetwork[];
  } = {},
) {
  const families = options.families ?? allFamiliesOn();
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const payment = { id: ID, status: 'offered' };
  const submitted = { prepareId: PREPARE, txid: 'aa', status: 'queued', alreadySubmitted: false, paymentId: ID };
  const service = {
    create: jest.fn(async () => payment),
    payment: jest.fn(async () => payment),
    renew: jest.fn(async () => payment),
    select: jest.fn(async () => payment),
    prepare: jest.fn(async () => ({ prepareId: PREPARE, paymentId: ID })),
    submit: jest.fn(async () => submitted),
    prepareRecovery: jest.fn(async () => ({ prepareId: PREPARE, paymentId: ID })),
    submitRecovery: jest.fn(async () => submitted),
    prepareEvm: jest.fn(async () => ({ prepareId: PREPARE, state: 'estimating', paymentId: ID })),
    submitEvm: jest.fn(async () => ({
      httpStatus: 202,
      body: { prepareId: PREPARE, state: 'queued', paymentId: ID },
    })),
  };
  // Beside the calls, so a test can go through all of them.
  const provided = Object.assign(Object.create({ evmNetworks: options.evmNetworks ?? [] }), service);
  const moduleRef = await Test.createTestingModule({
    controllers: [OpenCryptoPayController],
    providers: [
      { provide: WalletFeatures, useValue: featuresWith({ openCryptoPay: options.feature ?? true }) },
      { provide: WalletFamilies, useValue: families },
      { provide: WalletNetworks, useValue: networksWith(options.networks, { families, environment: 'prd' }) },
      { provide: SessionAccountService, useValue: accounts },
      { provide: OpenCryptoPayService, useValue: provided },
      OpenCryptoPayLimiter,
      OpenCryptoPayNetworksGuard,
      PrepareLimiter,
      SubmitLimiter,
      SessionGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const call = (method: string, path: string, body?: unknown, session = true) =>
    fetch(`${baseUrl}/v1/wallet/open-crypto-pay/payments${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(session ? { authorization: 'Bearer token' } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { app, accounts, service, call };
}

async function codeOf(response: Response) {
  return { status: response.status, code: ((await response.json()) as { code?: string }).code };
}

describe('the routes of OpenCryptoPay', () => {
  it('are a module of the service', () => {
    expect(OpenCryptoPayModule).toBeDefined();
  });

  it('answer 403 before the session and the body while the feature is off, or nothing can pay a link', async () => {
    for (const [options, code] of [
      [{ feature: false }, 'WalletFeatureDisabled'],
      [{ feature: false, families: allFamiliesOff() }, 'WalletFeatureDisabled'],
      [{ families: allFamiliesOff() }, 'WalletFamilyDisabled'],
      [{ networks: { Bitcoin: false, Lightning: false } }, 'WalletNetworkDisabled'],
      // The family `evm` alone pays a link only where its networks do: nowhere outside production.
      [{ families: new WalletFamilies({ bitcoin: false, spark: false, evm: true }) }, 'WalletFamilyDisabled'],
      [
        { networks: { Bitcoin: false, Lightning: false, Polygon: false }, evmNetworks: ['Polygon'] },
        'WalletNetworkDisabled',
      ],
    ] as const) {
      const { app, accounts, service, call } = await start(options);
      try {
        for (const [method, path, body] of ROUTES) {
          for (const [sent, session] of [
            [body, true],
            [method === 'GET' ? undefined : {}, false],
          ] as const) {
            expect([path, await codeOf(await call(method, path, sent, session))]).toEqual([
              path,
              { status: 403, code },
            ]);
          }
        }
        expect(accounts.requireAccountId).not.toHaveBeenCalled();
        for (const work of Object.values(service)) {
          expect(work).not.toHaveBeenCalled();
        }
      } finally {
        await app.close();
      }
    }
  });

  // Any one network that pays a link is enough, also an EVM network where those pay one.
  it('answer while the feature is on, with any one family or network alone', async () => {
    const onlyEvm = new WalletFamilies({ bitcoin: false, spark: false, evm: true });
    for (const options of [
      {},
      { families: launchFamilies() },
      { families: new WalletFamilies({ bitcoin: false, spark: true, evm: false }) },
      { networks: { Bitcoin: false } },
      { networks: { Lightning: false } },
      { families: onlyEvm, evmNetworks: ['Polygon' as const] },
      { networks: { Bitcoin: false, Lightning: false }, evmNetworks: ['Polygon' as const] },
    ]) {
      const { app, call } = await start(options);
      try {
        for (const [method, path, body, status] of ROUTES) {
          expect([path, (await call(method, path, body)).status]).toEqual([path, status]);
        }
      } finally {
        await app.close();
      }
    }
  });

  it('need a session and hand the account, the body and the wait to the service', async () => {
    const { app, service, call } = await start();
    try {
      for (const [method, path, body] of ROUTES) {
        expect(await codeOf(await call(method, path, body, false))).toEqual({ status: 401, code: 'SessionRequired' });
      }
      expect(await (await call('POST', '', { input: LINK })).json()).toEqual({ id: ID, status: 'offered' });
      expect(service.create).toHaveBeenCalledWith(ACCOUNT, LINK);
      await call('GET', `/${ID}?waitSeconds=20`);
      expect(service.payment).toHaveBeenCalledWith(ACCOUNT, ID, 20, expect.objectContaining({ aborted: false }));
      await call('POST', `/${ID}/select`, { methodId: 'Lightning:BTC' });
      expect(service.select).toHaveBeenCalledWith(ACCOUNT, ID, 'Lightning:BTC');
      // The client cannot name where the payment goes: such fields are dropped.
      await call('POST', `/${ID}/prepare`, { ...PREPARE_BODY, destination: 'bc1qmine', amount: 'max' });
      expect(service.prepare).toHaveBeenCalledWith(ACCOUNT, ID, PREPARE_BODY);
      await call('POST', `/${ID}/recover/prepare`, { ...RECOVER_BODY, addresses: ['x'] });
      expect(service.prepareRecovery).toHaveBeenCalledWith(ACCOUNT, ID, RECOVER_BODY);
      const submitted = await call('POST', `/${ID}/submit`, SUBMIT_BODY);
      expect(await submitted.json()).toEqual({
        paymentId: ID,
        prepareId: PREPARE,
        txid: 'aa',
        status: 'queued',
        alreadySubmitted: false,
      });
    } finally {
      await app.close();
    }
  });

  it('prepare and submit a payment on an EVM network with nothing of the client but the fee and the signature', async () => {
    const { app, service, call } = await start();
    try {
      // Whatever the client names of the recipient, the asset, the amount or the network is dropped.
      const forged = {
        assetId: 'Polygon:USDT',
        recipient: `0x${'11'.repeat(20)}`,
        amount: '1',
        max: true,
        network: 'Base',
      };
      const prepared = await call('POST', `/${ID}/evm/prepare`, { ...EVM_PREPARE_BODY, ...forged });
      expect([prepared.status, prepared.headers.get('cache-control')]).toEqual([202, 'no-store']);
      expect(await prepared.json()).toEqual({ prepareId: PREPARE, state: 'estimating', paymentId: ID });
      expect(service.prepareEvm).toHaveBeenCalledWith(ACCOUNT, ID, 'normal');

      const queued = await call('POST', `/${ID}/evm/submit`, { ...EVM_SUBMIT_BODY, ...forged });
      expect([queued.status, queued.headers.get('cache-control')]).toEqual([202, 'no-store']);
      expect(await queued.json()).toEqual({ prepareId: PREPARE, state: 'queued', paymentId: ID });
      expect((service.submitEvm.mock.calls[0] as unknown[]).slice(0, 3)).toEqual([ACCOUNT, ID, EVM_SUBMIT_BODY]);

      // The stored outcome of a payment that is sent or has ended answers 200.
      service.submitEvm.mockResolvedValue({
        httpStatus: 200,
        body: { prepareId: PREPARE, state: 'sent', paymentId: ID },
      });
      const sent = await call('POST', `/${ID}/evm/submit`, { prepareId: PREPARE });
      expect([sent.status, await sent.json()]).toEqual([200, { prepareId: PREPARE, state: 'sent', paymentId: ID }]);

      for (const [path, body] of [
        [`/${ID}/evm/prepare`, {}],
        [`/${ID}/evm/prepare`, { fee: 'fastest' }],
        [`/${ID}/evm/prepare`, { fee: 7 }],
        [`/${ID}/evm/submit`, {}],
        [`/${ID}/evm/submit`, { prepareId: PREPARE, transaction: '02ab' }],
        [`/${ID}/evm/submit`, { prepareId: PREPARE, transaction: '0x02a' }],
        ['/not-a-uuid/evm/prepare', EVM_PREPARE_BODY],
        ['/not-a-uuid/evm/submit', EVM_SUBMIT_BODY],
      ] as const) {
        expect([path, body, (await call('POST', path, body)).status]).toEqual([path, body, 400]);
      }
      expect(service.prepareEvm).toHaveBeenCalledTimes(1);
      expect(service.submitEvm).toHaveBeenCalledTimes(2);

      // The refusals of the payment keep their code, and say when to come back where the sync service is waited for.
      service.prepareEvm.mockRejectedValue(walletError(409, 'PaymentUnresolved'));
      const busy = await call('POST', `/${ID}/evm/prepare`, EVM_PREPARE_BODY);
      expect(busy.headers.get('retry-after')).toBe('5');
      expect(await codeOf(busy)).toEqual({ status: 409, code: 'PaymentUnresolved' });
      service.submitEvm.mockRejectedValue(walletError(409, 'OpenCryptoPayUnresolved'));
      expect(await codeOf(await call('POST', `/${ID}/evm/submit`, EVM_SUBMIT_BODY))).toEqual({
        status: 409,
        code: 'OpenCryptoPayUnresolved',
      });
      service.submitEvm.mockRejectedValue(walletError(410, 'OpenCryptoPayExpired'));
      expect(await codeOf(await call('POST', `/${ID}/evm/submit`, EVM_SUBMIT_BODY))).toEqual({
        status: 410,
        code: 'OpenCryptoPayExpired',
      });
    } finally {
      await app.close();
    }
  });

  it('refuse a malformed id, body or wait with 400', async () => {
    const { app, service, call } = await start();
    try {
      for (const [method, path, body] of [
        ['POST', '', {}],
        ['POST', '', { input: ' ' }],
        ['POST', '', { input: 'x'.repeat(2049) }],
        ['GET', '/not-a-uuid', undefined],
        ['GET', `/${ID}?waitSeconds=21`, undefined],
        ['GET', `/${ID}?waitSeconds=-1`, undefined],
        ['POST', `/${ID}/select`, {}],
        ['POST', `/${ID}/select`, { methodId: 'x'.repeat(129) }],
        ['POST', `/${ID}/prepare`, { changeAddress: 'bc1qtwo', feeRate: 'normal' }],
        ['POST', `/${ID}/recover/prepare`, {}],
        ['POST', `/${ID}/submit`, {}],
      ] as const) {
        expect([path, body, (await call(method, path, body)).status]).toEqual([path, body, 400]);
      }
      for (const work of Object.values(service)) {
        expect(work).not.toHaveBeenCalled();
      }
    } finally {
      await app.close();
    }
  });

  it('answer 429 once the account used its budget of the routes that ask the provider, reads not counted', async () => {
    const { app, call } = await start();
    try {
      const limited = [
        ['', { input: LINK }],
        [`/${ID}/renew`, undefined],
        [`/${ID}/select`, { methodId: 'Bitcoin:BTC' }],
      ] as const;
      for (let request = 0; request < OPEN_CRYPTO_PAY_REQUESTS_PER_WINDOW; request++) {
        const [path, body] = limited[request % limited.length];
        expect((await call('POST', path, body)).ok).toBe(true);
      }
      for (const [path, body] of limited) {
        expect(await codeOf(await call('POST', path, body))).toEqual({ status: 429, code: 'OpenCryptoPayRateLimited' });
      }
      expect((await call('GET', `/${ID}`)).status).toBe(200);
      // The Bitcoin routes have the budgets of every Bitcoin payment.
      expect((await call('POST', `/${ID}/submit`, SUBMIT_BODY)).status).toBe(202);
    } finally {
      await app.close();
    }
  });

  it('name when to come back for an answer that waits for the sync service', async () => {
    const { app, service, call } = await start();
    try {
      service.prepare.mockRejectedValue(walletError(409, 'PaymentUnresolved'));
      const refused = await call('POST', `/${ID}/prepare`, PREPARE_BODY);
      expect(refused.headers.get('retry-after')).toBe('5');
      expect(await codeOf(refused)).toEqual({ status: 409, code: 'PaymentUnresolved' });
      service.submit.mockRejectedValue(walletError(409, 'OpenCryptoPayUnresolved'));
      const twice = await call('POST', `/${ID}/submit`, SUBMIT_BODY);
      expect(await codeOf(twice)).toEqual({ status: 409, code: 'OpenCryptoPayUnresolved' });
    } finally {
      await app.close();
    }
  });
});
