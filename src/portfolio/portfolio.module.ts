import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { EvmAddressRequests } from '../evm/evm-address-requests';
import { PortfolioLimiter } from './portfolio-limiter';
import { PortfolioController } from './portfolio.controller';
import { PortfolioService } from './portfolio.service';
import { PortfolioStore } from './portfolio.store';

@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [PortfolioController],
  providers: [WalletFeatureGuard, PortfolioLimiter, PortfolioService, PortfolioStore, EvmAddressRequests],
})
export class PortfolioModule {}
