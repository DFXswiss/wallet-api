import { Module } from '@nestjs/common';
import { WalletConfigModule } from '../../config/config.module';
import { ChainService } from './chain.service';
import { ChainStore } from './chain.store';

/** The Bitcoin read routes from the database of wallet-api (docs/sync-migration-plan.md, step 3). */
@Module({
  imports: [WalletConfigModule],
  providers: [ChainStore, ChainService],
  exports: [ChainService],
})
export class ChainModule {}
