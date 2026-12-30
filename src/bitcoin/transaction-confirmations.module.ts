import { Module } from '@nestjs/common';
import { WalletConfigModule } from '../config/config.module';
import { EmailLoginModule } from '../email-login/email-login.module';
import { PasskeyModule } from '../passkey/passkey.module';
import { TransactionConfirmations } from './transaction-confirmations';

/**
 * The one `TransactionConfirmations` of the application (feature `transactionPasskeyConfirmation`, README.md
 * "Transaction confirmation"): provided here once and exported, so the Bitcoin and Ultra sends (BitcoinModule) and the
 * payments of a stable Waystone address (WaystoneRegtestModule, README.md "Welcome grant") use the same instance, with
 * the passkeys of PasskeyModule and the e-mail login's EmailConfirmations under PASSWORD_CONFIRMATIONS.
 */
@Module({
  imports: [WalletConfigModule, PasskeyModule, EmailLoginModule],
  providers: [TransactionConfirmations],
  exports: [TransactionConfirmations],
})
export class TransactionConfirmationsModule {}
