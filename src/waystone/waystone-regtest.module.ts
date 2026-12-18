import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TransactionConfirmations } from '../bitcoin/transaction-confirmations';
import { EmailLoginModule } from '../email-login/email-login.module';
import { PasskeyModule } from '../passkey/passkey.module';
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
// PasskeyModule and EmailLoginModule (PASSWORD_CONFIRMATIONS): the established transaction confirmation, which a payment
// of a stable live address of the shared DEV mode needs (README.md, "Welcome grant").
@Module({
  imports: [AuthModule, WalletConfigModule, PasskeyModule, EmailLoginModule],
  controllers: [WaystoneRegtestController, WaystoneLiveController],
  providers: [
    WaystoneRegtestService,
    WaystoneLiveService,
    WaystoneRegtestLimiter,
    WalletFeatureGuard,
    TransactionConfirmations,
  ],
})
export class WaystoneRegtestModule {}
