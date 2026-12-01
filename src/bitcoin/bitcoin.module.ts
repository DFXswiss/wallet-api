import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { BitcoinPreparedPayment } from '../entities/bitcoin-prepared-payment.entity';
import { PricesModule } from '../prices/prices.module';
import { ProxyModule } from '../proxy/proxy.module';
import { BalanceHistoryLimiter } from './balance-history-limiter';
import { BitcoinBalanceHistoryController } from './bitcoin-balance-history.controller';
import { BitcoinBalanceHistoryService } from './bitcoin-balance-history.service';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinPaymentStore } from './bitcoin-payment.store';
import { BitcoinController } from './bitcoin.controller';
import { BitcoinService } from './bitcoin.service';
import { ChainModule } from './chain/chain.module';
import { PrepareLimiter } from './prepare-limiter';

@Module({
  imports: [
    TypeOrmModule.forFeature([BitcoinPreparedPayment]),
    AuthModule,
    ProxyModule,
    WalletConfigModule,
    PricesModule,
    ChainModule,
  ],
  controllers: [BitcoinController, BitcoinBalanceHistoryController],
  providers: [
    BitcoinService,
    BitcoinBalanceHistoryService,
    BalanceHistoryLimiter,
    PrepareLimiter,
    BitcoinPaymentStore,
    BitcoinFamilyGuard,
  ],
})
export class BitcoinModule {}
