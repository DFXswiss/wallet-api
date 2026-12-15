import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatures } from '../config/wallet-features';
import { SparkFamilyGuard } from './spark-family.guard';
import { SparkController } from './spark.controller';
import { SparkService } from './spark.service';
import { SparkStore } from './spark.store';

@Module({
  imports: [AuthModule, WalletConfigModule],
  controllers: [SparkController],
  providers: [
    SparkFamilyGuard,
    { provide: SparkStore, useFactory: (dataSource: DataSource) => new SparkStore(dataSource), inject: [DataSource] },
    {
      provide: SparkService,
      useFactory: (store: SparkStore, features: WalletFeatures) => new SparkService(store, features),
      inject: [SparkStore, WalletFeatures],
    },
  ],
})
export class SparkModule {}
