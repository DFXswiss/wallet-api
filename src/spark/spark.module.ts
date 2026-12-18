import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { ConfirmationBeginLimiter } from '../bitcoin/confirmation-begin-limiter';
import { TransactionConfirmations } from '../bitcoin/transaction-confirmations';
import { ClientKeyService } from '../common/client-key.service';
import { EmailLoginModule } from '../email-login/email-login.module';
import { PasskeyModule } from '../passkey/passkey.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletFeatures } from '../config/wallet-features';
import { SparkConfirmationController } from './spark-confirmation.controller';
import { SparkFamilyGuard } from './spark-family.guard';
import { SparkLightningAddressService, SparkLightningAddressStore } from './spark-lightning-address';
import { SparkLightningAddressController } from './spark-lightning-address.controller';
import { SparkController } from './spark.controller';
import { SparkService } from './spark.service';
import { SparkStore } from './spark.store';

@Module({
  // PasskeyModule and EmailLoginModule: the transaction confirmation of a send (TransactionConfirmations, its e-mail
  // provider PASSWORD_CONFIRMATIONS).
  imports: [AuthModule, WalletConfigModule, PasskeyModule, EmailLoginModule],
  controllers: [SparkController, SparkConfirmationController, SparkLightningAddressController],
  providers: [
    SparkFamilyGuard,
    WalletFeatureGuard,
    TransactionConfirmations,
    ClientKeyService,
    ConfirmationBeginLimiter,
    { provide: SparkStore, useFactory: (dataSource: DataSource) => new SparkStore(dataSource), inject: [DataSource] },
    {
      provide: SparkService,
      useFactory: (store: SparkStore, features: WalletFeatures, confirmations: TransactionConfirmations) =>
        new SparkService(store, features, undefined, undefined, confirmations),
      inject: [SparkStore, WalletFeatures, TransactionConfirmations],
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
