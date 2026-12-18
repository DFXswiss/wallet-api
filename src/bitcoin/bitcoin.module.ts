import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { HistoryIdModule } from '../dfx-history/history-id.module';
import { EmailLoginModule } from '../email-login/email-login.module';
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
import { PrepareLimiter } from './prepare-limiter';
import { SubmitLimiter } from './submit-limiter';
import { UltraController } from './ultra/ultra.controller';
import { UltraService } from './ultra/ultra.service';
import { UltraStore } from './ultra/ultra.store';
import { UltraSignatureLimiter } from './ultra/ultra-signature-limiter';
import { ClientKeyService } from '../common/client-key.service';
import { PasskeyModule } from '../passkey/passkey.module';
import { ConfirmationBeginLimiter } from './confirmation-begin-limiter';
import { TransactionConfirmationController } from './transaction-confirmation.controller';
import { TransactionConfirmations } from './transaction-confirmations';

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
    TransactionConfirmations,
    ClientKeyService,
    BitcoinSendStore,
    UltraService,
    UltraStore,
    UltraSignatureLimiter,
    WalletFeatureGuard,
    AccountLimiter,
    BalanceHistoryLimiter,
    PrepareLimiter,
    ConfirmationBeginLimiter,
    SubmitLimiter,
    BitcoinFamilyGuard,
  ],
  // The one transaction confirmation of the application: the Spark send confirms through the same instance, with the
  // same per-account budget of its begins (ConfirmationBeginLimiter) and the same client keys.
  exports: [TransactionConfirmations, ConfirmationBeginLimiter, ClientKeyService],
})
export class BitcoinModule {}
