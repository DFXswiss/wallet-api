import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { BitcoinPreparedPayment } from '../entities/bitcoin-prepared-payment.entity';
import { ProxyModule } from '../proxy/proxy.module';
import { BalanceHistoryLimiter } from './balance-history-limiter';
import { BitcoinBalanceHistoryController } from './bitcoin-balance-history.controller';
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
    ChainModule,
  ],
  controllers: [BitcoinController, BitcoinBalanceHistoryController],
  providers: [BitcoinService, BalanceHistoryLimiter, PrepareLimiter, BitcoinPaymentStore, BitcoinFamilyGuard],
})
export class BitcoinModule {}
