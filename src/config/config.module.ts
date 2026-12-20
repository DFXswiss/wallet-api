import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { profileEnvironmentOf } from './environment';
import { RelyingPartyService } from './relying-party.service';
import { WalletConfigController } from './wallet-config.controller';
import { WalletFamilies, readWalletFamilies } from './wallet-families';
import { WalletFeatures, readWalletFeatures } from './wallet-features';
import { WalletLookups, readWalletLookups } from './wallet-lookups';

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

@Module({
  controllers: [WalletConfigController],
  providers: [
    RelyingPartyService,
    { provide: WalletFamilies, inject: [ConfigService], useFactory: createWalletFamilies },
    { provide: WalletLookups, inject: [ConfigService], useFactory: createWalletLookups },
    { provide: WalletFeatures, inject: [ConfigService], useFactory: createWalletFeatures },
  ],
  exports: [RelyingPartyService, WalletFamilies, WalletLookups, WalletFeatures],
})
export class WalletConfigModule {}
