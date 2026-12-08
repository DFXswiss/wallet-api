import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { WalletConfigModule } from '../../config/config.module';
import { WalletFeatureGuard } from '../../config/wallet-feature.guard';
import { BitcoinFamilyGuard } from '../bitcoin-family.guard';
import { BitcoinReceiptController } from './bitcoin-receipt.controller';
import { BitcoinReceiptService } from './bitcoin-receipt.service';
import { BitcoinReceiptStore } from './bitcoin-receipt.store';
import { ReceiptLimiter } from './receipt-limiter';

/** The PDF receipt of a chain transaction of the wallet, behind the wallet feature `chainReceipts`. */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [BitcoinReceiptController],
  providers: [BitcoinReceiptService, BitcoinReceiptStore, ReceiptLimiter, BitcoinFamilyGuard, WalletFeatureGuard],
})
export class BitcoinReceiptModule {}
