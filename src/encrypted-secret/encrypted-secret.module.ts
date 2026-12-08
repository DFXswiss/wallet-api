import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { EncryptedSecretStore } from './encrypted-secret.store';
import { ImportedSeedController } from './imported-seed.controller';
import { ImportedSeedLimiter } from './imported-seed-limiter';
import { ImportedSeedService } from './imported-seed.service';
import { WalletSeedController } from './wallet-seed.controller';
import { WalletSeedLimiter } from './wallet-seed-limiter';
import { WalletSeedService } from './wallet-seed.service';

/**
 * Secrets the device encrypted (M-03 part B): the generic store and, on top of it, the imported seeds and the wallet
 * seed of a password account (feature `passwordWallet`). Its routes read and write only the database of this service
 * (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [ImportedSeedController, WalletSeedController],
  providers: [
    EncryptedSecretStore,
    ImportedSeedService,
    ImportedSeedLimiter,
    WalletSeedService,
    WalletSeedLimiter,
    WalletFeatureGuard,
  ],
})
export class EncryptedSecretModule {}
