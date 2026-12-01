import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { PricesModule } from '../prices/prices.module';
import { ProxyModule } from '../proxy/proxy.module';
import { BalanceHistoryLimiter } from './balance-history-limiter';
import { BitcoinBalanceHistoryController } from './bitcoin-balance-history.controller';
import { BitcoinBalanceHistoryService } from './bitcoin-balance-history.service';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinSendController } from './bitcoin-send.controller';
import { BitcoinSendService } from './bitcoin-send.service';
import { BitcoinSendStore } from './bitcoin-send.store';
import { BitcoinController } from './bitcoin.controller';
import { ChainModule } from './chain/chain.module';
import { PrepareLimiter } from './prepare-limiter';

@Module({
  imports: [AuthModule, ProxyModule, WalletConfigModule, PricesModule, ChainModule],
  controllers: [BitcoinController, BitcoinSendController, BitcoinBalanceHistoryController],
  providers: [
    BitcoinSendService,
    BitcoinSendStore,
    BitcoinBalanceHistoryService,
    BalanceHistoryLimiter,
    PrepareLimiter,
    BitcoinFamilyGuard,
  ],
})
export class BitcoinModule {}
