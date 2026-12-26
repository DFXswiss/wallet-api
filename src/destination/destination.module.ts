import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { DestinationLimiter } from './destination-limiter';
import { DestinationController } from './destination.controller';
import { DestinationService } from './destination.service';

/**
 * The destination check of the wallet's send field (README.md, "Destination"). The route decodes its input and reads
 * the family switches; it reaches no other service (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [DestinationController],
  providers: [DestinationService, DestinationLimiter, WalletFeatureGuard],
})
export class DestinationModule {}
