import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletSettingsController } from './wallet-settings.controller';
import { WalletSettingsLimiter } from './wallet-settings.limiter';
import { WalletSettingsService } from './wallet-settings.service';

/**
 * The settings of a wallet account (feature `walletSettings`, README.md "Wallet settings"). The routes read and write
 * only the `wallet_account_setting` table of this service (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [WalletSettingsController],
  providers: [WalletSettingsService, WalletSettingsLimiter, WalletFeatureGuard],
  exports: [WalletSettingsService],
})
export class WalletSettingsModule {}
