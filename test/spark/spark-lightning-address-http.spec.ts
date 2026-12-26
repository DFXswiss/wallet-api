import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { SparkFamilyGuard } from '../../src/spark/spark-family.guard';
import { SparkLightningAddressService } from '../../src/spark/spark-lightning-address';
import { SparkLightningAddressController } from '../../src/spark/spark-lightning-address.controller';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

const ACCOUNT = 'account-1';
const PATH = '/v1/wallet/spark/lightning-address';

async function start(families: WalletFamilies, features: WalletFeatures) {
  const service = { read: jest.fn(async () => ({ status: 'registered', address: `${'ab'.repeat(8)}@example.com` })) };
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const moduleRef = await Test.createTestingModule({
    controllers: [SparkLightningAddressController],
    providers: [
      { provide: WalletNetworks, useValue: allNetworksOn() },
      { provide: WalletFamilies, useValue: families },
      { provide: WalletFeatures, useValue: features },
      { provide: SessionAccountService, useValue: accounts },
      { provide: SparkLightningAddressService, useValue: service },
      SessionGuard,
      SparkFamilyGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  return { app, service, accounts, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

function get(baseUrl: string, session: boolean) {
  return fetch(`${baseUrl}${PATH}`, { headers: session ? { authorization: 'Bearer token' } : {} });
}

describe('GET /v1/wallet/spark/lightning-address', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('answers 403 WalletFamilyDisabled while the spark family is off, whatever the feature says', async () => {
    for (const lightningAddress of [true, false]) {
      const started = await start(launchFamilies(), featuresWith({ lightningAddress }));
      app = started.app;
      for (const session of [true, false]) {
        const response = await get(started.baseUrl, session);
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ code: 'WalletFamilyDisabled' });
      }
      expect(started.accounts.requireAccountId).not.toHaveBeenCalled();
      expect(started.service.read).not.toHaveBeenCalled();
      await app.close();
      app = undefined;
    }
  });

  it('answers 403 WalletFeatureDisabled while lightningAddress is off, before the session check', async () => {
    // Every other feature is on, so only the feature's own switch decides.
    const started = await start(allFamiliesOn(), featuresWith({ lightningAddress: false }));
    app = started.app;
    for (const session of [true, false]) {
      const response = await get(started.baseUrl, session);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        statusCode: 403,
        code: 'WalletFeatureDisabled',
        message: 'WalletFeatureDisabled',
      });
    }
    expect(started.accounts.requireAccountId).not.toHaveBeenCalled();
    expect(started.service.read).not.toHaveBeenCalled();
  });

  it('needs a wallet session while the family and the feature are on', async () => {
    const started = await start(allFamiliesOn(), featuresWith({}));
    app = started.app;
    const response = await get(started.baseUrl, false);
    expect(response.status).toBe(401);
    expect(started.service.read).not.toHaveBeenCalled();
  });

  it("answers the account's Lightning address while the family and the feature are on", async () => {
    const started = await start(allFamiliesOn(), featuresWith({}));
    app = started.app;
    const response = await get(started.baseUrl, true);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'registered', address: `${'ab'.repeat(8)}@example.com` });
    expect(started.service.read).toHaveBeenCalledWith(ACCOUNT);
  });
});
