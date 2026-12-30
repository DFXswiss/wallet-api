import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { ClientKeyService } from '../common/client-key.service';
import { WalletConfigModule } from '../config/config.module';
import { PasskeyChallenge } from '../entities/passkey-challenge.entity';
import { PasskeyCredential } from '../entities/passkey-credential.entity';
import { PasskeyController } from './passkey.controller';
import { PasskeyService } from './passkey.service';
import { RegistrationLimiter } from './registration-limiter';
import { PasskeyConfiguredGuard } from './passkey-configured.guard';
import { SimpleWebAuthnVerifier, WEBAUTHN_VERIFIER } from './webauthn.verifier';

@Module({
  imports: [TypeOrmModule.forFeature([PasskeyCredential, PasskeyChallenge]), WalletConfigModule, AuthModule],
  controllers: [PasskeyController],
  providers: [
    ClientKeyService,
    RegistrationLimiter,
    PasskeyService,
    PasskeyConfiguredGuard,
    SimpleWebAuthnVerifier,
    { provide: WEBAUTHN_VERIFIER, useExisting: SimpleWebAuthnVerifier },
  ],
  // RegistrationLimiter: the e-mail registration shares the budget of `register/finish`.
  exports: [PasskeyService, WEBAUTHN_VERIFIER, RegistrationLimiter],
})
export class PasskeyModule {}
