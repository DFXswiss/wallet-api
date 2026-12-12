import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { DfxHistoryController, DfxLinkController } from './dfx-history.controller';
import { DfxHistoryLimiter } from './dfx-history-limiter';
import { DfxHistoryService } from './dfx-history.service';
import { DfxHistoryStore } from './dfx-history.store';
import { HistoryIdModule } from './history-id.module';

/**
 * The DFX account link and the merged history (feature `dfxHistory`, README.md "DFX history"). Its routes read and
 * write only the database of this service (docs/architecture-rule.md); the sync service reads the DFX API.
 */
@Module({
  imports: [WalletConfigModule, AuthModule, HistoryIdModule],
  controllers: [DfxLinkController, DfxHistoryController],
  providers: [WalletFeatureGuard, DfxHistoryStore, DfxHistoryService, DfxHistoryLimiter],
})
export class DfxHistoryModule {}
