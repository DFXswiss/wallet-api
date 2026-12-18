import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WaystoneRegtestController } from './waystone-regtest.controller';
import { WaystoneRegtestLimiter } from './waystone-regtest.limiter';
import { WaystoneRegtestService } from './waystone-regtest.service';

/**
 * The Waystone regtest experiment (feature `waystoneRegtest`, README.md "Waystone regtest experiment"): computation in
 * the process only. Its routes read no table and reach no other service (docs/architecture-rule.md); the session check
 * reads the session as on every route.
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [WaystoneRegtestController],
  providers: [WaystoneRegtestService, WaystoneRegtestLimiter, WalletFeatureGuard],
})
export class WaystoneRegtestModule {}
