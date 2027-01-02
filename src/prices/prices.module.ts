import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { AssetPriceController } from './asset-price.controller';
import { AssetPriceService } from './asset-price.service';
import { AssetReloadController } from './asset-reload.controller';
import { AssetReloadService } from './asset-reload.service';
import { AssetReloadStore } from './asset-reload.store';
import { AssetStateStore } from './asset-states';
import { PriceHistoryController } from './price-history.controller';
import { PriceHistoryService } from './price-history.service';
import { PriceReloadController } from './price-reload.controller';
import { PriceReloadStore } from './price-reload.store';
import { PriceStore } from './price.store';
import { PriceValueController } from './price-value.controller';
import { PriceValueService } from './price-value.service';
import { PricesController } from './prices.controller';
import { PricesService } from './prices.service';

@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [
    PricesController,
    PriceHistoryController,
    PriceValueController,
    AssetPriceController,
    AssetReloadController,
    PriceReloadController,
  ],
  providers: [
    PriceStore,
    PricesService,
    PriceHistoryService,
    PriceValueService,
    AssetPriceService,
    AssetReloadService,
    AssetReloadStore,
    PriceReloadStore,
    AssetStateStore,
    WalletFeatureGuard,
  ],
  exports: [PriceHistoryService, PriceValueService, AssetPriceService, AssetStateStore],
})
export class PricesModule {}
