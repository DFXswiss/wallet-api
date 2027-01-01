import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { SessionAccountService } from '../auth/session-account.service';
import { BitcoinModule } from '../bitcoin/bitcoin.module';
import { TransactionConfirmations } from '../bitcoin/transaction-confirmations';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletFeatures } from '../config/wallet-features';
import { SwapModule } from '../swap/swap.module';
import { SwapService } from '../swap/swap.service';
import { SparkConfirmationController } from './spark-confirmation.controller';
import { SparkFamilyGuard } from './spark-family.guard';
import { SparkLightningAddressService, SparkLightningAddressStore } from './spark-lightning-address';
import { SparkLightningAddressController } from './spark-lightning-address.controller';
import { SparkController } from './spark.controller';
import { SparkService } from './spark.service';
import { SparkStore } from './spark.store';

@Module({
  // BitcoinModule: the application's one TransactionConfirmations, which the Spark send confirms through, and the
  // budget of confirmation begins (ConfirmationBeginLimiter) and the client keys it shares with the Bitcoin begins: one
  // budget per account for every begin of a transaction confirmation.
  // SwapModule: the targets a send of a swap can name (feature `dfxSwap`).
  imports: [AuthModule, WalletConfigModule, BitcoinModule, SwapModule],
  controllers: [SparkController, SparkConfirmationController, SparkLightningAddressController],
  providers: [
    SparkFamilyGuard,
    WalletFeatureGuard,
    { provide: SparkStore, useFactory: (dataSource: DataSource) => new SparkStore(dataSource), inject: [DataSource] },
    {
      provide: SparkService,
      // The session check of the one watch of all waiting `GET send/:id` (`SparkSendWatch`).
      useFactory: (
        store: SparkStore,
        features: WalletFeatures,
        confirmations: TransactionConfirmations,
        sessions: SessionAccountService,
        swaps: SwapService,
      ) =>
        new SparkService(
          store,
          features,
          undefined,
          undefined,
          confirmations,
          (list) => sessions.liveSessionIds(list),
          swaps,
        ),
      inject: [SparkStore, WalletFeatures, TransactionConfirmations, SessionAccountService, SwapService],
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
