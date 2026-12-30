import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { BitcoinCancelController } from '../../src/bitcoin/bitcoin-cancel.controller';
import { BitcoinFamilyGuard } from '../../src/bitcoin/bitcoin-family.guard';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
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

// POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/cancel over HTTP, with the global ValidationPipe and filter of
// src/main.ts. The order under test: bitcoin family switch, `bitcoinCancel` feature switch, session, prepare budget,
// service.
describe.each<[string, WalletFamilies, boolean, string | null]>([
  ['family on, feature on', allFamiliesOn(), true, null],
  ['family on, feature off', allFamiliesOn(), false, 'WalletFeatureDisabled'],
  ['family off, feature on', allFamiliesOff(), true, 'WalletFamilyDisabled'],
])('cancelling a payment with the %s', (_state, families, bitcoinCancel, refusal) => {
  let app: INestApplication;
  let url: string;
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      if (token !== VALID_TOKEN) {
        throw walletError(401, 'SessionInvalid');
      }
      return 'account';
    }),
  };
  const service = { prepareCancel: jest.fn(async () => ({ prepareId: 'p' })) };
  const prepares = { take: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BitcoinCancelController],
      providers: [
        { provide: WalletFamilies, useValue: families },
        { provide: WalletNetworks, useValue: allNetworksOn(families) },
        // Every other feature is set to the opposite, so only `bitcoinCancel` decides.
        { provide: WalletFeatures, useValue: new WalletFeatures({ ...allFeatures(!bitcoinCancel), bitcoinCancel }) },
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
    url = `${(await app.getUrl()).replace('[::1]', '127.0.0.1')}/v1/wallet/bitcoin/BitcoinRegtest/outgoing/${TXID}/cancel`;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const post = (token = VALID_TOKEN) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` } });

  it('prepares the cancellation, or refuses before the session and the service', async () => {
    const response = await post();
    const body = await response.json();
    if (refusal !== null) {
      expect(response.status).toBe(403);
      expect(body.code).toBe(refusal);
      expect(accounts.requireAccountId).not.toHaveBeenCalled();
      expect(prepares.take).not.toHaveBeenCalled();
      expect(service.prepareCancel).not.toHaveBeenCalled();
      return;
    }
    expect(response.status).toBe(201);
    expect(body).toEqual({ prepareId: 'p' });
    expect(prepares.take).toHaveBeenCalledWith('account');
    expect((service.prepareCancel.mock.calls[0] as unknown[]).slice(0, 3)).toEqual(['account', 'BitcoinRegtest', TXID]);
  });

  if (refusal === null) {
    it('passes the derivation request of a hardware wallet on, and refuses a body of the wrong type', async () => {
      const withBody = (body: unknown) =>
        fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${VALID_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect((await withBody({ bip32Derivation: true })).status).toBe(201);
      expect(service.prepareCancel).toHaveBeenLastCalledWith(
        'account',
        'BitcoinRegtest',
        TXID,
        expect.objectContaining({ bip32Derivation: true }),
      );
      expect((await withBody({ bip32Derivation: 'yes' })).status).toBe(400);
      expect(service.prepareCancel).toHaveBeenCalledTimes(1);
    });
  }

  it('checks the session after the switches', async () => {
    const response = await post('another-token');
    expect(response.status).toBe(refusal === null ? 401 : 403);
    expect((await response.json()).code).toBe(refusal ?? 'SessionInvalid');
    expect(service.prepareCancel).not.toHaveBeenCalled();
  });

  if (refusal === null) {
    it('adds Retry-After when the cancellation may be tried again, and passes a refusal on', async () => {
      service.prepareCancel.mockRejectedValueOnce(walletError(503, 'SpendLockBusy'));
      const busy = await post();
      expect(busy.status).toBe(503);
      expect(busy.headers.get('retry-after')).toBe('5');
      service.prepareCancel.mockRejectedValueOnce(walletError(409, 'PaymentConfirmed'));
      const confirmed = await post();
      expect(confirmed.status).toBe(409);
      expect(confirmed.headers.get('retry-after')).toBeNull();
      expect((await confirmed.json()).code).toBe('PaymentConfirmed');
    });

    it('does not reach the service beyond the prepare budget', async () => {
      prepares.take.mockImplementationOnce(() => {
        throw walletError(429, 'PrepareRateLimited');
      });
      expect((await post()).status).toBe(429);
      expect(service.prepareCancel).not.toHaveBeenCalled();
    });
  }
});
