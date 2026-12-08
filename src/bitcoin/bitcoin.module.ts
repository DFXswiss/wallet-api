import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { AccountLimiter } from './account-limiter';
import { BalanceHistoryLimiter } from './balance-history-limiter';
import { BitcoinBalanceHistoryController } from './bitcoin-balance-history.controller';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinSendController } from './bitcoin-send.controller';
import { BitcoinSendService } from './bitcoin-send.service';
import { BitcoinSendStore } from './bitcoin-send.store';
import { BitcoinController } from './bitcoin.controller';
import { ChainModule } from './chain/chain.module';
import { PrepareLimiter } from './prepare-limiter';
import { SubmitLimiter } from './submit-limiter';

@Module({
  imports: [AuthModule, WalletConfigModule, ChainModule],
  controllers: [BitcoinController, BitcoinSendController, BitcoinBalanceHistoryController],
  providers: [
    BitcoinSendService,
    BitcoinSendStore,
    AccountLimiter,
    BalanceHistoryLimiter,
    PrepareLimiter,
    SubmitLimiter,
    BitcoinFamilyGuard,
  ],
})
export class BitcoinModule {}
