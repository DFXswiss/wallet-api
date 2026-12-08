import { Module } from '@nestjs/common';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { AssetRegistryStore } from './asset-registry.store';
import { AssetsController } from './assets.controller';
import { AssetsService } from './assets.service';

@Module({
  imports: [WalletConfigModule],
  controllers: [AssetsController],
  providers: [WalletFeatureGuard, AssetRegistryStore, AssetsService],
})
export class AssetsModule {}
