import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TransactionConfirmationsModule } from '../bitcoin/transaction-confirmations.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WaystoneLiveController } from './live/live.controller';
import { WaystoneLiveService } from './live/live.service';
import { WaystoneRegtestController } from './waystone-regtest.controller';
import { WaystoneRegtestLimiter } from './waystone-regtest.limiter';
import { WaystoneRegtestService } from './waystone-regtest.service';

/**
 * The Waystone regtest experiment (feature `waystoneRegtest`, README.md "Waystone regtest experiment"). `prepare` and
 * `verify` compute in the process and read no table; the live routes read and write only the database of this service
 * (docs/architecture-rule.md): the sync service alone talks to the regtest node (src/sync/waystone/).
 */
//
// TransactionConfirmationsModule: the application's one TransactionConfirmations (the same instance as the Bitcoin
// sends), which a payment of a stable live address of the shared DEV mode needs (README.md, "Welcome grant").
@Module({
  imports: [AuthModule, WalletConfigModule, TransactionConfirmationsModule],
  controllers: [WaystoneRegtestController, WaystoneLiveController],
  providers: [WaystoneRegtestService, WaystoneLiveService, WaystoneRegtestLimiter, WalletFeatureGuard],
})
export class WaystoneRegtestModule {}
