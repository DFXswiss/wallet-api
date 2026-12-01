import { Module } from '@nestjs/common';
import { WalletConfigModule } from '../../config/config.module';
import { ChainBalanceHistoryService } from './chain-balance-history.service';
import { ChainService } from './chain.service';
import { ChainStore } from './chain.store';

/** The Bitcoin read routes from the database of wallet-api (docs/sync-migration-plan.md, steps 3 and 5). */
@Module({
  imports: [WalletConfigModule],
  providers: [ChainStore, ChainService, ChainBalanceHistoryService],
  exports: [ChainService, ChainBalanceHistoryService],
})
export class ChainModule {}
