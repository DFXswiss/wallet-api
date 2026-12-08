import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { FiatController } from './fiat.controller';
import { FiatService } from './fiat.service';
import { FiatStore } from './fiat.store';

/**
 * The fiat balances of the linked DFX account (README.md, "Fiat balances"). The route reads only the database of this
 * service; the sync service fills it (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [FiatController],
  providers: [FiatStore, FiatService, WalletFeatureGuard],
})
export class FiatModule {}
