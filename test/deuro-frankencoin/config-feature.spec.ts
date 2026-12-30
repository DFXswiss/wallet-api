import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createWalletFamilies, createWalletFeatures } from '../../src/config/config.module';
import { WALLET_ENVIRONMENTS } from '../../src/config/environment';
import { WalletConfigController } from '../../src/config/wallet-config.controller';
import { WalletFamilies } from '../../src/config/wallet-families';
import {
  WALLET_FEATURES,
  WALLET_FEATURE_SIGNALS,
  WalletFeatures,
  effectiveWalletFeatures,
} from '../../src/config/wallet-features';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { withSwitches } from '../environment-switches.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

/** Every combination of the switch and the family `evm`, with the state the feature is in. */
const COMBINATIONS = [true, false].flatMap((dEUROFrankencoin) =>
  [true, false].map((evm) => ({ dEUROFrankencoin, evm, effective: dEUROFrankencoin && evm })),
);

// Bitcoin and Spark take the opposite position, so only `evm` decides among the families.
const familiesWith = (evm: boolean) => new WalletFamilies({ bitcoin: !evm, spark: !evm, evm });

/**
 * `features.dEUROFrankencoin` of `GET /v1/wallet/config` is the effective state of the feature (README.md, "Features"):
 * true only while its switch and the wallet family `evm` are on.
 */
describe('features.dEUROFrankencoin of GET /v1/wallet/config', () => {
  it.each(COMBINATIONS)(
    'is $effective with dEUROFrankencoin $dEUROFrankencoin and evm $evm',
    ({ dEUROFrankencoin, evm, effective }) => {
      const switches = featuresWith({ dEUROFrankencoin }).toResponse();
      const answer = effectiveWalletFeatures(switches, true, familiesWith(evm).toResponse().families);
      // Every other feature is its switch, the constant signals stand beside them, and no key is missing or added.
      expect(answer).toEqual({ ...switches, ...WALLET_FEATURE_SIGNALS, dEUROFrankencoin: effective });
      expect(Object.keys(answer).sort()).toEqual([...WALLET_FEATURES, ...Object.keys(WALLET_FEATURE_SIGNALS)].sort());
    },
  );

  describe.each(COMBINATIONS)(
    'over HTTP with dEUROFrankencoin $dEUROFrankencoin and evm $evm',
    ({ dEUROFrankencoin, evm, effective }) => {
      let app: INestApplication;

      afterEach(async () => {
        await app?.close();
      });

      it.each(WALLET_ENVIRONMENTS)(`answers ${effective} from the switches of %s`, async (environment) => {
        const config = { get: (key: string) => (key === 'ENVIRONMENT' ? environment : undefined) } as ConfigService;
        const { families, features } = withSwitches(
          environment,
          { walletFeatures: { dEUROFrankencoin }, walletFamilies: { evm } },
          () => ({ families: createWalletFamilies(config), features: createWalletFeatures(config) }),
        );
        const moduleRef = await Test.createTestingModule({
          controllers: [WalletConfigController],
          providers: [
            { provide: WalletFamilies, useValue: families },
            { provide: WalletFeatures, useValue: features },
            { provide: ConfigService, useValue: config },
            { provide: WalletNetworks, useValue: allNetworksOn(families) },
          ],
        }).compile();
        app = moduleRef.createNestApplication({ logger: false });
        app.setGlobalPrefix('v1');
        await app.listen(0, '127.0.0.1');
        const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
        const body = await (await fetch(`${baseUrl}/v1/wallet/config`)).json();
        expect(body.features.dEUROFrankencoin).toBe(effective);
        expect(body.families.evm).toBe(evm);
      });
    },
  );
});
