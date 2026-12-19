import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletFeatures } from '../config/wallet-features';
import { SparkFamilyGuard } from './spark-family.guard';
import { SparkLightningAddressService, SparkLightningAddressStore } from './spark-lightning-address';
import { SparkLightningAddressController } from './spark-lightning-address.controller';
import { SparkController } from './spark.controller';
import { SparkService } from './spark.service';
import { SparkStore } from './spark.store';

@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [SparkController, SparkLightningAddressController],
  providers: [
    SparkFamilyGuard,
    WalletFeatureGuard,
    { provide: SparkStore, useFactory: (dataSource: DataSource) => new SparkStore(dataSource), inject: [DataSource] },
    {
      provide: SparkService,
      useFactory: (store: SparkStore, features: WalletFeatures) => new SparkService(store, features),
      inject: [SparkStore, WalletFeatures],
    },
    {
      provide: SparkLightningAddressService,
      useFactory: (store: SparkStore, dataSource: DataSource) =>
        new SparkLightningAddressService(store, new SparkLightningAddressStore(dataSource)),
      inject: [SparkStore, DataSource],
    },
  ],
})
export class SparkModule {}
