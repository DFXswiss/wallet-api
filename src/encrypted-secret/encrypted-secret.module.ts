import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EncryptedSecretStore } from './encrypted-secret.store';
import { ImportedSeedController } from './imported-seed.controller';
import { ImportedSeedLimiter } from './imported-seed-limiter';
import { ImportedSeedService } from './imported-seed.service';

/**
 * Secrets the device encrypted (M-03 part B): the generic store and, on top of it, the imported seeds. Its routes read
 * and write only the database of this service (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule],
  controllers: [ImportedSeedController],
  providers: [EncryptedSecretStore, ImportedSeedService, ImportedSeedLimiter],
})
export class EncryptedSecretModule {}
