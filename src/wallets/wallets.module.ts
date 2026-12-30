import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { EncryptedSecretStore } from '../encrypted-secret/encrypted-secret.store';
import { DerivationWarmUp } from './derivation-warm-up';
import { PlaintextSecretGuard } from './plaintext-secret.guard';
import { WalletsController } from './wallets.controller';
import { WalletsLimiter } from './wallets-limiter';
import { WalletsService } from './wallets.service';
import { WalletsStore } from './wallets.store';

/**
 * The wallets of a wallet account (README, "Wallets"), switched by the feature `walletManagement`. Its routes read and
 * write only the database of this service (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [WalletsController],
  providers: [
    WalletsService,
    WalletsStore,
    WalletsLimiter,
    EncryptedSecretStore,
    WalletFeatureGuard,
    PlaintextSecretGuard,
    DerivationWarmUp,
  ],
})
export class WalletsModule {}
