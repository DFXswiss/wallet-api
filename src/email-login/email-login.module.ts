import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ClientKeyService } from '../common/client-key.service';
import { WalletConfigModule } from '../config/config.module';
import { WalletFeatureGuard } from '../config/wallet-feature.guard';
import { EncryptedSecretModule } from '../encrypted-secret/encrypted-secret.module';
import { PasskeyModule } from '../passkey/passkey.module';
import { EmailConfirmations } from './email-confirmation';
import { EmailLoginController } from './email-login.controller';
import { EmailLoginKeys } from './email-login.keys';
import { EmailLoginLimiter } from './email-login-limiter';
import { EmailLoginService } from './email-login.service';

/**
 * The e-mail login (feature `emailPasswordLogin`, README.md "E-mail login"). PasskeyModule: the sign-in begin budget of
 * `prelogin`, the registration budget, and the challenges of the transaction confirmation; EncryptedSecretModule: the
 * passphrase slots and the write budget of a password change. Its routes read and write only the database of this
 * service (docs/architecture-rule.md).
 */
@Module({
  imports: [AuthModule, WalletConfigModule, PasskeyModule, EncryptedSecretModule],
  controllers: [EmailLoginController],
  providers: [
    ClientKeyService,
    EmailLoginKeys,
    EmailLoginLimiter,
    EmailLoginService,
    EmailConfirmations,
    WalletFeatureGuard,
  ],
  // EmailConfirmations: the provider of the transaction confirmation of an e-mail account (`PasswordConfirmations` of
  // DFXswiss/wallet-api#176). It shares the session bucket of the password change's step-up
  // (one EmailLoginLimiter per instance), never the sign-in bucket. Whichever
  // of #176 and #183 merges second adds `{ provide: PASSWORD_CONFIRMATIONS, useExisting: EmailConfirmations }` here
  // (with #176's token, exported as well) and imports this module in BitcoinModule.
  exports: [EmailConfirmations],
})
export class EmailLoginModule {}
