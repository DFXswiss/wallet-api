import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { HistoryIdModule } from '../dfx-history/history-id.module';
import { PricesModule } from '../prices/prices.module';
import { AccountLimiter } from './account-limiter';
import { BalanceHistoryLimiter } from './balance-history-limiter';
import { BitcoinBalanceHistoryController } from './bitcoin-balance-history.controller';
import { BitcoinCancelController } from './bitcoin-cancel.controller';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinSendController } from './bitcoin-send.controller';
import { BitcoinSendService } from './bitcoin-send.service';
import { BitcoinSendStore } from './bitcoin-send.store';
import { BitcoinSpeedUpController } from './bitcoin-speed-up.controller';
import { BitcoinController } from './bitcoin.controller';
import { ChainModule } from './chain/chain.module';
import { PrepareLimiter } from './prepare-limiter';
import { SubmitLimiter } from './submit-limiter';
import { UltraController } from './ultra/ultra.controller';
import { UltraService } from './ultra/ultra.service';
import { UltraStore } from './ultra/ultra.store';
import { UltraSignatureLimiter } from './ultra/ultra-signature-limiter';

@Module({
  imports: [AuthModule, WalletConfigModule, ChainModule, PricesModule, HistoryIdModule],
  controllers: [
    BitcoinController,
    BitcoinSendController,
    BitcoinCancelController,
    BitcoinSpeedUpController,
    BitcoinBalanceHistoryController,
    UltraController,
  ],
  providers: [
    BitcoinSendService,
    BitcoinSendStore,
    UltraService,
    UltraStore,
    UltraSignatureLimiter,
    WalletFeatureGuard,
    AccountLimiter,
    BalanceHistoryLimiter,
    PrepareLimiter,
    SubmitLimiter,
    BitcoinFamilyGuard,
  ],
})
export class BitcoinModule {}
