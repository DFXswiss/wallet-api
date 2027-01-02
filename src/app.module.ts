import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AddressesModule } from './addresses/addresses.module';
import { AssetsModule } from './assets/assets.module';
import { AuthModule } from './auth/auth.module';
import { BalancesModule } from './balances/balances.module';
import { BitcoinModule } from './bitcoin/bitcoin.module';
import { BitcoinReceiptModule } from './bitcoin/receipt/bitcoin-receipt.module';
import { BusinessReceiptModule } from './business-receipts/business-receipt.module';
import { WalletConfigModule } from './config/config.module';
import { validateEnvironment } from './config/environment';
import { ContactsModule } from './contacts/contacts.module';
import { DestinationModule } from './destination/destination.module';
import { DeuroFrankencoinModule } from './deuro-frankencoin/deuro-frankencoin.module';
import { DfxHistoryModule } from './dfx-history/dfx-history.module';
import { DfxProofModule } from './dfx-proof/dfx-proof.module';
import { DiagnosticsModule } from './diagnostics/diagnostics.module';
import { EmailLoginModule } from './email-login/email-login.module';
import { EncryptedSecretModule } from './encrypted-secret/encrypted-secret.module';
import { EnsModule } from './ens/ens.module';
import { BitcoinPreparedPayment } from './entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from './entities/passkey-address.entity';
import { PasskeyChallenge } from './entities/passkey-challenge.entity';
import { PasskeyCredential } from './entities/passkey-credential.entity';
import { PasskeyDiagnostic } from './entities/passkey-diagnostic.entity';
import { WalletAccount } from './entities/wallet-account.entity';
import { EvmModule } from './evm/evm.module';
import { FiatModule } from './fiat/fiat.module';
import { HealthModule } from './health/health.module';
import { LiveEventsModule } from './live-events/live-events.module';
import { LnurlModule } from './lnurl/lnurl.module';
import { OpenCryptoPayModule } from './open-crypto-pay/open-crypto-pay.module';
import { OutboundModule } from './outbound/outbound.module';
import { PasskeyModule } from './passkey/passkey.module';
import { PortfolioModule } from './portfolio/portfolio.module';
import { PricesModule } from './prices/prices.module';
import { ProxyModule } from './proxy/proxy.module';
import { SessionReloadModule } from './session-reload/session-reload.module';
import { SparkModule } from './spark/spark.module';
import { SwapModule } from './swap/swap.module';
import { WalletModule } from './wallet/wallet.module';
import { WalletSettingsModule } from './wallet-settings/wallet-settings.module';
import { WalletsModule } from './wallets/wallets.module';
import { WaystoneRegtestModule } from './waystone/waystone-regtest.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnvironment,
    }),
    TypeOrmModule.forRootAsync({
      useFactory: () => ({
        type: 'postgres' as const,
        url: process.env.DATABASE_URL,
        entities: [
          WalletAccount,
          PasskeyCredential,
          PasskeyChallenge,
          PasskeyAddress,
          PasskeyDiagnostic,
          BitcoinPreparedPayment,
        ],
        migrations: [__dirname + '/migrations/*{.ts,.js}'],
        synchronize: false,
        migrationsRun: false,
      }),
    }),
    WalletConfigModule,
    OutboundModule,
    AuthModule,
    HealthModule,
    PasskeyModule,
    AddressesModule,
    DiagnosticsModule,
    WalletModule,
    ProxyModule,
    BitcoinModule,
    BalancesModule,
    PricesModule,
    LnurlModule,
    EnsModule,
    EvmModule,
    SparkModule,
    EncryptedSecretModule,
    EmailLoginModule,
    AssetsModule,
    SwapModule,
    FiatModule,
    DestinationModule,
    OpenCryptoPayModule,
    DfxHistoryModule,
    DfxProofModule,
    BitcoinReceiptModule,
    BusinessReceiptModule,
    PortfolioModule,
    WalletsModule,
    SessionReloadModule,
    WalletSettingsModule,
    ContactsModule,
    LiveEventsModule,
    WaystoneRegtestModule,
    DeuroFrankencoinModule,
  ],
})
export class AppModule {}
