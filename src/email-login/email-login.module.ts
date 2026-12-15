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
 * `prelogin` and the registration budget; EncryptedSecretModule: the passphrase slots and the write budget of a password
 * change. Its routes read and write only the database of this service (docs/architecture-rule.md).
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
  // EmailConfirmations: the transaction confirmation of an e-mail account, for the routes that queue a payment
  // (DFXswiss/wallet-api#176); it shares the failure throttle of the login (one EmailLoginLimiter per instance).
  exports: [EmailConfirmations],
})
export class EmailLoginModule {}
