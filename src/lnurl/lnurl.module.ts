import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { LnurlHostList } from '../config/lnurl-hosts';
import { WalletFeatures } from '../config/wallet-features';
import { WalletLookups } from '../config/wallet-lookups';
import { LnurlLookupController, LnurlLookupGuard, LnurlLookupLimiter } from './lnurl-lookup.controller';
import { LnurlLookupService } from './lnurl-lookup.service';
import { LnurlLookupStore } from './lnurl-lookup.store';
import { LnurlController } from './lnurl.controller';
import { LnurlService } from './lnurl.service';

@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [LnurlController, LnurlLookupController],
  providers: [
    LnurlService,
    LnurlLookupGuard,
    LnurlLookupLimiter,
    {
      provide: LnurlLookupStore,
      useFactory: (dataSource: DataSource) => new LnurlLookupStore(dataSource),
      inject: [DataSource],
    },
    {
      provide: LnurlLookupService,
      useFactory: (store: LnurlLookupStore, hosts: LnurlHostList, lookups: WalletLookups, features: WalletFeatures) =>
        new LnurlLookupService(store, hosts, {
          lnurl: lookups.isEnabled('lnurl'),
          openCryptoPay: features.isEnabled('openCryptoPay'),
        }),
      inject: [LnurlLookupStore, LnurlHostList, WalletLookups, WalletFeatures],
    },
  ],
  // An OpenCryptoPay payment paid with Lightning gets its invoice through a lookup (OpenCryptoPayModule).
  exports: [LnurlLookupStore],
})
export class LnurlModule {}
