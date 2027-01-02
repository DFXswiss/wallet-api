import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BitcoinModule } from '../bitcoin/bitcoin.module';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { EvmAccountService } from './evm-account.service';
import { EvmAddressRequests } from './evm-address-requests';
import { EvmConfirmationController } from './evm-confirmation.controller';
import { EvmNetworkGuard } from './evm-network.guard';
import { EvmPaymentController } from './evm-payment.controller';
import { EvmPaymentStore } from './evm-payment.store';
import { EvmPayments } from './evm-payments';
import { EvmReadStore } from './evm-read.store';
import { EvmController } from './evm.controller';

/**
 * The routes of the family `evm` (docs/evm-foundation.md, section 10). BitcoinModule: the application's one transaction
 * confirmation and the budgets of `prepare`, `submit` and the confirmation begins, one of each per account.
 */
@Module({
  imports: [AuthModule, WalletConfigModule, BitcoinModule],
  controllers: [EvmController, EvmPaymentController, EvmConfirmationController],
  providers: [
    EvmNetworkGuard,
    WalletFeatureGuard,
    EvmReadStore,
    EvmAddressRequests,
    EvmPaymentStore,
    EvmPayments,
    EvmAccountService,
  ],
  // EvmPayments: the payment of an OpenCryptoPay link on an EVM network is one of these (OpenCryptoPayModule).
  exports: [EvmReadStore, EvmPayments],
})
export class EvmModule {}
