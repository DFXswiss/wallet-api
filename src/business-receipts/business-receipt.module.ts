import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BitcoinReceiptModule } from '../bitcoin/receipt/bitcoin-receipt.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { HistoryIdModule } from '../dfx-history/history-id.module';
import { BusinessReceiptController, HistoryFeatureGuard } from './business-receipt.controller';
import { BusinessReceiptService } from './business-receipt.service';
import { BusinessReceiptStore } from './business-receipt.store';

/**
 * The PDF receipts of the merged history and its CoinTracking export, behind the wallet feature `businessReceipts`
 * (README.md, "Business receipts"). The chain receipt and the receipt budget come from BitcoinReceiptModule, so all
 * three receipt routes share one budget per account.
 */
@Module({
  imports: [AuthModule, WalletConfigModule, BitcoinReceiptModule, HistoryIdModule],
  controllers: [BusinessReceiptController],
  providers: [BusinessReceiptService, BusinessReceiptStore, WalletFeatureGuard, HistoryFeatureGuard],
})
export class BusinessReceiptModule {}
