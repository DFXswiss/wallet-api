import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFamilies } from '../config/wallet-families';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { HistoryIdModule } from '../dfx-history/history-id.module';
import { EmailLoginModule } from '../email-login/email-login.module';
import { poolConnectionSource } from '../live-events/live-events.listener';
import { PricesModule } from '../prices/prices.module';
import { AccountLimiter } from './account-limiter';
import { BalanceHistoryLimiter } from './balance-history-limiter';
import { BitcoinBalanceHistoryController } from './bitcoin-balance-history.controller';
import { BitcoinCancelController } from './bitcoin-cancel.controller';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinSendController } from './bitcoin-send.controller';
import { BitcoinSendService } from './bitcoin-send.service';
import { BitcoinSendStore } from './bitcoin-send.store';
import { BitcoinSpeedUpController } from './bitcoin-speed-up.controller';
import { BitcoinController } from './bitcoin.controller';
import { ChainModule } from './chain/chain.module';
import { PrepareCheckLimiter } from './prepare-check-limiter';
import { PrepareLimiter } from './prepare-limiter';
import { RelayFeeAnswers } from './relay-fee-answers';
import { RelayFeeEvents } from './relay-fee-events';
import { SubmitLimiter } from './submit-limiter';
import { UltraController } from './ultra/ultra.controller';
import { UltraService } from './ultra/ultra.service';
import { UltraStore } from './ultra/ultra.store';
import { UltraSignatureLimiter } from './ultra/ultra-signature-limiter';
import { ClientKeyService } from '../common/client-key.service';
import { PasskeyModule } from '../passkey/passkey.module';
import { ConfirmationBeginLimiter } from './confirmation-begin-limiter';
import { TransactionConfirmationController } from './transaction-confirmation.controller';
import { TransactionConfirmationsModule } from './transaction-confirmations.module';
import { SwapModule } from '../swap/swap.module';
import { WaystoneConfirmationTargets } from '../waystone/live/live-confirmation';

// EmailLoginModule: the provider of PASSWORD_CONFIRMATIONS, the transaction confirmation of an e-mail account.
@Module({
  imports: [
    AuthModule,
    WalletConfigModule,
    ChainModule,
    PricesModule,
    HistoryIdModule,
    PasskeyModule,
    EmailLoginModule,
    // SwapService: the targets a payment of a swap can name (feature `dfxSwap`).
    SwapModule,
    // The application's one TransactionConfirmations (shared with WaystoneRegtestModule).
    TransactionConfirmationsModule,
  ],
  controllers: [
    BitcoinController,
    BitcoinSendController,
    BitcoinCancelController,
    BitcoinSpeedUpController,
    BitcoinBalanceHistoryController,
    UltraController,
    TransactionConfirmationController,
  ],
  providers: [
    BitcoinSendService,
    ClientKeyService,
    BitcoinSendStore,
    // The one instance the requests wait on (BitcoinSendStore) and the listener feeds.
    RelayFeeAnswers,
    {
      provide: RelayFeeEvents,
      useFactory: (families: WalletFamilies, dataSource: DataSource, answers: RelayFeeAnswers) =>
        new RelayFeeEvents(families, poolConnectionSource(dataSource), answers),
      inject: [WalletFamilies, DataSource, RelayFeeAnswers],
    },
    UltraService,
    UltraStore,
    UltraSignatureLimiter,
    WalletFeatureGuard,
    AccountLimiter,
    BalanceHistoryLimiter,
    PrepareLimiter,
    PrepareCheckLimiter,
    ConfirmationBeginLimiter,
    SubmitLimiter,
    BitcoinFamilyGuard,
    // The prepared payments of a stable Waystone live address as confirmation targets (shared mode only).
    WaystoneConfirmationTargets,
  ],
  // The one transaction confirmation of the application (TransactionConfirmationsModule): the Spark send confirms
  // through the same instance, with the same per-account budget of its begins (ConfirmationBeginLimiter) and the same
  // client keys. The OpenCryptoPay routes prepare and submit through the same service and budgets as the Bitcoin routes.
  exports: [
    TransactionConfirmationsModule,
    ConfirmationBeginLimiter,
    ClientKeyService,
    BitcoinSendService,
    PrepareLimiter,
    SubmitLimiter,
  ],
})
export class BitcoinModule {}
