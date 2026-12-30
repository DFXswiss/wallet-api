import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { WalletConfigController } from '../../src/config/wallet-config.controller';
import { WalletFamilies } from '../../src/config/wallet-families';
import {
  WALLET_FEATURES,
  WALLET_FEATURE_SIGNALS,
  WalletFeatures,
  effectiveWalletFeatures,
} from '../../src/config/wallet-features';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { emailLoginConfig } from './fixtures';

/** Every combination of the two switches and the two secrets, with the state the e-mail routes are in. */
const COMBINATIONS = [true, false].flatMap((emailPasswordLogin) =>
  [true, false].flatMap((passwordWallet) =>
    [true, false].map((configured) => ({
      emailPasswordLogin,
      passwordWallet,
      configured,
      // The routes work only then: else 403 WalletFeatureDisabled or 503 EmailLoginNotConfigured.
      works: emailPasswordLogin && passwordWallet && configured,
    })),
  ),
);

/**
 * `features.emailPasswordLogin` of `GET /v1/wallet/config` is the effective state of the e-mail login (README.md,
 * "Features" and "E-mail login"): true only while its routes work, so the app, which reads the switch only from there,
 * never offers a login the routes refuse.
 */
describe('features.emailPasswordLogin of GET /v1/wallet/config', () => {
  it.each(COMBINATIONS)(
    'is $works with emailPasswordLogin $emailPasswordLogin, passwordWallet $passwordWallet, secrets $configured',
    ({ emailPasswordLogin, passwordWallet, configured, works }) => {
      const switches = featuresWith({ emailPasswordLogin, passwordWallet }).toResponse();
      const effective = effectiveWalletFeatures(switches, configured, allFamiliesOn().toResponse().families);
      expect(effective.emailPasswordLogin).toBe(works);
      // Every other feature is its switch, the constant signals stand beside them, and no key is missing or added.
      expect({ ...effective, emailPasswordLogin: switches.emailPasswordLogin }).toEqual({
        ...switches,
        ...WALLET_FEATURE_SIGNALS,
      });
      expect(Object.keys(effective).sort()).toEqual(
        [...WALLET_FEATURES, ...Object.keys(WALLET_FEATURE_SIGNALS)].sort(),
      );
    },
  );

  describe('over HTTP', () => {
    let app: INestApplication | undefined;

    afterAll(async () => {
      await app?.close();
    });

    it.each(COMBINATIONS)(
      'answers $works with emailPasswordLogin $emailPasswordLogin, passwordWallet $passwordWallet, secrets $configured',
      async ({ emailPasswordLogin, passwordWallet, configured, works }) => {
        await app?.close();
        const values = emailLoginConfig(configured);
        const moduleRef = await Test.createTestingModule({
          controllers: [WalletConfigController],
          providers: [
            { provide: WalletFamilies, useValue: allFamiliesOn() },
            { provide: WalletFeatures, useValue: featuresWith({ emailPasswordLogin, passwordWallet }) },
            { provide: ConfigService, useValue: { get: (key: string) => values[key] } },
            { provide: WalletNetworks, useValue: allNetworksOn() },
          ],
        }).compile();
        app = moduleRef.createNestApplication({ logger: false });
        app.setGlobalPrefix('v1');
        await app.listen(0, '127.0.0.1');
        const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
        const body = await (await fetch(`${baseUrl}/v1/wallet/config`)).json();
        expect(body.features.emailPasswordLogin).toBe(works);
        expect(body.features.passwordWallet).toBe(passwordWallet);
      },
    );
  });
});
