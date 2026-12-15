import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ClientKeyService } from '../common/client-key.service';
import { WalletConfigModule } from '../config/config.module';
import { PasskeyModule } from '../passkey/passkey.module';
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
  // PasskeyModule: the step-up assertion of a password change.
  imports: [AuthModule, WalletConfigModule, PasskeyModule],
  controllers: [ImportedSeedController, WalletSeedController],
  providers: [
    ClientKeyService,
    EncryptedSecretStore,
    ImportedSeedService,
    ImportedSeedLimiter,
    WalletSeedService,
    WalletSeedLimiter,
    WalletFeatureGuard,
  ],
  // The e-mail login: its password change replaces the passphrase slots and counts in the writes of the wallet seed.
  exports: [EncryptedSecretStore, WalletSeedLimiter],
})
export class EncryptedSecretModule {}
