import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parseEnvironment } from './environment';
import { LNURL_LOCAL_ORIGINS_VARIABLE, LnurlHostList } from './lnurl-hosts';
import { RelyingPartyService } from './relying-party.service';
import { WalletConfigController } from './wallet-config.controller';
import { WalletFamilies, readWalletFamilies } from './wallet-families';
import { WalletFeatures, readWalletFeatures } from './wallet-features';
import { WalletLookups, readWalletLookups } from './wallet-lookups';

// Read once at boot. A missing or unknown ENVIRONMENT or an invalid switch stops the application.
export function createWalletFamilies(config: ConfigService): WalletFamilies {
  return new WalletFamilies(readWalletFamilies(parseEnvironment(config.get<string>('ENVIRONMENT'))));
}

export function createWalletLookups(config: ConfigService): WalletLookups {
  return new WalletLookups(readWalletLookups(parseEnvironment(config.get<string>('ENVIRONMENT'))));
}

export function createWalletFeatures(config: ConfigService): WalletFeatures {
  return new WalletFeatures(readWalletFeatures(parseEnvironment(config.get<string>('ENVIRONMENT'))));
}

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
    { provide: LnurlHostList, inject: [ConfigService], useFactory: createLnurlHostList },
  ],
  exports: [RelyingPartyService, WalletFamilies, WalletLookups, WalletFeatures, LnurlHostList],
})
export class WalletConfigModule {}
