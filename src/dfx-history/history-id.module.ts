import { Module } from '@nestjs/common';
import { WalletConfigModule } from '../config/config.module';
import { HistoryIds } from './history-ids';

/**
 * The opaque ids of the merged history (feature `opaqueHistoryIds`, README.md "History ids"), shared by the history
 * routes, the business receipts, and the Bitcoin and Ultra routes, which name a transaction by the same id.
 */
@Module({
  imports: [WalletConfigModule],
  providers: [HistoryIds],
  exports: [HistoryIds],
})
export class HistoryIdModule {}
