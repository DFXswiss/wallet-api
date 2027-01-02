import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parseEnvironment, profileEnvironmentOf } from './environment';
import { LNURL_LOCAL_ORIGINS_VARIABLE, LnurlHostList } from './lnurl-hosts';
import { RelyingPartyService } from './relying-party.service';
import { WalletConfigController } from './wallet-config.controller';
import { WalletFamilies, readWalletFamilies } from './wallet-families';
import { WalletFeatures, readWalletFeatures } from './wallet-features';
import { LIFETIME_VARIABLES, WalletLifetimes, readWalletLifetimes } from './wallet-lifetimes';
import { WalletLookups, readWalletLookups } from './wallet-lookups';
import { WalletNetworks, readWalletNetworks } from './wallet-networks';

// Read once at boot. A missing or unknown ENVIRONMENT, a refused WALLET_LOC_PROFILE, or an invalid switch stops the
// application. The switch file is that of the environment, or of the test profile of a local run (`profileEnvironment`).
export function createWalletFamilies(config: ConfigService): WalletFamilies {
  return new WalletFamilies(readWalletFamilies(profileEnvironmentOf(config)));
}

export function createWalletLookups(config: ConfigService): WalletLookups {
  return new WalletLookups(readWalletLookups(profileEnvironmentOf(config)));
}

export function createWalletFeatures(config: ConfigService): WalletFeatures {
  return new WalletFeatures(readWalletFeatures(profileEnvironmentOf(config)));
}

// The lifetimes come from the switch file as well; on loc a variable may change one.
export function createWalletLifetimes(config: ConfigService): WalletLifetimes {
  const env = Object.fromEntries(Object.values(LIFETIME_VARIABLES).map((name) => [name, config.get(name)]));
  return new WalletLifetimes(
    readWalletLifetimes(profileEnvironmentOf(config), parseEnvironment(config.get('ENVIRONMENT')), env),
  );
}

// The network switches come from the file of ENVIRONMENT itself, also on a local run with a test profile, whose
// networks stay those of loc; their effective state joins the families and features of the running process.
export function createWalletNetworks(
  config: ConfigService,
  families: WalletFamilies,
  features: WalletFeatures,
): WalletNetworks {
  const environment = parseEnvironment(config.get('ENVIRONMENT'));
  return new WalletNetworks(readWalletNetworks(environment), families, features, environment);
}

// The host list belongs to the environment itself (`ENVIRONMENT`), not to the switch file of a test profile: a local
// run keeps the loc list with its `LNURL_LOCAL_ORIGINS`.
export function createLnurlHostList(config: ConfigService): LnurlHostList {
  return LnurlHostList.forEnvironment(
    parseEnvironment(config.get<string>('ENVIRONMENT')),
    config.get<string>(LNURL_LOCAL_ORIGINS_VARIABLE),
  );
}

@Module({
  controllers: [WalletConfigController],
  providers: [
    RelyingPartyService,
    { provide: WalletFamilies, inject: [ConfigService], useFactory: createWalletFamilies },
    { provide: WalletLookups, inject: [ConfigService], useFactory: createWalletLookups },
    { provide: WalletFeatures, inject: [ConfigService], useFactory: createWalletFeatures },
    { provide: WalletLifetimes, inject: [ConfigService], useFactory: createWalletLifetimes },
    {
      provide: WalletNetworks,
      inject: [ConfigService, WalletFamilies, WalletFeatures],
      useFactory: createWalletNetworks,
    },
    { provide: LnurlHostList, inject: [ConfigService], useFactory: createLnurlHostList },
  ],
  exports: [
    RelyingPartyService,
    WalletFamilies,
    WalletLookups,
    WalletFeatures,
    WalletLifetimes,
    WalletNetworks,
    LnurlHostList,
  ],
})
export class WalletConfigModule {}
