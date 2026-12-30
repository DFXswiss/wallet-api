import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { BitcoinFamilyGuard } from '../../src/bitcoin/bitcoin-family.guard';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSpeedUpController } from '../../src/bitcoin/bitcoin-speed-up.controller';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { walletError } from '../../src/common/wallet-error';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WALLET_FEATURES, WalletFeature, WalletFeatures } from '../../src/config/wallet-features';
import { allFamiliesOff, allFamiliesOn } from '../wallet-families.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

const VALID_TOKEN = 'valid-session-token';
const TXID = 'a'.repeat(64);

function allFeatures(flag: boolean): Record<WalletFeature, boolean> {
  return Object.fromEntries(WALLET_FEATURES.map((feature) => [feature, flag])) as Record<WalletFeature, boolean>;
}

// POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/speed-up and .../incoming/:txid/speed-up over HTTP, with the
// global ValidationPipe and filter of src/main.ts. The order under test: bitcoin family switch, `bitcoinSpeedUp`
// feature switch, session, prepare budget, service.
describe.each<[string, WalletFamilies, boolean, string | null]>([
  ['family on, feature on', allFamiliesOn(), true, null],
  ['family on, feature off', allFamiliesOn(), false, 'WalletFeatureDisabled'],
  ['family off, feature on', allFamiliesOff(), true, 'WalletFamilyDisabled'],
])('speeding up a transaction with the %s', (_state, families, bitcoinSpeedUp, refusal) => {
  let app: INestApplication;
  let base: string;
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (token !== VALID_TOKEN) {
        throw walletError(401, 'SessionInvalid');
      }
      return 'account';
    }),
  };
  const service = {
    prepareSpeedUp: jest.fn(async () => ({ prepareId: 'p', kind: 'speedUp', versionTransactionsHex: ['00'] })),
    prepareChildPaysForParent: jest.fn(async () => ({ prepareId: 'c', kind: 'childPaysForParent' })),
  };
  const prepares = { take: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinSpeedUpController],
      providers: [
        { provide: WalletFamilies, useValue: families },
        { provide: WalletNetworks, useValue: allNetworksOn(families) },
        // Every other feature is set to the opposite, so only `bitcoinSpeedUp` decides.
        { provide: WalletFeatures, useValue: new WalletFeatures({ ...allFeatures(!bitcoinSpeedUp), bitcoinSpeedUp }) },
        { provide: SessionAccountService, useValue: accounts },
        { provide: BitcoinSendService, useValue: service },
        { provide: PrepareLimiter, useValue: prepares },
        SessionGuard,
        BitcoinFamilyGuard,
        WalletFeatureGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `${(await app.getUrl()).replace('[::1]', '127.0.0.1')}/v1/wallet/bitcoin/BitcoinRegtest`;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const routes = [
    { name: 'outgoing', path: `outgoing/${TXID}/speed-up`, call: () => service.prepareSpeedUp, answer: 'p' },
    {
      name: 'incoming',
      path: `incoming/${TXID}/speed-up`,
      call: () => service.prepareChildPaysForParent,
      answer: 'c',
    },
  ];
  const post = (path: string, body: unknown, token = VALID_TOKEN) =>
    fetch(`${base}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  describe.each(routes)('the $name route', ({ path, call, answer }) => {
    const body = { feeRateSatPerVb: 10, addresses: ['bcrt1qaddress'] };

    it('prepares, or refuses before the session, the validation and the service', async () => {
      // A body the validation would refuse: the switch answers first.
      const response = await post(path, refusal === null ? body : { feeRateSatPerVb: 'x' });
      const json = await response.json();
      if (refusal !== null) {
        expect(response.status).toBe(403);
        expect(json.code).toBe(refusal);
        expect(accounts.requireAccountId).not.toHaveBeenCalled();
        expect(prepares.take).not.toHaveBeenCalled();
        expect(call()).not.toHaveBeenCalled();
        return;
      }
      expect(response.status).toBe(201);
      expect(json).toMatchObject({ prepareId: answer });
      // Only the outgoing route answers the versions of the payment (`versionTransactionsHex`), as the service gives them.
      if (answer === 'p') {
        expect(json.versionTransactionsHex).toEqual(['00']);
      } else {
        expect(json).not.toHaveProperty('versionTransactionsHex');
      }
      expect(prepares.take).toHaveBeenCalledWith('account');
      expect(call()).toHaveBeenCalledWith(
        'account',
        'BitcoinRegtest',
        TXID,
        expect.objectContaining({ feeRateSatPerVb: 10, addresses: ['bcrt1qaddress'] }),
      );
    });

    it('checks the session after the switches', async () => {
      const response = await post(path, body, 'another-token');
      expect(response.status).toBe(refusal === null ? 401 : 403);
      expect((await response.json()).code).toBe(refusal ?? 'SessionInvalid');
      expect(call()).not.toHaveBeenCalled();
    });

    if (refusal === null) {
      it('refuses a body of the wrong type before the service', async () => {
        for (const wrong of [
          { feeRateSatPerVb: '10', addresses: ['x'] },
          { feeRateSatPerVb: 10, addresses: 'x' },
          { feeRateSatPerVb: 10, addresses: ['x'], bip32Derivation: 'yes' },
        ]) {
          expect((await post(path, wrong)).status).toBe(400);
        }
        expect(call()).not.toHaveBeenCalled();
      });

      it('adds Retry-After when it may be tried again, and passes a refusal on', async () => {
        call().mockRejectedValueOnce(walletError(503, 'SpendLockBusy'));
        const busy = await post(path, body);
        expect(busy.status).toBe(503);
        expect(busy.headers.get('retry-after')).toBe('5');
        call().mockRejectedValueOnce(walletError(422, 'FeeRateTooLow', { min: 2.1 }));
        const low = await post(path, body);
        expect(low.status).toBe(422);
        expect(low.headers.get('retry-after')).toBeNull();
        expect(await low.json()).toMatchObject({ code: 'FeeRateTooLow', min: 2.1 });
      });

      it('does not reach the service beyond the prepare budget', async () => {
        prepares.take.mockImplementationOnce(() => {
          throw walletError(429, 'PrepareRateLimited');
        });
        expect((await post(path, body)).status).toBe(429);
        expect(call()).not.toHaveBeenCalled();
      });
    }
  });

  if (refusal === null) {
    it('passes the outgoing route on without addresses, and asks the incoming route for them', async () => {
      expect((await post(routes[0].path, { feeRateSatPerVb: 10 })).status).toBe(201);
      expect((await post(routes[1].path, { feeRateSatPerVb: 10 })).status).toBe(400);
      expect(service.prepareChildPaysForParent).not.toHaveBeenCalled();
    });
  }
});
