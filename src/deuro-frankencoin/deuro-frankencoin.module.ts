import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletNetworkGuard } from '../config/wallet-network.guard';
import { AccountStateStore } from './account-state.store';
import { ContractStateStore } from './contract-state.store';
import { DeuroFrankencoinController } from './deuro-frankencoin.controller';
import { DeuroFrankencoinService } from './deuro-frankencoin.service';
import { ReloadStore } from './reload.store';

/**
 * The routes of the feature `dEUROFrankencoin` (README.md, "Exchange of ZCHF, FPS and WFPS", "dEURO savings", "dEURO
 * savings, FPS and WFPS of the account" and "Reload of the contract state"). They use only the database of this service; the sync service fills it
 * (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [DeuroFrankencoinController],
  providers: [
    AccountStateStore,
    ContractStateStore,
    ReloadStore,
    DeuroFrankencoinService,
    WalletFeatureGuard,
    WalletNetworkGuard,
  ],
})
export class DeuroFrankencoinModule {}
