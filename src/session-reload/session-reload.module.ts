import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { SessionReloadController } from './session-reload.controller';
import { SessionReloadService } from './session-reload.service';

/**
 * The reload secret of a wallet session (feature `sessionReloadSecret`, README.md "Reload secret"). The route reads
 * and writes only the `wallet_session` table of this service (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [SessionReloadController],
  providers: [SessionReloadService, WalletFeatureGuard],
})
export class SessionReloadModule {}
