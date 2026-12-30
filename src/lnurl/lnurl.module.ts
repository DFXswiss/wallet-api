import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { LnurlHostList } from '../config/lnurl-hosts';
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
      useFactory: (store: LnurlLookupStore, hosts: LnurlHostList) => new LnurlLookupService(store, hosts),
      inject: [LnurlLookupStore, LnurlHostList],
    },
  ],
})
export class LnurlModule {}
